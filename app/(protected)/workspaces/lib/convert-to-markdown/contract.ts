/*
 * Shared rules and helpers for the upload page, conversion worker, and converters.
 * Defines file-size limits, errors, progress updates, worker messages, and result shapes.
 * Also checks token budgets during conversion so clearly oversized documents stop early;
 * the final Markdown validation still decides whether the document fits.
 */
import type {
  ChunkEstimateConfig,
  UploadFileType,
} from '@/app/(protected)/workspaces/lib/markdown/validate-markdown.mjs';
import { TOKEN_ESTIMATE } from '@/app/(protected)/workspaces/lib/markdown/token-estimate.mjs';

export const CONVERSION_ERROR_CODES = Object.freeze({
  EMPTY: 'EMPTY', // zero bytes
  WRONG_FORMAT: 'WRONG_FORMAT', // the bytes are not the declared type (HTML saved as .docx, binary .txt, ...)
  LEGACY_FORMAT: 'LEGACY_FORMAT', // Word/PowerPoint 97-2003 binary renamed to .docx/.pptx
  ENCRYPTED: 'ENCRYPTED', // password-protected PDF / OOXML
  CORRUPT: 'CORRUPT', // damaged container, XML or PDF structure
  TOO_LARGE: 'TOO_LARGE', // size caps (source bytes, declared or actually inflated), too many parts/pages, markdown over the upload cap
  TOO_COMPLEX: 'TOO_COMPLEX', // nesting deeper than the limit, stack overflow, cyclic structure
  OVER_BUDGET: 'OVER_BUDGET', // more tokens than the workspace budget left (early checks while reading, or the final estimate)
  NO_TEXT: 'NO_TEXT', // nothing extractable (scanned PDF without OCR, image-only or empty deck)
  CONVERSION_FAILED: 'CONVERSION_FAILED', // unexpected error in our own converter code (a bug)
  // raised by the page-side Worker client or the Worker's chunk loader, never by a converter
  WORKER_UNAVAILABLE: 'WORKER_UNAVAILABLE', // the Worker (or one of its chunks) could not be created / loaded / sent no 'ready' in time
  TIMEOUT: 'TIMEOUT', // the Worker went silent for too long, or the conversion passed the overall limit (Worker terminated)
  FILE_UNREADABLE: 'FILE_UNREADABLE', // the browser could not read the selected file (moved, deleted, permission revoked)
});

export type ConversionErrorCode = keyof typeof CONVERSION_ERROR_CODES;

/** User-facing sentences for the errors the Worker client and the chunk loader raise (converters write their own). */
export const CONVERSION_MESSAGES = Object.freeze({
  RELOAD: 'The converter could not be loaded. Reload the page and try again.',
  UNSUPPORTED_BROWSER:
    'Your browser cannot run the file converter. Update it, or use a current Chrome, Edge, Firefox or Safari.',
  CRASHED: 'The converter stopped unexpectedly. Reload the page and try again.',
  INACTIVE: 'The converter stopped responding. Try again, or split the file into smaller parts.',
  TOO_SLOW: 'Converting this file took too long. Split it into smaller parts and try again.',
  UNREADABLE: 'The file could not be read from your device. Select it again and retry.',
});

const MB = 1024 * 1024;

/** Size caps checked BEFORE a file is read into memory (page: File.size) and again in the Worker. */
export const CONVERSION_LIMITS = Object.freeze({
  /**  Maximum original PDF, DOCX, or PPTX size; limits memory needed for conversion */
  MAX_SOURCE_BYTES: 50 * MB,
  /** Mirror of MARKDOWN_UPLOAD.MAX_MARKDOWN_BYTES (lib/markdown/validate-markdown.mjs): keep the two equal. Kept here
   *  because the page must not import the validator (micromark) just for this number. */
  MAX_MARKDOWN_BYTES: 4 * MB,
  /**
   * TXT source limit = twice the Markdown limit (2 × the 4 MB Markdown limit (8 MB)).
   * Allowing for UTF-16 files that may use twice the bytes of the converted UTF-8 Markdown.
   */
  TXT_SOURCE_PER_MARKDOWN_BYTES: 2,
});

/*
 * Return the original file-size limit: 8 MB for TXT, 50 MB for PDF/DOCX/PPTX.
 * Input: "txt"
 * Output: 8388608 (8 MB in bytes)
 */
export function maxSourceBytes(fileType: UploadFileType): number {
  const L = CONVERSION_LIMITS;
  return fileType === 'txt'
    ? Math.min(L.MAX_SOURCE_BYTES, L.MAX_MARKDOWN_BYTES * L.TXT_SOURCE_PER_MARKDOWN_BYTES)
    : L.MAX_SOURCE_BYTES;
}

