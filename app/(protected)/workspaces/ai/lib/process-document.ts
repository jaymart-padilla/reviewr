/**
 * chunk-markdown.ts prepares passages.
 * embeddings.ts prepares and sends Gemini embedding requests.
 * embed-job.ts manages batches, retries, pacing, and incremental saves.
 * process-document.ts connects that work to the document’s stored state.
 *
 * Coordinates one background document-indexing run: prepares searchable chunks and embeddings,
 * preserves resumable progress, and updates the document's status.
 *
 * Document ID → claim processing → load Markdown → prepare chunks → resume or restart
 * → run embedding job → determine outcome → attempt failed-chunk cleanup → save status.
 *
 * - processDocument / runClaimedDocument: connect storage, chunk preparation, embedding, and status updates.
 * - selectStoredRows / deleteStoredRows / insertRows: read progress, clear incompatible rows, and save results.
 * - quotaResumeAfter / nextMidnight: calculate when rate-limited work may resume.
 * - failure / deleteChunksOfFailedDocument: prepare safe failure messages and attempt chunk cleanup.
 *
 * Completed documents become ready; paused documents keep progress for a later trigger.
 * Allows up to six runs per document through the claim RPC. This file does not schedule future runs.
 * Provider and database errors are logged; stored failure messages are user-safe.
 */
import 'server-only';
import { AI_MODELS } from '@/app/(protected)/workspaces/ai/constants';
import { asPgVector, embedDocumentGroup } from '@/app/(protected)/workspaces/ai/lib/embeddings';
import {
  buildDocumentRecords,
  chunkerFingerprint,
  planResume,
  runEmbeddingJob,
  STOP_REASON,
  type ChunkRow,
  type EmbeddingJobParams,
  type RateLimitStop,
  type StopReason,
  type StoredChunkRow,
} from '@/app/(protected)/workspaces/ai/lib/utils/embed-job';
import {
  ACTIVE_CHUNK_CONFIG,
  ACTIVE_INGEST_BUDGET,
  ACTIVE_MODEL_LIMITS,
  INDEXING_LEASE_SECONDS,
} from '@/app/(protected)/workspaces/ai/model-limits';
import {
  loadDocumentForProcessing,
  type ServiceClient,
} from '@/app/(protected)/workspaces/lib/document-storage';
import { createServiceClient } from '@/lib/supabase/service-client';
import type { TablesUpdate } from '@/database.types';

export const INDEXING = Object.freeze({
  /** claim_document_indexing lease (refer: model-limits.ts > INDEXING_LEASE_SECONDS). */
  LEASE_SECONDS: INDEXING_LEASE_SECONDS,
  /** Runs per document (documents.index_runs, counted and enforced by claim_document_indexing). */
  MAX_RUNS: 6,
  /** The claim result that lets a run start (the others: not_found, done, busy, waiting, exhausted). */
  CLAIMED: 'claimed',
  /** The claim result for a document that used up MAX_RUNS (the RPC has marked it failed). */
  EXHAUSTED: 'exhausted',
  /** Daily quotas of the Gemini API reset at midnight Pacific time. */
  QUOTA_RESET_TIME_ZONE: 'America/Los_Angeles',
  /** documents.error_message texts (the user sees them; the details stay in the server log). */
  MESSAGES: Object.freeze({
    FAILED: 'This document could not be indexed. Delete it and upload it again.',
    NO_PROGRESS: 'Indexing made no progress. Delete the document and upload it again.',
    NO_TEXT: 'No text to index was found in this document.',
  }),
});

const MS_PER_SECOND = 1_000;

export type ProcessDocumentOutcome =
  /** not claimed: busy, waiting, done, not_found or exhausted */
  | { status: 'skipped'; claim: string }
  | { status: 'ready'; chunks: number }
  | {
      status: 'paused';
      stopReason: StopReason;
      resumeAfter: string | null;
      stored: number;
      total: number;
    }
  | { status: 'failed'; errorMessage: string }
  /** the claim or the final status write failed (logged); a later trigger tries again */
  | { status: 'error' };

export interface ProcessDocumentDeps {
  serviceClient: ServiceClient;
  embed: EmbeddingJobParams['embed'];
  now: () => number;
  sleep?: (ms: number) => Promise<void>;
  log: (message: string, error?: unknown) => void;
}

type DocumentUpdate = TablesUpdate<'documents'>;

/**
 * Claims one document-indexing run, delegates chunk embedding, and saves the resulting status.
 * Attempts chunk cleanup on failure; paused runs retain progress for a later trigger.
 * Returns ready, paused, failed, skipped, or error; technical errors are logged.
 */
