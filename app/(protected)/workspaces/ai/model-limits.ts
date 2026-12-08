/*
  ONE place listing each model's limits (keyed by the model ids in AI_MODELS), and everything DERIVED from them:
  switching models = editing AI_MODELS (ai/constants.ts) and AI_MODEL_LIMITS only.

  Central model-derived limits for document chunking and indexing.

  deriveChunkConfig:
  Uses AI model limits and CHUNK_SIZING to determine each chunk's maximum size, overlap, title allowance, and page-merge floor.

  deriveIngestBudget:
  Uses AI rate limits, INGEST_BUDGET, and the derived chunk config to determine query quota reserves, ingestion speed, job duration, and document/workspace limits.
*/
import {
  AI_MODELS,
  VECTOR_SIMILARITY_SEARCH_MATCH_LIMIT,
} from '@/app/(protected)/workspaces/ai/constants';
import { TOKEN_ESTIMATE_CALIBRATION } from '@/app/(protected)/workspaces/lib/markdown/token-estimate.mjs';
import type { Tables } from '@/database.types';

// How the embedding title (file name + heading path) reaches the model
// config = dedicated model title field | prefix = prepend it to the chunk text | none = omit it
export type EmbeddingTitleMode = 'config' | 'prefix' | 'none';

export interface EmbeddingModelLimits {
  maxInputTokens: number;
  rpm: number;
  tpm: number;
  rpd: number;
  outputDimensionality: number;
  tokenizer: string;
  titleMode: EmbeddingTitleMode;
  titlePrefixTemplate: string;
  titlePrefixEmpty: string;
  taskTypes: Readonly<{ document: string; query: string }>;
  maxBatchItems: number;
  batchCountsAsOneRequest: boolean;
}

export interface GenerationModelLimits {
  contextTokens: number;
  rpm: number;
  tpm: number;
  rpd: number;
}

// Model capacities and project free-tier quotas, keyed by model ID | project's rate limits - refer: https://aistudio.google.com/rate-limit
export const AI_MODEL_LIMITS = Object.freeze({
  embedding: Object.freeze({
    'gemini-embedding-001': Object.freeze<EmbeddingModelLimits>({
      /** Longer inputs are silently TRUNCATED, not rejected */
      maxInputTokens: 2048,
      rpm: 100,
      tpm: 30_000,
      rpd: 1_000,
      /** Must exactly match the dimension of `document_chunks.embedding` pgvector column (e.g. `vector(768)`) */
      outputDimensionality: 768,
      /** Vocabulary the embedding guard knows (ai/lib/utils/tokenizer-coverage.ts); another id = byte-fallback worst case. */
      tokenizer: 'gemma3-sentencepiece-262k',
      /** 'config' uses a model's dedicated title field; 'prefix' puts the title in the input text; 'none' omits it. */
      titleMode: 'config',
      /** Used by 'prefix' mode for models without a dedicated title field, avoiding changes to embedding request code. */
      titlePrefixTemplate: 'title: {title} | text: {text}',
      titlePrefixEmpty: 'none',
      taskTypes: Object.freeze({ document: 'RETRIEVAL_DOCUMENT', query: 'RETRIEVAL_QUERY' }),
      /** Items per batch call; @google/genai copies config.title to every item of one call. */
      maxBatchItems: 100,
      batchCountsAsOneRequest: false,
    }),
  }),
  // AI_MODELS.contentGeneration / queryReformulation
  generation: Object.freeze({
    'gemini-3.5-flash-lite': Object.freeze<GenerationModelLimits>({
      contextTokens: 1_048_576,
      rpm: 15,
      tpm: 250_000,
      rpd: 500,
    }),
    'gemini-3.1-flash-lite': Object.freeze<GenerationModelLimits>({
      contextTokens: 1_048_576,
      rpm: 15,
      tpm: 250_000,
      rpd: 500,
    }),
  }),
});

