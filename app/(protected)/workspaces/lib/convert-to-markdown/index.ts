// convertDocument: what the conversion Web Worker (worker.ts) runs for ONE file (coordinates one file's conversion into normalized, validated Markdown for worker.ts).
//   bytes -> size cap -> format converter (lazy-loaded per type [select and run the appropriate converter, using the supplied file type]; early budget / no-text exits while reading)
//   -> normalizeMarkdown -> validateMarkdown (the same check the server runs, so converter bugs fail fast here)
//   -> { markdown, pageCount, warnings, tokenEstimate, chunkEstimate }
// Every failure is a ConversionError (the Worker posts { code, message }).
import { normalizeMarkdown } from '@/app/(protected)/workspaces/lib/markdown/normalize-markdown.mjs';
import {
  MARKDOWN_VALIDATION_CODES as V,
  validateMarkdown,
  type MarkdownValidationCode,
  type UploadFileType,
} from '@/app/(protected)/workspaces/lib/markdown/validate-markdown.mjs';
import {
  CONVERSION_ERROR_CODES as CODES,
  CONVERSION_PHASES as PHASES,
  ConversionError,
  assertSourceSize,
  importConverterChunk,
  pickBudget,
  type ConversionBudget,
  type ConversionErrorCode,
  type ConversionProgressListener,
  type ConversionResult,
  type ConverterResult,
  type ConverterRunOptions,
} from '@/app/(protected)/workspaces/lib/convert-to-markdown/contract';
import type { PdfjsModule } from '@/app/(protected)/workspaces/lib/convert-to-markdown/utils/pdf';

/**
 * Budget fields (BUDGET_OPTION_KEYS) = the server's validateMarkdown budgets (absent = no check); tokenBudget and
 * maxDocumentTokens also drive the early exits while reading. pdfjs = the injected pdf.js build (PDF only);
 * transferBytes = `bytes` may be detached (the Worker owns its buffer).
 */
export interface ConvertDocumentOptions extends ConversionBudget {
  pdfjs?: PdfjsModule;
  /** where pdf.js loads its CMaps from (absolute URL ending in '/'), PDF only */
  cMapUrl?: string;
  onProgress?: ConversionProgressListener;
  transferBytes?: boolean;
}

type ConverterInput = ConverterRunOptions &
  Pick<ConvertDocumentOptions, 'pdfjs' | 'cMapUrl' | 'transferBytes'>;

type Converter = (bytes: Uint8Array, run: ConverterInput) => Promise<ConverterResult>;

/** Lazy per-type loaders: a PDF upload never downloads mammoth, a DOCX never downloads pdf.js. */
const CONVERTERS: Readonly<Record<UploadFileType, Converter>> = Object.freeze({
  pdf: async (bytes, run) =>
    (await importConverterChunk(() => import('./utils/pdf'))).pdfToMarkdown(bytes, run),
  docx: async (bytes, run) =>
    (await importConverterChunk(() => import('./utils/docx'))).docxToMarkdown(bytes, run),
  pptx: async (bytes, run) =>
    (await importConverterChunk(() => import('./utils/pptx'))).pptxToMarkdown(bytes, run),
  txt: async (bytes, run) =>
    (await importConverterChunk(() => import('./utils/txt'))).txtToMarkdown(bytes, run),
});

/** What a converter receives besides its bytes: the early-exit limits and the progress callback (nothing else, so a
 *  caller's option can never override a converter tunable). */
const converterRunOptions = ({
  tokenBudget,
  maxDocumentTokens,
  onProgress,
  pdfjs,
  cMapUrl,
  transferBytes,
}: ConvertDocumentOptions): ConverterInput => ({
  tokenBudget,
  maxDocumentTokens,
  onProgress,
  pdfjs,
  cMapUrl,
  transferBytes,
});

/** Validation failures that are the user's file, not our bug (the rest -> CONVERSION_FAILED). */
const VALIDATION_TO_CONVERSION_CODE: Readonly<
  Partial<Record<MarkdownValidationCode, ConversionErrorCode>>
> = Object.freeze({
  [V.NO_TEXT]: CODES.NO_TEXT,
  [V.OVER_BUDGET]: CODES.OVER_BUDGET,
  [V.TOO_LARGE]: CODES.TOO_LARGE,
  [V.TOO_COMPLEX]: CODES.TOO_COMPLEX,
});

/** NO_TEXT says what the user can do, per type (the validator's message is generic). */
export const NO_TEXT_MESSAGES: Readonly<Record<UploadFileType, string>> = Object.freeze({
  pdf: 'This PDF has no text that can be read: it is probably scanned. Run text recognition (OCR) on it and upload it again.',
  pptx: 'The slides contain no text (pictures and shapes without text are not read).',
  docx: 'The document contains no text.',
  txt: 'The file contains no text.',
});

/** Converter output before normalization (diagnostics / measurements). */
export async function convertToRawMarkdown(
  bytes: Uint8Array,
  fileType: UploadFileType,
  options: ConvertDocumentOptions = {}
): Promise<ConverterResult> {
  const convert = CONVERTERS[fileType];
  if (!convert)
    throw new ConversionError(CODES.WRONG_FORMAT, `Unsupported file type: ${fileType}.`);
  return convert(bytes, converterRunOptions(options));
}

/**
 * One original file -> normalized, validated markdown.
 * @returns chunkEstimate needs options.chunkConfig (null otherwise)
 */
export async function convertDocument(
  bytes: Uint8Array,
  fileType: UploadFileType,
  options: ConvertDocumentOptions = {}
): Promise<ConversionResult> {
  const { onProgress } = options;
  assertSourceSize(bytes.byteLength, fileType);
  const raw = await convertToRawMarkdown(bytes, fileType, options);
  const markdown = normalizeMarkdown(raw.markdown, {
    onProgress:
      onProgress && ((done, total) => onProgress({ phase: PHASES.NORMALIZING, done, total })),
  });
  onProgress?.({ phase: PHASES.VALIDATING });
  const check = validateMarkdown(markdown, {
    fileType,
    pageCount: raw.pageCount,
    ...pickBudget(options),
  });
  if (!check.ok) {
    const message = check.code === V.NO_TEXT ? NO_TEXT_MESSAGES[fileType] : check.message;
    throw new ConversionError(
      VALIDATION_TO_CONVERSION_CODE[check.code] ?? CODES.CONVERSION_FAILED,
      message
    );
  }
  return {
    markdown,
    pageCount: raw.pageCount,
    warnings: raw.warnings,
    tokenEstimate: check.tokenEstimate,
    chunkEstimate: check.chunkEstimate,
  };
}