export async function processDocument(
  documentId: string,
  deps: Partial<ProcessDocumentDeps> = {}
): Promise<ProcessDocumentOutcome> {
  const {
    embed = embedDocumentGroup,
    now = Date.now,
    sleep,
    log = (message: string, error?: unknown) => {
      if (error === undefined) console.error(message);
      else console.error(message, error);
    },
  } = deps;

  /** 1. Set the time limit for this processing run. */
  const startedAt = now();
  const deadline = startedAt + ACTIVE_INGEST_BUDGET.perJob.seconds * MS_PER_SECOND;

  let serviceClient: ServiceClient;

  /** 2. Claim processing permission; skip if unavailable, or attempt chunk cleanup if runs are exhausted. */
  try {
    serviceClient = deps.serviceClient ?? createServiceClient();
    // Claims the run and sets the document to 'processing' if granted.
    const { data: claim, error } = await serviceClient.rpc('claim_document_indexing', {
      p_document_id: documentId,
      p_lease_seconds: INDEXING.LEASE_SECONDS,
      p_max_runs: INDEXING.MAX_RUNS,
    });
    if (error) throw error;
    if (claim !== INDEXING.CLAIMED) {
      if (claim === INDEXING.EXHAUSTED) {
        log(`Indexing stopped for document ${documentId}: all ${INDEXING.MAX_RUNS} runs used.`);
        await deleteChunksOfFailedDocument(serviceClient, documentId, log);
      }
      return { status: 'skipped', claim };
    }
  } catch (error: unknown) {
    log(`Indexing could not claim document ${documentId}:`, error);
    return { status: 'error' };
  }

  let update: DocumentUpdate;
  let outcome: ProcessDocumentOutcome;

  /** 3. Load Markdown, prepare chunks, resume saved progress, and embed/save remaining chunks. */
  try {
    ({ update, outcome } = await runClaimedDocument(documentId, serviceClient, {
      embed,
      now,
      sleep,
      deadline,
    }));
  } catch (error: unknown) {
    log(`Indexing failed for document ${documentId}:`, error);
    ({ update, outcome } = failure(INDEXING.MESSAGES.FAILED));
  }

  /** 4. Attempt to delete chunk rows if indexing failed; paused runs keep their progress. */
  if (update.status === 'failed') {
    await deleteChunksOfFailedDocument(serviceClient, documentId, log);
  }

  /** 5. Save the document's resulting status and timestamp. */
  try {
    const { error } = await serviceClient
      .from('documents')
      .update({ ...update, updated_at: new Date(now()).toISOString() })
      .eq('id', documentId)
      .eq('status', 'processing');
    if (error) throw error;
  } catch (error: unknown) {
    log(`Indexing could not save the status of document ${documentId}:`, error);
    return { status: 'error' };
  }

  /** 6. Return whether indexing completed, paused, or failed. */
  return outcome;
}

/** A claimed document's run: the status update to write, and the outcome it stands for. */
async function runClaimedDocument(
  documentId: string,
  serviceClient: ServiceClient,
  {
    embed,
    now,
    sleep,
    deadline,
  }: Omit<ProcessDocumentDeps, 'serviceClient' | 'log'> & { deadline: number }
): Promise<{ update: DocumentUpdate; outcome: ProcessDocumentOutcome }> {
  /** 1. Load the saved Markdown and prepare chunks within embedding limits. */
  const { document, markdown } = await loadDocumentForProcessing(serviceClient, documentId);
  const model = ACTIVE_MODEL_LIMITS.embedding;
  const records = buildDocumentRecords(markdown, {
    fileName: document.file_name,
    chunkConfig: ACTIVE_CHUNK_CONFIG,
    model,
  });
  if (records.length === 0) return failure(INDEXING.MESSAGES.NO_TEXT);

  /** 2. Reuse compatible saved progress, or delete incompatible chunks and restart. */
  const fingerprint = chunkerFingerprint(ACTIVE_CHUNK_CONFIG, AI_MODELS.embedding, model);
  const storedRows = await selectStoredRows(serviceClient, documentId);
  const plan = planResume(storedRows, fingerprint, records.length);
  if (plan.restart && storedRows.length > 0) await deleteStoredRows(serviceClient, documentId);

  /** 3. Embed and progressively save remaining chunks within quotas and the deadline. */
  const result = await runEmbeddingJob({
    records,
    done: plan.done,
    embed,
    insertRows: (rows) => insertRows(serviceClient, rows),
    model,
    rate: ACTIVE_INGEST_BUDGET.ingest,
    rowContext: { documentId: document.id, workspaceId: document.workspace_id, fingerprint },
    deadline,
    now,
    sleep,
  });

  /** 4. If complete, prepare the ready status and final token/chunk estimates. */
  if (result.status === 'complete') {
    let tokenEstimate = 0;
    for (const record of records) tokenEstimate += record.tokenEstimate;
    return {
      update: {
        status: 'ready',
        error_message: null,
        resume_after: null,
        token_estimate: tokenEstimate,
        chunk_estimate: records.length,
      },
      outcome: { status: 'ready', chunks: records.length },
    };
  }

  /** 5. Fail if the deadline passed without embedding any new chunks. */
  const stopReason = result.stopReason ?? STOP_REASON.deadline;
  if (stopReason === STOP_REASON.deadline && result.embedded === 0) {
    return failure(INDEXING.MESSAGES.NO_PROGRESS);
  }

  /** 6. Otherwise, prepare a paused result and any required wait before resuming. */
  const resumeAfter =
    stopReason === STOP_REASON.rateLimited
      ? new Date(quotaResumeAfter(result.rateLimit, now())).toISOString()
      : null;
  return {
    update: { status: 'uploaded', resume_after: resumeAfter },
    outcome: {
      status: 'paused',
      stopReason,
      resumeAfter,
      stored: result.stored,
      total: result.total,
    },
  };
}