export const CHUNK_SIZING = Object.freeze({
  MAX_CHUNK_CHARS: 4000,
  MAX_OVERLAP_CHARS: 400,
  CHARS_PER_TOKEN: 4,
  /** Overlap as a share of the chunk (MAX_OVERLAP_CHARS / MAX_CHUNK_CHARS), capped at MAX_OVERLAP_CHARS. */
  OVERLAP_RATIO: 0.1,
  /** Reduces the embedding model’s working limit (e.g., from 2,048 to 1,024) estimated tokens, leaving (e.g., 50%) as safety allowance for estimator undercounting */
  EMBEDDING_SAFETY_FACTOR: 1 / TOKEN_ESTIMATE_CALIBRATION.worstUnderCount,
  /** Estimated tokens reserved for the embedding title (file name + heading path), incl. API formatting overhead. */
  TITLE_TOKEN_BUDGET: 64,
  /** Tokens of the API's own wrapping of the title ('title: ' + ' | text: ' in the equivalent prefix format). */
  TITLE_FORMAT_OVERHEAD_TOKENS: 8,
  /** Allocate 50% of generation context/TPM to retrieved chunks; leave the other 50% for system instructions, chat history, the user query, and response headroom */
  RETRIEVED_CONTEXT_SHARE: 0.5,
  /** Below this a model cannot be used for chunking | smaller targets lose context and create excessive embedding requests */
  MIN_CHUNK_TOKENS: 64,
  /** Pages/slides are merged into one chunk while the chunk is below chunkTokens x this (0.35 -> 336 of 960). */
  PAGE_MERGE_FLOOR_SHARE: 0.35,
});

export interface ChunkConfig {
  // Final maximum estimated tokens per chunk: the smallest of cap, embedding, and generation bounds
  chunkTokens: number;

  // Estimated tokens repeated between adjacent chunks
  overlapTokens: number;

  // Estimated-token allowance reserved for the embedding title
  titleTokens: number;

  // Pages/slides below this token count may be merged with the next page/slide
  mergeFloorTokens: number;

  // The bound that determined chunkTokens
  limitedBy: 'cap' | 'embedding' | 'generation';

  bounds: {
    cap: number; // The 4,000-character chunk cap converted to estimated tokens
    embedding: number; // Maximum content tokens that safely fit the embedding model
    generation: number; // Maximum content tokens allowed per retrieved chunk in the generation prompt
  };
}

export function deriveChunkConfig({
  embedding,
  generation,
  matchLimit = 1,
}: {
  embedding: Pick<EmbeddingModelLimits, 'maxInputTokens'>;
  generation?: { contextTokens: number; tpm?: number };
  matchLimit?: number;
}): ChunkConfig {
  const cap = Math.floor(CHUNK_SIZING.MAX_CHUNK_CHARS / CHUNK_SIZING.CHARS_PER_TOKEN);
  const embeddingBound =
    Math.floor(embedding.maxInputTokens * CHUNK_SIZING.EMBEDDING_SAFETY_FACTOR) -
    CHUNK_SIZING.TITLE_TOKEN_BUDGET;
  const generationWindow = generation
    ? Math.min(generation.contextTokens, generation.tpm ?? Infinity)
    : Infinity;
  const generationBound = Number.isFinite(generationWindow)
    ? Math.floor(
        (generationWindow * CHUNK_SIZING.RETRIEVED_CONTEXT_SHARE) / Math.max(1, matchLimit)
      )
    : Infinity;

  const bounds = { cap, embedding: embeddingBound, generation: generationBound };
  const chunkTokens = Math.min(cap, embeddingBound, generationBound);
  if (chunkTokens < CHUNK_SIZING.MIN_CHUNK_TOKENS) {
    throw new RangeError(
      `Model limits allow only ${chunkTokens} tokens per chunk (minimum ${CHUNK_SIZING.MIN_CHUNK_TOKENS}).`
    );
  }
  const limitedBy =
    chunkTokens === cap ? 'cap' : chunkTokens === embeddingBound ? 'embedding' : 'generation';
  const overlapCap = Math.floor(CHUNK_SIZING.MAX_OVERLAP_CHARS / CHUNK_SIZING.CHARS_PER_TOKEN);
  const overlapTokens = Math.min(overlapCap, Math.floor(chunkTokens * CHUNK_SIZING.OVERLAP_RATIO));
  return {
    chunkTokens,
    overlapTokens,
    titleTokens: CHUNK_SIZING.TITLE_TOKEN_BUDGET,
    mergeFloorTokens: Math.round(chunkTokens * CHUNK_SIZING.PAGE_MERGE_FLOOR_SHARE),
    limitedBy,
    bounds,
  };
}

// ---------------------------------------------------------------- ingest budget

