/**
 * Runs resumable document embedding, pacing requests and saving completed chunks progressively.
 *
 * Markdown → rebuild guarded chunks (recreate chunks and split any exceeding embedding input limits) → plan resume or restart → skip saved chunks
 * → batch remaining inputs → wait for quota → request and check vectors → save rows
 * → return complete or partial progress.
 *
 * - buildDocumentRecords: prepares chunks that fit the embedding input guard.
 * - chunkerFingerprint / planResume: identify compatible saved progress and chunks to skip.
 * - createRateLimiter / withRetry: pace requests and retry temporary failures up to six total attempts.
 * - toChunkRow / checkVectors: attach source metadata and check vector counts and dimensions.
 * - runEmbeddingJob: coordinates requests and inserts rows in batches of up to 20.
 *
 * Stops early when time or quota runs out; attempts to save buffered results before exiting.
 * The caller supplies embedding and database operations and manages document status and rescheduling.
 *
 * A unique index on document_chunks (document_id, chunk_index) makes a concurrent duplicate run fail instead of doubling rows; claim_document_indexing lets only one run of a document start at a time.
 */

import 'server-only';
import {
  buildChunkRecords,
  CHUNKER_VERSION,
  type ChunkRecord,
  type RecordChunkConfig,
} from '@/app/(protected)/workspaces/ai/lib/utils/chunk-markdown';
import {
  applyEmbeddingGuard,
  buildEmbeddingInput,
  EMBEDDING_API_ERRORS,
  groupEmbeddingInputs,
  httpStatusOf,
  isDailyRateLimit,
  isRetryableEmbeddingError,
  retryDelayHintMs,
  type EmbeddingInputGroup,
} from '@/app/(protected)/workspaces/ai/lib/embeddings';
import type { EmbeddingModelLimits } from '@/app/(protected)/workspaces/ai/model-limits';

export const EMBED_JOB = Object.freeze({
  /** Rows per insert; rows are inserted once this many are buffered, so a hard kill loses fewer than this many
   *  rows plus one call's. */
  INSERT_BATCH_ROWS: 20,
  /** Attempts per request (the first one included). */
  MAX_ATTEMPTS: 6,
  BACKOFF_BASE_MS: 1_000,
  BACKOFF_FACTOR: 1.7,
  BACKOFF_MAX_MS: 30_000,
  /** A request + an insert must fit before the deadline. */
  REQUEST_RESERVE_MS: 5_000,
  /** RPM / TPM window. */
  RATE_WINDOW_MS: 60_000,
});

/** Why a run ended early (result.stopReason); null when it completed. */
export const STOP_REASON = Object.freeze({ deadline: 'deadline', rateLimited: 'rate_limited' });

export type StopReason = (typeof STOP_REASON)[keyof typeof STOP_REASON];

/** The 429 that ended a 'rate_limited' run: its RetryInfo delay (null = none) and whether a daily quota ran out. */
export interface RateLimitStop {
  retryDelayMs: number | null;
  daily: boolean;
}

/** A stored document_chunks row as planResume needs it (chunker = metadata->>'chunker'). */
export interface StoredChunkRow {
  chunk_index: number;
  chunker?: string | null;
}

export interface ChunkRowContext {
  documentId: string;
  workspaceId: string;
  fingerprint: string;
}

/** document_chunks.metadata of a row (a type alias, so it stays assignable to the generated Json type). */
export type ChunkRowMetadata = {
  section: string;
  token_estimate: number;
  chunker: string;
  /** Only for chunks merged from several pages. */
  page_end?: number;
};

/** A document_chunks row (embedding still a number[]: the insert bridges it with asPgVector). */
export interface ChunkRow {
  document_id: string;
  workspace_id: string;
  chunk_index: number;
  content: string;
  page_number: number | null;
  embedding: number[];
  metadata: ChunkRowMetadata;
}