function failure(errorMessage: string): {
  update: DocumentUpdate;
  outcome: ProcessDocumentOutcome;
} {
  return {
    update: { status: 'failed', error_message: errorMessage, resume_after: null },
    outcome: { status: 'failed', errorMessage },
  };
}

/**
 * When a document paused by a 429 may run again: after the server's RetryInfo delay; for a daily quota, or a 429
 * without a delay, not before the next quota reset.
 */
export function quotaResumeAfter(rateLimit: RateLimitStop | null, now: number): number {
  const delay = rateLimit?.retryDelayMs ?? null;
  const hinted = delay === null ? null : now + delay;
  if (hinted !== null && !rateLimit?.daily) return hinted;
  return Math.max(hinted ?? 0, nextMidnight(now));
}

/** The first midnight in `timeZone` after `now` (ms timestamps). */
export function nextMidnight(
  now: number,
  timeZone: string = INDEXING.QUOTA_RESET_TIME_ZONE
): number {
  const { year, month, day } = zonedTime(now, timeZone);
  const midnightAsUtc = Date.UTC(year, month - 1, day + 1);
  // the zone's offset at that midnight: its offset now, corrected once in case a DST change lies in between
  const guess = midnightAsUtc - zoneOffsetMs(now, timeZone);
  return midnightAsUtc - zoneOffsetMs(guess, timeZone);
}

const ZONED_TIME_FORMAT = Object.freeze({
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: 'numeric',
  minute: 'numeric',
  second: 'numeric',
  hourCycle: 'h23',
} satisfies Intl.DateTimeFormatOptions);

/** Wall-clock date and time in `timeZone` at the instant `at`. */
function zonedTime(at: number, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, ...ZONED_TIME_FORMAT }).formatToParts(
    at
  );
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((entry) => entry.type === type)?.value);
  return {
    year: part('year'),
    month: part('month'),
    day: part('day'),
    hour: part('hour'),
    minute: part('minute'),
    second: part('second'),
  };
}

/** Wall-clock time in `timeZone` minus UTC at the instant `at`, in ms. */
function zoneOffsetMs(at: number, timeZone: string): number {
  const { year, month, day, hour, minute, second } = zonedTime(at, timeZone);
  const wholeSecond = Math.floor(at / MS_PER_SECOND) * MS_PER_SECOND;
  return Date.UTC(year, month - 1, day, hour, minute, second) - wholeSecond;
}

// ---------------------------------------------------------------- document_chunks

async function selectStoredRows(
  serviceClient: ServiceClient,
  documentId: string
): Promise<StoredChunkRow[]> {
  const { data, error } = await serviceClient
    .from('document_chunks')
    .select('chunk_index, chunker:metadata->>chunker')
    .eq('document_id', documentId);
  if (error) throw error;
  return data;
}

async function deleteStoredRows(serviceClient: ServiceClient, documentId: string): Promise<void> {
  const { error } = await serviceClient
    .from('document_chunks')
    .delete()
    .eq('document_id', documentId);
  if (error) throw error;
}

/**
 * Best effort (logged, never thrown): a failed document's chunks would still reach chat (match_document_chunks does
 * not filter on status) and sit outside the budget (workspace_ingest_usage skips failed documents).
 */
async function deleteChunksOfFailedDocument(
  serviceClient: ServiceClient,
  documentId: string,
  log: ProcessDocumentDeps['log']
): Promise<void> {
  try {
    await deleteStoredRows(serviceClient, documentId);
  } catch (error: unknown) {
    log(`Indexing could not delete the chunks of failed document ${documentId}:`, error);
  }
}

async function insertRows(serviceClient: ServiceClient, rows: ChunkRow[]): Promise<void> {
  const { error } = await serviceClient
    .from('document_chunks')
    .insert(rows.map((row) => ({ ...row, embedding: asPgVector(row.embedding) })));
  if (error) throw error;
}