export const INGEST_BUDGET = Object.freeze({
  /** Vercel Hobby with Fluid compute: max duration of the function that runs the background job (after()).
   * Each job has their own timer - 300secs
   */
  FUNCTION_MAX_DURATION_SECONDS: 300,
  /** Reserves 60 seconds for startup, downloading, chunking, retries, saving results, and cleanup | 300 − 60 = 240 seconds available for embedding */
  JOB_RESERVED_SECONDS: 60,
  /** Estimated tokens of one chat-query (after reformulation) embedding input (reformulated question). */
  CHAT_QUERY_TOKENS: 128,
  /** Reserve at most 25% of embedding RPM, TPM, and RPD for embedQuery(); document ingestion uses the remainder */
  QUERY_RESERVE_MAX_SHARE: 0.25,
  /** Share of a day's ingestion requests that one workspace may hold (0.5 = two full workspaces per day) | cap one workspace at 50% of ingestion RPD after reserving 25% for query embeddings*/
  WORKSPACE_DAILY_INGEST_SHARE: 0.5,
  /** Average share of chunkTokens a chunk's content uses (same value as validate-markdown's CHUNK_FILL_RATIO) | calculate a percentage against deriveChunkConfig > chunkTokens */
  PLANNED_CHUNK_FILL: 0.85,
  /** Share of one job's tokens the chunk titles may take (bounds the chunk cap by TPM; corpus: titles were 1-11%). */
  JOB_TITLE_TOKEN_SHARE: 0.25,
});

/** claim_document_indexing lease (INDEXING.LEASE_SECONDS in ai/lib/process-document.ts): a 'processing' document
 *  updated less than this ago has a run in progress. Longer than a run can last (FUNCTION_MAX_DURATION_SECONDS), so
 *  the document of a run that was killed can be claimed again afterwards. Client-safe here because the document list
 *  uses it too: it resumes such a document once the lease has expired | 30secs extra safety headroom beyond FUNCTION_MAX_DURATION_SECONDS - preventing another worker from starting while the previous function may still be finishing */
export const INDEXING_LEASE_SECONDS = 330;

export interface IngestBudget {
  // Embedding quota kept available for embedQuery()
  // rpm/rpd = min(generation limit, 25% of embedding limit)
  // tpm = min(reserved rpm × 128 query tokens, 25% of embedding tpm)
  // Current: 15 rpm / 1,920 tpm / 250 rpd
  queryReserve: { rpm: number; rpd: number; tpm: number };

  // Embedding quota remaining for document indexing
  // embedding quota minus queryReserve
  // Current: 85 rpm / 28,080 tpm / 750 rpd
  ingest: { rpm: number; tpm: number; rpd: number };

  // Maximum work one indexing job can perform
  // seconds = FUNCTION_MAX_DURATION_SECONDS − JOB_RESERVED_SECONDS or [300 − 60 = 240 seconds]
  // minutes = 240 ÷ 60 = 4 minutes
  // chunks = 85 ingest rpm × 4 minutes × 1 chunk/request = 340
  // tokens = 28,080 ingest tpm × 4 minutes = 112,320
  perJob: { seconds: number; chunks: number; tokens: number };

  // Maximum size accepted for one uploaded document
  // Limited by per-job chunks/tokens, workspace capacity, titles, and overlap
  // Current: 340 chunks / 82,327 content tokens
  perDocument: { chunks: number; tokens: number };

  // Maximum indexed content one workspace may hold
  // chunks = ingest rpd × 50%
  // tokens = chunks × 960 chunkTokens × 85% planned fill
  // Current: 375 chunks / 306,000 content tokens
  workspace: { chunks: number; tokens: number };
}

export function deriveIngestBudget({
  embedding,
  generation,
  chunkConfig,
}: {
  embedding: Pick<EmbeddingModelLimits, 'rpm' | 'tpm' | 'rpd'> &
    Partial<Pick<EmbeddingModelLimits, 'maxBatchItems' | 'batchCountsAsOneRequest'>>;
  generation: Pick<GenerationModelLimits, 'rpm' | 'rpd'>;
  chunkConfig: Pick<ChunkConfig, 'chunkTokens' | 'overlapTokens' | 'titleTokens'>;
}): IngestBudget {
  const reserve = (generationLimit: number, embeddingLimit: number) =>
    Math.min(
      generationLimit,
      Math.max(1, Math.floor(embeddingLimit * INGEST_BUDGET.QUERY_RESERVE_MAX_SHARE))
    );
  const reservedRpm = reserve(generation.rpm, embedding.rpm);
  const queryReserve = {
    rpm: reservedRpm,
    rpd: reserve(generation.rpd, embedding.rpd),
    tpm: Math.min(
      reservedRpm * INGEST_BUDGET.CHAT_QUERY_TOKENS,
      Math.floor(embedding.tpm * INGEST_BUDGET.QUERY_RESERVE_MAX_SHARE)
    ),
  };
  const ingest = {
    rpm: embedding.rpm - queryReserve.rpm,
    tpm: embedding.tpm - queryReserve.tpm,
    rpd: embedding.rpd - queryReserve.rpd,
  };
  if (ingest.rpm <= 0 || ingest.tpm <= 0 || ingest.rpd <= 0) {
    throw new RangeError(
      'The chat-query reserve leaves no embedding quota for document ingestion.'
    );
  }
  const chunksPerRequest = embedding.batchCountsAsOneRequest ? (embedding.maxBatchItems ?? 1) : 1;
  const jobSeconds =
    INGEST_BUDGET.FUNCTION_MAX_DURATION_SECONDS - INGEST_BUDGET.JOB_RESERVED_SECONDS;
  const jobMinutes = jobSeconds / 60;
  const perJob = {
    seconds: jobSeconds,
    chunks: Math.floor(ingest.rpm * jobMinutes) * chunksPerRequest,
    tokens: Math.floor(ingest.tpm * jobMinutes),
  };
  const workspaceChunks =
    Math.floor(ingest.rpd * INGEST_BUDGET.WORKSPACE_DAILY_INGEST_SHARE) * chunksPerRequest;
  const workspace = {
    chunks: workspaceChunks,
    tokens: Math.floor(
      workspaceChunks * chunkConfig.chunkTokens * INGEST_BUDGET.PLANNED_CHUNK_FILL
    ),
  };
  const titleBound = Math.floor(
    (perJob.tokens * INGEST_BUDGET.JOB_TITLE_TOKEN_SHARE) / chunkConfig.titleTokens
  );
  const documentChunks = Math.min(perJob.chunks, workspace.chunks, titleBound);
  const overlapGrowth = 1 + chunkConfig.overlapTokens / chunkConfig.chunkTokens; // overlap is embedded twice
  const documentTokens = Math.floor(
    (perJob.tokens - documentChunks * chunkConfig.titleTokens) / overlapGrowth
  );
  const perDocument = {
    chunks: documentChunks,
    tokens: Math.min(documentTokens, workspace.tokens),
  };
  return { queryReserve, ingest, perJob, perDocument, workspace };
}