export interface EmbeddingJobParams {
  /** buildDocumentRecords() output */
  records: readonly ChunkRecord[];
  /** chunk_index values already stored (planResume) */
  done?: ReadonlySet<number>;
  /** one API call (embedDocumentGroup(group): one vector per group input) */
  embed: (group: EmbeddingInputGroup) => Promise<number[][]>;
  insertRows: (rows: ChunkRow[]) => Promise<void>;
  /** AI_MODEL_LIMITS.embedding[id] */
  model: EmbeddingModelLimits;
  /** deriveIngestBudget().ingest */
  rate: { rpm: number; tpm: number };
  rowContext: ChunkRowContext;
  /** ms timestamp (run start + perJob.seconds) */
  deadline: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface EmbeddingJobResult {
  status: 'complete' | 'partial';
  stopReason: StopReason | null;
  total: number;
  stored: number;
  embedded: number;
  requests: number;
  /** Set when stopReason is 'rate_limited'. */
  rateLimit: RateLimitStop | null;
}

/** Identifies how rows were made; rows with another fingerprint cannot be resumed. */
export function chunkerFingerprint(
  chunkConfig: RecordChunkConfig,
  modelId: string,
  model: Pick<EmbeddingModelLimits, 'titleMode'>
): string {
  const { chunkTokens, overlapTokens, titleTokens, mergeFloorTokens = 0 } = chunkConfig;
  return [
    CHUNKER_VERSION,
    `${chunkTokens}/${overlapTokens}/${titleTokens}/${mergeFloorTokens}`,
    modelId,
    model.titleMode,
  ].join('|');
}

/** The document's records in chunk_index order (chunked, then split where the embedding guard requires). */
export function buildDocumentRecords(
  markdown: string,
  {
    fileName,
    chunkConfig,
    model,
  }: { fileName: string; chunkConfig: RecordChunkConfig; model: EmbeddingModelLimits }
): ChunkRecord[] {
  return applyEmbeddingGuard(buildChunkRecords(markdown, { fileName, chunkConfig }), model);
}

/** restart = delete the stored rows and embed everything; done = the chunk_index values to skip. */
export function planResume(
  storedRows: readonly StoredChunkRow[],
  fingerprint: string,
  total: number
): { restart: boolean; done: Set<number> } {
  const done = new Set<number>();
  for (const row of storedRows) {
    const usable =
      row.chunker === fingerprint &&
      Number.isInteger(row.chunk_index) &&
      row.chunk_index >= 0 &&
      row.chunk_index < total &&
      !done.has(row.chunk_index);
    if (!usable) return { restart: true, done: new Set() };
    done.add(row.chunk_index);
  }
  return { restart: false, done };
}

/** document_chunks row (section and page_end in metadata; page_end only for chunks merged from several pages). */
export function toChunkRow(
  record: Pick<ChunkRecord, 'content' | 'pageNumber' | 'pageEnd' | 'section' | 'tokenEstimate'>,
  chunkIndex: number,
  { documentId, workspaceId, fingerprint }: ChunkRowContext,
  embedding: number[]
): ChunkRow {
  const metadata: ChunkRowMetadata = {
    section: record.section,
    token_estimate: record.tokenEstimate,
    chunker: fingerprint,
  };
  if (record.pageNumber !== null && record.pageEnd !== null && record.pageEnd > record.pageNumber) {
    metadata.page_end = record.pageEnd;
  }
  return {
    document_id: documentId,
    workspace_id: workspaceId,
    chunk_index: chunkIndex,
    content: record.content,
    page_number: record.pageNumber,
    embedding,
    metadata,
  };
}

/** Sliding-window RPM/TPM pacing. */
export function createRateLimiter({ rpm, tpm }: { rpm: number; tpm: number }, windowMs: number) {
  const log: { at: number; requests: number; tokens: number }[] = [];
  const fits = (usedRequests: number, usedTokens: number, requests: number, tokens: number) =>
    usedRequests + requests <= rpm && usedTokens + tokens <= tpm;
  return {
    /** ms to wait at time `t` before `requests` requests with `tokens` tokens fit the window. */
    waitMs(requests: number, tokens: number, t: number): number {
      while (log.length && log[0].at + windowMs <= t) log.shift();
      let usedRequests = 0;
      let usedTokens = 0;
      for (const entry of log) {
        usedRequests += entry.requests;
        usedTokens += entry.tokens;
      }
      if (fits(usedRequests, usedTokens, requests, tokens)) return 0;
      for (const entry of log) {
        usedRequests -= entry.requests;
        usedTokens -= entry.tokens;
        if (fits(usedRequests, usedTokens, requests, tokens)) return entry.at + windowMs - t;
      }
      return windowMs;
    },
    record(requests: number, tokens: number, t: number): void {
      log.push({ at: t, requests, tokens });
    },
  };
}

interface JobClock {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  deadline: number;
}

type Attempt<T> = { value: T } | { stop: StopReason; rateLimit: RateLimitStop | null };

/** fn() with backoff on transient errors: { value }, or { stop } when the run should end as 'partial'. */
async function withRetry<T>(
  fn: () => Promise<T>,
  { now, sleep, deadline }: JobClock
): Promise<Attempt<T>> {
  for (let attempt = 1; ; attempt++) {
    try {
      return { value: await fn() };
    } catch (error: unknown) {
      if (!isRetryableEmbeddingError(error)) throw error;
      const rateLimited = httpStatusOf(error) === EMBEDDING_API_ERRORS.RATE_LIMITED_STATUS;
      const quotaStop = () => ({
        stop: STOP_REASON.rateLimited,
        rateLimit: { retryDelayMs: retryDelayHintMs(error), daily: isDailyRateLimit(error) },
      });
      if (rateLimited && isDailyRateLimit(error)) return quotaStop();
      if (attempt >= EMBED_JOB.MAX_ATTEMPTS) {
        if (rateLimited) return quotaStop();
        throw error;
      }
      const backoff = Math.min(
        EMBED_JOB.BACKOFF_MAX_MS,
        EMBED_JOB.BACKOFF_BASE_MS * EMBED_JOB.BACKOFF_FACTOR ** (attempt - 1)
      );
      const delay = Math.max(backoff, retryDelayHintMs(error) ?? 0);
      if (now() + delay + EMBED_JOB.REQUEST_RESERVE_MS > deadline) {
        return rateLimited ? quotaStop() : { stop: STOP_REASON.deadline, rateLimit: null };
      }
      await sleep(delay);
    }
  }
}

/** Embeds the records whose chunk_index is not in `done`, inserting rows as it goes. */
export async function runEmbeddingJob({
  records,
  done = new Set(),
  embed,
  insertRows,
  model,
  rate,
  rowContext,
  deadline,
  now = Date.now,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}: EmbeddingJobParams): Promise<EmbeddingJobResult> {
  const pending = records
    .map((record, index) => ({ record, index }))
    .filter(({ index }) => !done.has(index));
  const inputs = pending.map(({ record }) => buildEmbeddingInput(record, model));
  const tooLong = inputs.findIndex((input) => input.guardTokens > model.maxInputTokens);
  if (tooLong !== -1) {
    throw new RangeError(
      `Chunk ${pending[tooLong].index} could exceed the embedding input limit (run applyEmbeddingGuard).`
    );
  }
  const batchIsOneRequest = model.batchCountsAsOneRequest;
  let maxItems = model.maxBatchItems;
  if (!batchIsOneRequest) maxItems = Math.min(maxItems, rate.rpm);
  const groups = groupEmbeddingInputs(inputs, model, { maxItems, maxTokens: rate.tpm });
  const limiter = createRateLimiter(rate, EMBED_JOB.RATE_WINDOW_MS);
  const clock: JobClock = { now, sleep, deadline };
  let buffer: ChunkRow[] = [];
  let embedded = 0;
  let requests = 0;
  let stopReason: StopReason | null = null;
  let rateLimit: RateLimitStop | null = null;
  const flush = async () => {
    while (buffer.length > 0) {
      const rows = buffer.slice(0, EMBED_JOB.INSERT_BATCH_ROWS);
      buffer = buffer.slice(rows.length);
      await insertRows(rows);
    }
  };
  try {
    for (const group of groups) {
      const groupRequests = batchIsOneRequest ? 1 : group.inputs.length;
      const wait = limiter.waitMs(groupRequests, group.estimatedTokens, now());
      if (now() + wait + EMBED_JOB.REQUEST_RESERVE_MS > deadline) {
        stopReason = STOP_REASON.deadline;
        break;
      }
      if (wait > 0) await sleep(wait);
      const attempt = await withRetry(() => embed(group), clock);
      if ('stop' in attempt) {
        stopReason = attempt.stop;
        rateLimit = attempt.rateLimit;
        break;
      }
      const vectors = attempt.value;
      limiter.record(groupRequests, group.estimatedTokens, now());
      requests += groupRequests;
      checkVectors(vectors, group.inputs.length, model.outputDimensionality);
      group.inputs.forEach((_, k) => {
        const { record, index } = pending[group.start + k];
        buffer.push(toChunkRow(record, index, rowContext, vectors[k]));
      });
      embedded += group.inputs.length;
      if (buffer.length >= EMBED_JOB.INSERT_BATCH_ROWS) await flush();
    }
  } finally {
    await flush(); // keep finished work even when an error is thrown
  }
  const status = stopReason ? 'partial' : 'complete';
  return {
    status,
    stopReason,
    total: records.length,
    stored: done.size + embedded,
    embedded,
    requests,
    rateLimit,
  };
}

function checkVectors(vectors: unknown, count: number, dimensions: number): void {
  if (!Array.isArray(vectors) || vectors.length !== count) {
    const received = Array.isArray(vectors) ? vectors.length : 0;
    throw new Error(`The embedding response has ${received} vectors for ${count} inputs.`);
  }
  for (const vector of vectors) {
    if (!Array.isArray(vector) || vector.length !== dimensions) {
      const values = Array.isArray(vector) ? vector.length : 0;
      throw new Error(`An embedding has ${values} values, expected ${dimensions}.`);
    }
  }
}