/*
 * Checks whether the original file is too large, so conversion can stop before spending time and memory reading it. (File.size is known up front).
 * Input: 9437184 (9 MB), "txt"
 * Output: throws TOO_LARGE because TXT files are limited to 8 MB.
 * Files within the limit pass without returning a value.
 */
export function assertSourceSize(byteLength: number, fileType: UploadFileType): void {
  const max = maxSourceBytes(fileType);
  if (byteLength > max) {
    throw new ConversionError(
      CONVERSION_ERROR_CODES.TOO_LARGE,
      `The file is ${formatMegabytes(byteLength, Math.ceil)}, more than the ${formatMegabytes(max, Math.floor)} supported for .${fileType} files.`
    );
  }
}

/*
 * Format bytes as MB with one decimal. Round file sizes up and limits down | e.g., file size uses Math.ceil: 8.01 MB → 8.1 MB. & limit uses Math.floor: 8.09 MB → 8.0 MB.
 * so a slightly oversized file doesn't display the same size as its limit.
 * Input: 8388609 (8 MB + 1 byte), Math.ceil
 * Output: "8.1 MB"
 */
const formatMegabytes = (bytes: number, round: (value: number) => number) =>
  `${(round((bytes / MB) * 10) / 10).toFixed(1)} MB`;

