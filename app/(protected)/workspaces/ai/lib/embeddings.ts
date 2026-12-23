/**
 * Server-only (the Gemini client; tokenizer-coverage.ts uses node:zlib).
 * Prepares document chunks and chat questions for Gemini embedding requests and returns their vectors.
 *
 * - guardTokens: calculates a conservative token count to check text against the model's input limit.
 * - applyEmbeddingGuard / splitByGuard: splits oversized chunks at paragraph, line, or word boundaries,
 *   retaining document metadata and reserving input space for titles.
 * - buildEmbeddingInput: packages chunk text, title, document task type, vector dimensions, and token counts.
 * - buildQueryEmbeddingInput: packages a question with the query task type and vector dimensions;
 *   if too long, sends only the first fitting portion.
 * - groupEmbeddingInputs: puts consecutive chunks with matching titles and settings into batches
 *   within the supplied item/token limits | the main purpose of batching is to send several inputs in one API call, reducing the overhead of making a separate call for every chunk.
 * - embedDocumentGroup: sends one batch to Gemini and extracts a separate vector for each chunk.
 * - embedQuery / withQueryRetry: requests one question vector, retrying temporary failures up to
 *   three total attempts when the required wait is short enough.
 *
 * Document flow (across the upload and indexing pipeline):
 * Uploaded file → convert to Markdown → validate → save Markdown and document record
 * → split into chunks and prepare titles → split chunks further if embedding limits require it
 * → package and batch inputs → request one Gemini vector per chunk
 * → save chunks, vectors, and source metadata → mark document ready for search.
 *
 * Token estimates pace requests; guard counts check input limits. Uses server-only Gemini and tokenizer helpers.
 * Errors: @google/genai does not retry. EMBEDDING_API_ERRORS says which failures are transient: the ingest job retries them with backoff (embed-job.ts), embedQuery a few times without long waits (a chat message waits on it).
 */
import 'server-only';
import type { EmbedContentParameters, EmbedContentResponse } from '@google/genai';
import { AI_MODELS } from '@/app/(protected)/workspaces/ai/constants';
import { ai } from '@/app/(protected)/workspaces/ai/lib/gemini-client';
import {
  isSingleToken,
  mergesWithSpace,
  TOKENIZER_COVERAGE_INFO,
} from '@/app/(protected)/workspaces/ai/lib/utils/tokenizer-coverage';
import {
  ACTIVE_MODEL_LIMITS,
  CHUNK_SIZING,
  type EmbeddingModelLimits,
} from '@/app/(protected)/workspaces/ai/model-limits';
import {
  codePointAt,
  estimateTokens,
  forEachTokenCost,
  isHighSurrogate,
  isLowSurrogate,
  TOKEN_ESTIMATE,
  TOKEN_ESTIMATE_CALIBRATION,
} from '@/app/(protected)/workspaces/lib/markdown/token-estimate.mjs';

export const EMBEDDING_GUARD = Object.freeze({
  /** ASCII: actual tokens <= this x the estimate (the estimator's calibrated worst under-count). */
  ASCII_FACTOR: TOKEN_ESTIMATE_CALIBRATION.worstUnderCount,
  /** No ASCII or vocabulary character is more than one token. */
  MAX_KNOWN_CHAR_TOKENS: 1,
  /** Tokens of the API's wrapping of a config title (the chunk sizing's allowance). */
  TITLE_OVERHEAD_TOKENS: CHUNK_SIZING.TITLE_FORMAT_OVERHEAD_TOKENS,
  /** A split piece is measured inside its whole text; standing alone its first characters may cost a little more. */
  SPLIT_SLACK_TOKENS: 4,
  /** Split points searched backwards from the limit, strongest first. */
  SPLIT_BOUNDARIES: Object.freeze(['\n\n', '\n', ' ']),
  /** A boundary is used only when the piece keeps at least this share of its limit (else a hard cut). */
  MIN_PIECE_SHARE: 0.5,
});