/** Estimated tokens / chunks a workspace already holds (the workspace_ingest_usage RPC). */
export interface WorkspaceIngestUsage {
  usedTokens: number;
  usedChunks: number;
}

/** The workspace_ingest_usage sum, from the live documents rows: estimates of the non-failed documents. */
export function sumIngestUsage(
  documents: Pick<Tables<'documents'>, 'status' | 'token_estimate' | 'chunk_estimate'>[]
): WorkspaceIngestUsage {
  let usedTokens = 0;
  let usedChunks = 0;
  for (const d of documents) {
    if (d.status === 'failed') continue;
    usedTokens += d.token_estimate ?? 0;
    usedChunks += d.chunk_estimate ?? 0;
  }
  return { usedTokens, usedChunks };
}

/** validateMarkdown's budget meta; also the converters' budget options. */
export interface UploadBudget {
  tokenBudget: number; // tokens remaining in the workspace.
  chunkBudget: number; // chunks remaining in the workspace.
  maxDocumentChunks: number; // maximum chunks allowed for one document.
  maxDocumentTokens: number; // maximum content tokens allowed for one document.
}

// Return the workspace capacity remaining and the maximum allowed for one document | refer: workspace_ingest_usage RPC
export function uploadBudgetFor(
  { usedTokens, usedChunks }: WorkspaceIngestUsage,
  ingestBudget: Pick<IngestBudget, 'workspace' | 'perDocument'>
): UploadBudget {
  return {
    tokenBudget: Math.max(0, ingestBudget.workspace.tokens - usedTokens),
    chunkBudget: Math.max(0, ingestBudget.workspace.chunks - usedChunks),
    maxDocumentChunks: ingestBudget.perDocument.chunks,
    maxDocumentTokens: ingestBudget.perDocument.tokens,
  };
}

// ---------------------------------------------------------------- the models in use (AI_MODELS)

export const ACTIVE_MODEL_LIMITS = Object.freeze({
  embedding: AI_MODEL_LIMITS.embedding[AI_MODELS.embedding],
  generation: AI_MODEL_LIMITS.generation[AI_MODELS.contentGeneration],
});

/** Chunk sizing of the models in use | ensures up to VECTOR_SIMILARITY_SEARCH_MATCH_LIMIT retrieved chunks can later fit in one generation prompt */
export const ACTIVE_CHUNK_CONFIG: Readonly<ChunkConfig> = Object.freeze(
  deriveChunkConfig({ ...ACTIVE_MODEL_LIMITS, matchLimit: VECTOR_SIMILARITY_SEARCH_MATCH_LIMIT })
);

/** Ingest budget of the models in use (rate pacing, per-run deadline, per-document and workspace caps). */
export const ACTIVE_INGEST_BUDGET: Readonly<IngestBudget> = Object.freeze(
  deriveIngestBudget({ ...ACTIVE_MODEL_LIMITS, chunkConfig: ACTIVE_CHUNK_CONFIG })
);