export function truncateExample(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

/*
 * A normal Error with a conversion code so callers can identify the failure.
 * Input: "TOO_LARGE", "The file exceeds the 8 MB limit."
 * Output: an error with that code and message, named "ConversionError".
 */
export class ConversionError extends Error {
  declare readonly code: ConversionErrorCode;

  /** @param message user-facing sentence */
  constructor(code: ConversionErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ConversionError';
    this.code = code;
  }
}

// Maximum characters of the original error detail included in a conversion error message.
export const DETAIL_MAX_LENGTH = 160;

/*
 * Keep existing ConversionErrors, map RangeErrors to TOO_COMPLEX, and wrap
 * other errors using the fallback code plus a shortened error detail.
 * Returns the error; doesn't throw it
 * Input: Error("Invalid ZIP"), "CORRUPT", "The DOCX could not be read"
 * Output: ConversionError("CORRUPT", "The DOCX could not be read (Invalid ZIP).")
 */
export function toConversionError(
  error: unknown,
  fallbackCode: ConversionErrorCode,
  what: string
): ConversionError {
  if (error instanceof ConversionError) return error;
  if (error instanceof RangeError) {
    return new ConversionError(
      CONVERSION_ERROR_CODES.TOO_COMPLEX,
      'The file is too deeply nested or has circular structure.',
      { cause: error }
    );
  }
  const detail = String((error && (error as { message?: unknown }).message) || error)
    .split('\n')[0]
    .slice(0, DETAIL_MAX_LENGTH);
  return new ConversionError(fallbackCode, `${what} (${detail}).`, { cause: error });
}

/** Convert an error into plain code/message fields that worker messaging preserves. */
export function serializeConversionError(error: unknown): {
  code: ConversionErrorCode;
  message: string;
} {
  const typed = toConversionError(
    error,
    CONVERSION_ERROR_CODES.CONVERSION_FAILED,
    'The file could not be converted'
  );
  return { code: typed.code, message: typed.message };
}

/**
 * Runs/load a lazy `() => import('...')` of converter code.
 * If loading fails, report WORKER_UNAVAILABLE with a reload hint.
 */
export async function importConverterChunk<T>(load: () => Promise<T>): Promise<T> {
  try {
    return await load();
  } catch (error) {
    throw new ConversionError(
      CONVERSION_ERROR_CODES.WORKER_UNAVAILABLE,
      CONVERSION_MESSAGES.RELOAD,
      { cause: error }
    );
  }
}

/**
 * Field names pickBudget() copies from the upload page's options to send through the worker to validateMarkdown().
 */
export const BUDGET_OPTION_KEYS = Object.freeze([
  'tokenBudget', // tokens the workspace has left
  'chunkBudget', // chunks the workspace can still accept
  'maxDocumentTokens', // maximum tokens allowed for one document
  'maxDocumentChunks', // maximum chunks allowed for one document
  'chunkConfig', // chunk-sizing settings used to estimate how many chunks the document needs
] as const);

/** The validateMarkdown budgets (BUDGET_OPTION_KEYS); absent = no check, like the server's Infinity defaults. */
export interface ConversionBudget {
  tokenBudget?: number;
  chunkBudget?: number;
  maxDocumentTokens?: number;
  maxDocumentChunks?: number;
  chunkConfig?: ChunkEstimateConfig | null;
}

/*
 * Copy supplied budget fields into a new object; skip undefined or unrelated fields.
 * Input: { tokenBudget: 50000, chunkBudget: undefined }
 * Output: { tokenBudget: 50000 }
 */
export function pickBudget(source: ConversionBudget | null | undefined): ConversionBudget {
  const budget: Record<string, unknown> = {};
  for (const key of BUDGET_OPTION_KEYS) {
    const value = source?.[key];
    if (value !== undefined) budget[key] = value;
  }
  return budget as ConversionBudget;
}

/** Progress phases, in order (a converter may skip some). */
export const CONVERSION_PHASES = Object.freeze({
  LOADING: 'loading', // Load converter code/chunk
  READING: 'reading', // Extract text from the file.
  LAYOUT: 'layout', // Organize the content into Markdown.
  NORMALIZING: 'normalizing', // Clean and standardize the Markdown.
  VALIDATING: 'validating', // Check Markdown rules and upload budgets (the same check the server runs).
});

export type ConversionPhase = (typeof CONVERSION_PHASES)[keyof typeof CONVERSION_PHASES];

/** What a converter reports while it works; done/total count pages or slides where known. */
export interface ConversionProgress {
  phase: ConversionPhase;
  done?: number | null;
  total?: number | null;
}

export type ConversionProgressListener = (progress: ConversionProgress) => void;

/** PROGRESS as the Worker posts it and the page receives it (null = the phase has no count). */
export interface WorkerProgress {
  phase: ConversionPhase;
  done: number | null;
  total: number | null;
}

/** Runtime inputs every converter receives besides its bytes (tunables stay the converters' own). */
export interface ConverterRunOptions {
  /** workspace tokens left: early OVER_BUDGET while reading */
  tokenBudget?: number;
  /** tokens one upload may index: early TOO_LARGE while reading (checked first) */
  maxDocumentTokens?: number;
  onProgress?: ConversionProgressListener;
}

/** What every converter returns (see the contract at the top). */
export interface ConverterResult {
  markdown: string;
  pageCount: number | null;
  warnings: string[];
}

/** One converted, normalized and validated document (convertDocument / convertInWorker). */
export interface ConversionResult extends ConverterResult {
  tokenEstimate: number;
  /** null unless a chunkConfig was given */
  chunkEstimate: number | null;
}

// Message labels and timing limits for communication between the page and conversion worker.
export const CONVERSION_WORKER = Object.freeze({
  // Distinguish our messages from messages sent by pdf.js.
  SOURCE: 'reviewr-convert',

  MESSAGE: Object.freeze({
    READY: 'ready', // Worker loaded.
    CONVERT: 'convert', // Page asks worker to convert a file.
    PROGRESS: 'progress', // Worker reports its current stage.
    RESULT: 'result', // Worker returns the converted document.
    ERROR: 'error', // Worker reports a failure.
  }),

  // Fail if the worker doesn't announce READY within 10 seconds.
  READY_TIMEOUT_MS: 10_000,
  // Stop after 90 seconds without progress; each progress update restarts this timer.
  INACTIVITY_TIMEOUT_MS: 90_000,
  // Stop after 15 minutes from READY, regardless of progress.
  MAX_CONVERSION_MS: 15 * 60_000,
  // Space same-phase progress messages at least 200 ms apart; report phase changes immediately.
  PROGRESS_MIN_INTERVAL_MS: 200,
});

type MessageTypes = typeof CONVERSION_WORKER.MESSAGE;
type Tagged<T extends keyof MessageTypes> = {
  source: typeof CONVERSION_WORKER.SOURCE;
  type: MessageTypes[T];
};

/** Page -> Worker: one file to convert (the buffer is transferred, not copied). */
export type ConvertMessage = Tagged<'CONVERT'> &
  ConversionBudget & { fileType: UploadFileType; buffer: ArrayBuffer };

/** Worker -> page: READY on start, PROGRESS while working, then RESULT or ERROR. */
export type WorkerMessage =
  | Tagged<'READY'>
  | (Tagged<'PROGRESS'> & WorkerProgress)
  | (Tagged<'RESULT'> & ConversionResult)
  | (Tagged<'ERROR'> & { code: ConversionErrorCode; message: string });

/** Settings for rejecting clearly over-budget documents before conversion finishes. */
export const CONVERSION_BUDGET = Object.freeze({
  /** Count letters/digits at the estimator's cheapest weight: currently 0.25 tokens each. */
  MIN_TOKENS_PER_ALNUM: TOKEN_ESTIMATE.letter,

  /**
   * Stop early only above 125% of the budget, allowing for text removed later.
   * Final validation still enforces the original budget.
   */
  EARLY_EXIT_MARGIN: 1.25,
});

/** Match non-letter/non-number characters to remove before the minimum token estimate. */
const NOT_ALNUM = /[^\p{L}\p{N}]+/gu;
/**
 * lines whose text the normalizer may drop:
 * images (markdown or <img>, with alt text and URL), data: URIs, and link reference definitions ('[id]: url')
 */
const DROPPABLE_LINE = /!\[|<img\b|data:|^\s{0,3}\[[^\]\n]+\]:/i;

/** Lower bound of estimateTokens(markdown made from `text`) (UTF-16 units of letters/digits x the cheapest weight). */
/**
 * Estimate a minimum token count using only letters/digits at 0.25 (CONVERSION_BUDGET.MIN_TOKENS_PER_ALNUM) tokens each.
 * Used for early budget checks, not the final token estimate.
 * Input: "Hello, 123!"
 * After removal:     "Hello123"
 * Remaining length:  8
 * Calculation:       8 × 0.25
 * Output:            2
 */
export function minimumTokens(text: string): number {
  return text.replace(NOT_ALNUM, '').length * CONVERSION_BUDGET.MIN_TOKENS_PER_ALNUM;
}

/**
 * Sum minimum token estimates, skipping lines normalization might remove.
 * Used for early TXT budget checks; does not modify the text.
 * Input: "Hello\n![Chart](chart.png)\nWorld"
 * "Hello"              → 5 × 0.25 = 1.25
 * "![Chart](chart.png)" → skipped
 * "World"              → 5 × 0.25 = 1.25
 * Output: 2.5
 */
export function minimumTokensOfKeptLines(text: string): number {
  let total = 0;
  for (const line of text.split('\n')) if (!DROPPABLE_LINE.test(line)) total += minimumTokens(line);
  return total;
}

export interface BudgetGuard {
  /** throws once the document cannot fit */
  add(text: string): void;
  readonly minimum: number;
}

type BudgetErrorFactory = (minimum: number, budget: number) => ConversionError;

/**
 * Create a running token-budget checker for use while extracting text.
 * Each add() accumulates a low estimate and throws above 125% of the document
 * or remaining workspace budget. Missing/infinite budgets are not checked.
 * Input: { tokenBudget: 10 }, then add("a".repeat(51)).
 * Output: throws OVER_BUDGET: 51 letters × 0.25 = 12.75 tokens,
 * exceeding the early stopping limit of 10 × 1.25 = 12.5.
 * The extra 25% allows for text removed later; final validation still enforces 10 tokens.
 *
 * @param limits a bare number = tokenBudget; converters pass their options object. Infinity/undefined = no check.
 */
export function createBudgetGuard(
  limits: number | ConverterRunOptions | null | undefined,
  { measure = minimumTokens }: { measure?: (text: string) => number } = {}
): BudgetGuard {
  const {
    tokenBudget,
    maxDocumentTokens,
  }: { tokenBudget?: number | null; maxDocumentTokens?: number } =
    typeof limits === 'object' && limits !== null ? limits : { tokenBudget: limits };
  const margin = CONVERSION_BUDGET.EARLY_EXIT_MARGIN;
  const checks: { budget: number; limit: number; makeError: BudgetErrorFactory }[] = [];
  // TOO_LARGE is checked first, like validateMarkdown
  if (maxDocumentTokens !== undefined && Number.isFinite(maxDocumentTokens)) {
    checks.push({
      budget: maxDocumentTokens,
      limit: maxDocumentTokens * margin,
      makeError: tooLargeError,
    });
  }
  if (tokenBudget != null && Number.isFinite(tokenBudget)) {
    checks.push({ budget: tokenBudget, limit: tokenBudget * margin, makeError: overBudgetError });
  }
  let minimum = 0;
  return {
    add(text) {
      if (checks.length === 0) return;
      minimum += measure(text);
      const failed = checks.find((check) => minimum > check.limit);
      if (failed) throw failed.makeError(minimum, failed.budget);
    },
    get minimum() {
      return minimum;
    },
  };
}

/**
 * Create an error for exceeding the workspace's remaining token budget.
 * Input: 12750.5, 10000
 * Output: OVER_BUDGET saying at least 12750 tokens are needed, but only 10000 remain.
 */
export function overBudgetError(minimum: number, tokenBudget: number): ConversionError {
  return new ConversionError(
    CONVERSION_ERROR_CODES.OVER_BUDGET,
    `The document needs at least ${Math.floor(minimum)} tokens, more than the ${Math.max(0, tokenBudget)} left in this workspace.`
  );
}

/**
 * Create an error for exceeding the single-document token limit, suggesting smaller files.
 * Input: 12750.5, 10000
 * Output: TOO_LARGE saying the document needs at least 12750 tokens but allows at most 10000.
 */
export function tooLargeError(minimum: number, maxDocumentTokens: number): ConversionError {
  return new ConversionError(
    CONVERSION_ERROR_CODES.TOO_LARGE,
    `The document is too long to index in one upload (at least ${Math.floor(minimum)} tokens, at most ${maxDocumentTokens}). Split it into smaller files and upload them one by one.`
  );
}