/** Which failed embedContent calls are worth retrying, and what a 429 says (used by embed-job.ts and embedQuery). */
export const EMBEDDING_API_ERRORS = Object.freeze({
  /** Transient HTTP statuses (request timeout, rate limit, server errors); any other status fails at once. */
  RETRYABLE_STATUS: Object.freeze([408, 429, 500, 502, 503, 504]),
  /** Transient network failures, which have no HTTP status: error.code or error.cause.code (Node / undici fetch). */
  RETRYABLE_NETWORK_CODES: Object.freeze([
    'ECONNRESET',
    'ETIMEDOUT',
    'ECONNREFUSED',
    'EAI_AGAIN',
    'EPIPE',
    'UND_ERR_CONNECT_TIMEOUT',
    'UND_ERR_HEADERS_TIMEOUT',
    'UND_ERR_BODY_TIMEOUT',
    'UND_ERR_SOCKET',
  ]),
  /** Quota exhausted (per minute or per day). */
  RATE_LIMITED_STATUS: 429,
  /** google.rpc.RetryInfo in the error body (@google/genai ApiError.message is the JSON body): '"retryDelay": "37s"'. */
  RETRY_DELAY_PATTERN: /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/,
  /** A daily quota ran out: the 429 body names it (google.rpc.QuotaFailure quotaId '...PerDay...'). */
  RATE_LIMIT_DAILY_PATTERN: /PerDay/i,
});

/** Interactive retries of the chat-query embedding: few and short (a chat message waits; the chat UI offers a retry). */
export const QUERY_EMBEDDING = Object.freeze({
  /** Attempts per query (the first one included). */
  MAX_ATTEMPTS: 3,
  BACKOFF_BASE_MS: 500,
  BACKOFF_FACTOR: 2,
  /** A longer wait (e.g. a 429's RetryInfo delay once a quota ran out) fails the query instead of holding it. */
  MAX_RETRY_WAIT_MS: 2_000,
  /** Per attempt: a hung request is retried instead of holding the chat message. */
  TIMEOUT_MS: 5_000,
});

/** Per indexing batch: a hung request is retried instead of using up the whole run. */
const DOCUMENT_EMBEDDING_TIMEOUT_MS = 30_000;

const MS_PER_SECOND = 1_000;

/** EmbedContentConfig of an input (all inputs of one call share it). */
export interface EmbeddingConfig {
  taskType: string;
  outputDimensionality: number;
  title?: string;
}

export interface EmbeddingInput {
  contents: string;
  config: EmbeddingConfig;
}

/** A document chunk's input: estimatedTokens paces the job (TPM); guardTokens must stay <= model.maxInputTokens. */
export interface DocumentEmbeddingInput extends EmbeddingInput {
  estimatedTokens: number;
  guardTokens: number;
}

/** What a document input is built from: a chunk record (chunk-markdown.ts buildChunkRecords). */
export interface EmbeddingSource {
  content: string;
  embeddingTitle?: string;
}

/** Consecutive inputs that share one config (groupEmbeddingInputs); start = index of the first input. */
export interface EmbeddingInputGroup {
  start: number;
  inputs: DocumentEmbeddingInput[];
  estimatedTokens: number;
}

// ---------------------------------------------------------------- guard

function utf8Bytes(cp: number): number {
  if (cp < 0x80) return 1;
  if (cp < 0x800) return 2;
  if (cp < 0x10000) return 3;
  return 4;
}

/** Calls visit(i, tokens) for every UTF-16 code unit: an upper bound of the tokens it adds (see header). */
function forEachGuardCost(
  text: string,
  model: EmbeddingModelLimits,
  visit: (index: number, tokens: number) => void
): void {
  const knowsVocabulary = model.tokenizer === TOKENIZER_COVERAGE_INFO.tokenizer;
  forEachTokenCost(text, TOKEN_ESTIMATE, (i, cost) => {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      const calibrated = Math.min(
        EMBEDDING_GUARD.MAX_KNOWN_CHAR_TOKENS,
        cost * EMBEDDING_GUARD.ASCII_FACTOR
      );
      const beforeNonAscii = (code === 32 || code === 9) && text.charCodeAt(i + 1) >= 0x80;
      const merges = code === 32 && knowsVocabulary && mergesWithSpace(codePointAt(text, i + 1));
      visit(i, beforeNonAscii && !merges ? EMBEDDING_GUARD.MAX_KNOWN_CHAR_TOKENS : calibrated);
      return;
    }
    if (isLowSurrogate(code) && i > 0 && isHighSurrogate(text.charCodeAt(i - 1))) {
      visit(i, 0); // second half of a supplementary character
      return;
    }
    const cp = codePointAt(text, i);
    visit(
      i,
      knowsVocabulary && isSingleToken(cp) ? EMBEDDING_GUARD.MAX_KNOWN_CHAR_TOKENS : utf8Bytes(cp)
    );
  });
}

/** Upper bound of the actual tokens of `text` for `model` (see header). */
export function guardTokens(text: string, model: EmbeddingModelLimits): number {
  let total = 0;
  forEachGuardCost(text, model, (_, tokens) => {
    total += tokens;
  });
  return Math.ceil(total);
}

function guardPrefixSums(text: string, model: EmbeddingModelLimits): Float64Array {
  const sums = new Float64Array(text.length + 1);
  forEachGuardCost(text, model, (i, tokens) => {
    sums[i + 1] = sums[i] + tokens;
  });
  return sums;
}

// ---------------------------------------------------------------- inputs

/** Template text of the 'prefix' title mode. */
export function formatTitlePrefix(
  title: string,
  text: string,
  model: EmbeddingModelLimits
): string {
  return model.titlePrefixTemplate
    .replace('{title}', () => title || model.titlePrefixEmpty)
    .replace('{text}', () => text);
}

/** Guard tokens of a built input: contents + (config title + its wrapping). */
export function inputGuardTokens(input: EmbeddingInput, model: EmbeddingModelLimits): number {
  const title = input.config.title;
  return (
    guardTokens(input.contents, model) +
    (title ? guardTokens(title, model) + EMBEDDING_GUARD.TITLE_OVERHEAD_TOKENS : 0)
  );
}

/**
 * Document chunk -> { contents, config, estimatedTokens, guardTokens } for embedContent (config = taskType
 * RETRIEVAL_DOCUMENT + outputDimensionality [+ title]). estimatedTokens paces the job (TPM); guardTokens must stay
 * <= model.maxInputTokens (applyEmbeddingGuard makes sure).
 */
export function buildEmbeddingInput(
  record: EmbeddingSource,
  model: EmbeddingModelLimits
): DocumentEmbeddingInput {
  const title = model.titleMode === 'none' ? '' : (record.embeddingTitle ?? '');
  const base: EmbeddingConfig = {
    taskType: model.taskTypes.document,
    outputDimensionality: model.outputDimensionality,
  };
  let input: EmbeddingInput;
  if (model.titleMode === 'config') {
    input = { contents: record.content, config: title ? { ...base, title } : base };
  } else if (model.titleMode === 'prefix') {
    input = { contents: formatTitlePrefix(title, record.content, model), config: base };
  } else if (model.titleMode === 'none') {
    input = { contents: record.content, config: base };
  } else {
    throw new RangeError(`Unknown embedding titleMode '${String(model.titleMode)}'`);
  }
  const titleTokens = input.config.title
    ? estimateTokens(input.config.title) + EMBEDDING_GUARD.TITLE_OVERHEAD_TOKENS
    : 0;
  return {
    ...input,
    estimatedTokens: estimateTokens(input.contents) + titleTokens,
    guardTokens: inputGuardTokens(input, model),
  };
}

/** Chat query -> { contents, config } (RETRIEVAL_QUERY, no title), clipped so the API never truncates silently. */
export function buildQueryEmbeddingInput(
  query: string,
  model: EmbeddingModelLimits
): EmbeddingInput {
  const pieces = splitByGuard(
    query.trim(),
    model.maxInputTokens - EMBEDDING_GUARD.SPLIT_SLACK_TOKENS,
    model
  );
  return {
    contents: pieces[0] ?? '',
    config: { taskType: model.taskTypes.query, outputDimensionality: model.outputDimensionality },
  };
}

/** Guard tokens the content of a record with this title may use. */
function contentLimit(title: string, model: EmbeddingModelLimits): number {
  if (model.titleMode === 'config') {
    return (
      model.maxInputTokens -
      (title ? guardTokens(title, model) + EMBEDDING_GUARD.TITLE_OVERHEAD_TOKENS : 0)
    );
  }
  if (model.titleMode === 'prefix') {
    return model.maxInputTokens - guardTokens(formatTitlePrefix(title, '', model), model);
  }
  return model.maxInputTokens;
}

/**
 * Records whose input could pass model.maxInputTokens are split (at a blank line, line or space when possible);
 * the pieces keep the record's pages, section and title. Deterministic: the same records give the same output.
 */
export function applyEmbeddingGuard<
  SourceRecord extends EmbeddingSource & { tokenEstimate: number },
>(records: readonly SourceRecord[], model: EmbeddingModelLimits): SourceRecord[] {
  return records.flatMap((record) => {
    const title = model.titleMode === 'none' ? '' : (record.embeddingTitle ?? '');
    const limit = contentLimit(title, model);
    if (limit <= 0)
      throw new RangeError('The embedding title alone exceeds the model input limit.');
    if (guardTokens(record.content, model) <= limit) return [record];
    return splitByGuard(record.content, limit - EMBEDDING_GUARD.SPLIT_SLACK_TOKENS, model).map(
      (content) => ({
        ...record,
        content,
        tokenEstimate: estimateTokens(content),
      })
    );
  });
}

/** Pieces of `text` whose guard tokens stay within `limit` each, trimmed, none empty. */
export function splitByGuard(text: string, limit: number, model: EmbeddingModelLimits): string[] {
  const sums = guardPrefixSums(text, model);
  const pieces: string[] = [];
  let start = skipWhitespace(text, 0);
  while (start < text.length) {
    const end = lastFitting(sums, start, limit);
    const cut = end >= text.length ? text.length : cutPoint(text, sums, start, end, limit);
    const piece = text.slice(start, cut).trim();
    if (piece) pieces.push(piece);
    start = skipWhitespace(text, cut);
  }
  return pieces;
}

const skipWhitespace = (text: string, i: number) => {
  while (i < text.length && /\s/.test(text[i])) i++;
  return i;
};

/** Largest e > start with sums[e] - sums[start] <= limit (at least start + 1: one character always fits). */
function lastFitting(sums: Float64Array, start: number, limit: number): number {
  let lo = start + 1;
  let hi = sums.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (sums[mid] - sums[start] <= limit) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function cutPoint(
  text: string,
  sums: Float64Array,
  start: number,
  end: number,
  limit: number
): number {
  const minTokens = sums[start] + limit * EMBEDDING_GUARD.MIN_PIECE_SHARE;
  for (const boundary of EMBEDDING_GUARD.SPLIT_BOUNDARIES) {
    const at = text.lastIndexOf(boundary, end - boundary.length);
    if (at > start && sums[at] >= minTokens) return at + boundary.length;
  }
  let cut = end;
  while (cut > start + 1 && isLowSurrogate(text.charCodeAt(cut))) cut--; // never split a surrogate pair
  return cut;
}

// ---------------------------------------------------------------- batching

const configKey = (config: EmbeddingConfig) =>
  JSON.stringify([config.taskType, config.outputDimensionality, config.title ?? null]);

/**
 * Consecutive inputs with the same config, at most `maxItems` (default model.maxBatchItems) and `maxTokens`
 * estimated tokens per group (a group always holds at least one input).
 */
export function groupEmbeddingInputs(
  inputs: readonly DocumentEmbeddingInput[],
  model: Pick<EmbeddingModelLimits, 'maxBatchItems'>,
  {
    maxItems = model.maxBatchItems,
    maxTokens = Infinity,
  }: { maxItems?: number; maxTokens?: number } = {}
): EmbeddingInputGroup[] {
  const groups: EmbeddingInputGroup[] = [];
  inputs.forEach((input, i) => {
    const last = groups.at(-1);
    const fits =
      last &&
      last.inputs.length < maxItems &&
      last.estimatedTokens + input.estimatedTokens <= maxTokens &&
      configKey(last.inputs[0].config) === configKey(input.config);
    if (fits) {
      last.inputs.push(input);
      last.estimatedTokens += input.estimatedTokens;
    } else {
      groups.push({ start: i, inputs: [input], estimatedTokens: input.estimatedTokens });
    }
  });
  return groups;
}

/** @google/genai ai.models.embedContent params for one group (all items share the group's config). */
export function toEmbedContentParams(
  group: Pick<EmbeddingInputGroup, 'inputs'>,
  modelId: string
): EmbedContentParameters {
  return {
    model: modelId,
    contents: group.inputs.map((input) => input.contents),
    config: { ...group.inputs[0].config },
  };
}

// ---------------------------------------------------------------- errors

const errorText = (error: unknown) =>
  String((error as { message?: unknown } | null)?.message ?? '');

/** The HTTP status of a failed call (ApiError.status), or null (network error, code bug, ...). */
export function httpStatusOf(error: unknown): number | null {
  const { status, code } = (error ?? {}) as { status?: unknown; code?: unknown };
  const value = status ?? code;
  return typeof value === 'number' ? value : null;
}

/** Transient: a retryable HTTP status, or no status and a retryable network code (error.code / error.cause.code). */
export function isRetryableEmbeddingError(error: unknown): boolean {
  // our own timeout (abortSignal); its numeric code is not an HTTP status
  if (error instanceof Error && error.name === 'AbortError') return true;
  const status = httpStatusOf(error);
  if (status !== null) return EMBEDDING_API_ERRORS.RETRYABLE_STATUS.includes(status);
  const { code, cause } = (error ?? {}) as { code?: unknown; cause?: { code?: unknown } | null };
  return [code, cause?.code].some(
    (value) =>
      typeof value === 'string' && EMBEDDING_API_ERRORS.RETRYABLE_NETWORK_CODES.includes(value)
  );
}

/** The server's retry delay in ms (RetryInfo in the error body), or null. */
export function retryDelayHintMs(error: unknown): number | null {
  const match = EMBEDDING_API_ERRORS.RETRY_DELAY_PATTERN.exec(errorText(error));
  return match ? Math.ceil(Number(match[1]) * MS_PER_SECOND) : null;
}

/** A 429 for a daily quota: no retry succeeds before the quota resets. */
export function isDailyRateLimit(error: unknown): boolean {
  return (
    httpStatusOf(error) === EMBEDDING_API_ERRORS.RATE_LIMITED_STATUS &&
    EMBEDDING_API_ERRORS.RATE_LIMIT_DAILY_PATTERN.test(errorText(error))
  );
}

// ---------------------------------------------------------------- calls

/**
 * pgvector columns/args are typed as `string` in the generated database types, while supabase-js
 * sends a number[] as-is and pgvector parses it — this only bridges the type, runtime stays the same.
 */
export function asPgVector(values: number[]): string {
  return values as unknown as string;
}

/** One embedContent call for a group of document chunks: one vector per input (embed-job.ts paces and retries it). */
export async function embedDocumentGroup(
  group: Pick<EmbeddingInputGroup, 'inputs'>
): Promise<number[][]> {
  const params = toEmbedContentParams(group, AI_MODELS.embedding);
  const response = await ai.models.embedContent({
    ...params,
    config: { ...params.config, abortSignal: AbortSignal.timeout(DOCUMENT_EMBEDDING_TIMEOUT_MS) },
  });
  return (response.embeddings ?? []).map((embedding) => embedding.values ?? []);
}

/** Chat query -> its RETRIEVAL_QUERY vector (no title, clipped to the input limit), with QUERY_EMBEDDING retries. */
export async function embedQuery(text: string): Promise<number[]> {
  const input = buildQueryEmbeddingInput(text, ACTIVE_MODEL_LIMITS.embedding);
  const response = await withQueryRetry(() =>
    ai.models.embedContent({
      model: AI_MODELS.embedding,
      ...input,
      config: { ...input.config, abortSignal: AbortSignal.timeout(QUERY_EMBEDDING.TIMEOUT_MS) },
    })
  );
  const embedding = response.embeddings?.[0]?.values;

  if (!embedding) {
    throw new Error('Gemini embedding response contained no embedding values');
  }

  return embedding;
}

/** request() again after a transient error, while the wait stays short (QUERY_EMBEDDING). */
async function withQueryRetry(
  request: () => Promise<EmbedContentResponse>
): Promise<EmbedContentResponse> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await request();
    } catch (error: unknown) {
      const backoff =
        QUERY_EMBEDDING.BACKOFF_BASE_MS * QUERY_EMBEDDING.BACKOFF_FACTOR ** (attempt - 1);
      const delay = Math.max(backoff, retryDelayHintMs(error) ?? 0);
      const retry =
        attempt < QUERY_EMBEDDING.MAX_ATTEMPTS &&
        isRetryableEmbeddingError(error) &&
        delay <= QUERY_EMBEDDING.MAX_RETRY_WAIT_MS;
      if (!retry) throw error;
      await sleep(delay);
    }
  }
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
