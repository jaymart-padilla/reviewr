/**
 * Input hygiene for the one-.md-per-request upload. The page runs it before sending (fast feedback),
 * the server runs it again (authoritative). Environment-neutral: Blob exists in browsers and Node >= 18.
 *
 * Shared upload helpers for the browser and server.
 * Clean and check the original filename, read the declared page count,
 * package converted Markdown for storage, and measure its UTF-8 byte size.
 * !Markdown content validation is handled by validate-markdown.mjs.
 * 
 * - file name: trimmed, NFC, without control / bidi-override / line-separator characters and lone surrogates, at
  most MAX_FILE_NAME_LENGTH UTF-16 units, with an extension that matches the file type.
  - stored object: the exact validated bytes as a Blob typed text/markdown (@supabase/storage-js ignores the
  contentType option for Blob/File bodies and sends the Blob's own type in the multipart part).
  - file_size: the server-measured UTF-8 byte length of the stored markdown (never a client-declared number).
  - page count: a decimal integer for PDF / PPTX, absent for DOCX / TXT (markers 1..pageCount are checked by
  validateMarkdown).
 */

import {
  ACCEPTED_DOCUMENT_TYPES,
  MAX_FILE_NAME_LENGTH,
} from '@/app/(protected)/workspaces/constants';
import {
  MARKDOWN_UPLOAD,
  MARKDOWN_VALIDATION_CODES,
  utf8Length,
  validationFailure,
  type UploadFileType,
  type ValidationFailure,
} from './validate-markdown.mjs';

export const UPLOAD_GUARDS = Object.freeze({
  /** File names travel in citations, headers and prompts. */
  MAX_FILE_NAME_LENGTH,
  /** Allowed original-file extensions per file type. */
  EXTENSIONS: Object.freeze(
    Object.fromEntries(
      ACCEPTED_DOCUMENT_TYPES.map(({ type, extensions }) => [type, Object.freeze([...extensions])])
    ) as Record<UploadFileType, readonly string[]>
  ),
  /** Content type of the stored object (the bucket's allowed MIME types, if any, must include text/markdown). */
  MARKDOWN_CONTENT_TYPE: 'text/markdown; charset=utf-8',
  /** A declared page count is 1-4 decimal digits, starting with 1–9 (no leading zeros' | MARKDOWN_UPLOAD.MAX_PAGE_COUNT bounds the value). */
  PAGE_COUNT_PATTERN: /^[1-9]\d{0,3}$/,
  /** FormData field names of the upload request (one .md per request): the page sends them, the server reads them. */
  FORM_FIELDS: Object.freeze({
    markdown: 'markdown',
    fileName: 'fileName',
    fileType: 'fileType',
    pageCount: 'pageCount',
  }),
});

/** INVALID_FILE_TYPE / INVALID_PAGE_COUNT are validateMarkdown's contract codes (they carry the reload hint: the
 *  page sends them, so a mismatch means an outdated tab); INVALID_FILE_NAME is the user's to fix. */
export const UPLOAD_GUARD_CODES = Object.freeze({
  INVALID_FILE_NAME: 'INVALID_FILE_NAME',
  INVALID_FILE_TYPE: MARKDOWN_VALIDATION_CODES.INVALID_FILE_TYPE,
  INVALID_PAGE_COUNT: MARKDOWN_VALIDATION_CODES.INVALID_PAGE_COUNT,
});

/** Same shape as validateMarkdown failures; an invalid file name has no reload hint (the user can fix it). */
export type UploadGuardFailure =
  | ValidationFailure
  | { ok: false; code: typeof UPLOAD_GUARD_CODES.INVALID_FILE_NAME; message: string };

/**
 * Code point ranges dropped from file names: C0 + DEL + C1 controls (newlines and NUL included), the Arabic letter mark, LRM / RLM, the bidi embeddings / overrides and isolates, and the line / paragraph separators
 * - controls, line breaks, and invisible text-direction characters that can mislead how names display.
 * */
const UNSAFE_NAME_RANGES = Object.freeze([
  [0x00, 0x1f],
  [0x7f, 0x9f],
  [0x61c, 0x61c],
  [0x200e, 0x200f],
  [0x202a, 0x202e],
  [0x2066, 0x2069],
  [0x2028, 0x2029],
]);
/*
 * Convert a character number into a Unicode escape for building a regex.
 * Input: 10 → Output: "\\u000a".
 */
const toRegExpEscape = (code: number) => `\\u${code.toString(16).padStart(4, '0')}`;
// Match every unsafe filename character from UNSAFE_NAME_RANGES.
const UNSAFE_NAME_CHARS = new RegExp(
  `[${UNSAFE_NAME_RANGES.map(([from, to]) => `${toRegExpEscape(from)}-${toRegExpEscape(to)}`).join('')}]`,
  'g'
);
// Match broken character halves, but leave complete pairs such as emoji intact.
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
// Use "�" to replace broken character halves in filenames.
const REPLACEMENT_CHARACTER = String.fromCharCode(0xfffd);

/** Check whether a value is a supported upload type | true for a file type the upload accepts (narrows a form value). */
function isUploadFileType(fileType: unknown, guards = UPLOAD_GUARDS): fileType is UploadFileType {
  return typeof fileType === 'string' && Object.hasOwn(guards.EXTENSIONS, fileType);
}

/**
 * Cleans and checks an original file name for a file type
 * Reject unsupported types, empty/long names, or an extension that doesn't match the declared type.
 * @param rawName as sent by the page (File.name)
 * @param fileType 'pdf' | 'docx' | 'pptx' | 'txt'
 */
export function checkUploadFileName(
  rawName: unknown,
  fileType: unknown,
  guards = UPLOAD_GUARDS
): { ok: true; fileName: string } | UploadGuardFailure {
  if (!isUploadFileType(fileType, guards)) {
    return validationFailure(
      UPLOAD_GUARD_CODES.INVALID_FILE_TYPE,
      `Unsupported file type: ${String(fileType).slice(0, 20)}.`
    );
  }
  const extensions = guards.EXTENSIONS[fileType];
  const fileName = sanitizeFileName(rawName);
  if (fileName === '')
    return guardFailure(UPLOAD_GUARD_CODES.INVALID_FILE_NAME, 'The file needs a name.');
  if (fileName.length > guards.MAX_FILE_NAME_LENGTH) {
    return guardFailure(
      UPLOAD_GUARD_CODES.INVALID_FILE_NAME,
      `The file name is longer than ${guards.MAX_FILE_NAME_LENGTH} characters. Rename the file and upload it again.`
    );
  }
  const extension = extensionOf(fileName);
  if (!extensions.includes(extension)) {
    return guardFailure(
      UPLOAD_GUARD_CODES.INVALID_FILE_NAME,
      `A ${fileType.toUpperCase()} file name must end in ${extensions.join(' or ')}.`
    );
  }
  return { ok: true, fileName };
}

/** Trim + NFC; drops unsafe characters (see UNSAFE_NAME_CHARS), lone surrogates become U+FFFD. '' for non-strings. */
export function sanitizeFileName(rawName: unknown): string {
  if (typeof rawName !== 'string') return '';
  return rawName
    .replace(LONE_SURROGATE, REPLACEMENT_CHARACTER)
    .replace(UNSAFE_NAME_CHARS, '')
    .normalize('NFC')
    .trim();
}

/**
 * Lower-cased extension with its dot ('' when the name has none or ends with a dot).
 * Return "" if the dot has no filename before it or extension after it.
 * Input: "Notes.PDF" → Output: ".pdf".
 */
export function extensionOf(fileName: string): string {
  const dot = fileName.lastIndexOf('.');
  return dot > 0 && dot < fileName.length - 1 ? fileName.slice(dot).toLowerCase() : '';
}

/**
 * Declared page count of a form field: an integer for PDF / PPTX, null for the other types.
 * @param raw form value (string), null / '' when absent
 */
export function parseDeclaredPageCount(
  raw: unknown,
  fileType: string,
  guards = UPLOAD_GUARDS
): { ok: true; pageCount: number | null } | ValidationFailure {
  const paged = MARKDOWN_UPLOAD.PAGED_FILE_TYPES.includes(fileType);
  const absent = raw === null || raw === undefined || raw === '';
  if (!paged) {
    return absent
      ? { ok: true, pageCount: null }
      : validationFailure(
          UPLOAD_GUARD_CODES.INVALID_PAGE_COUNT,
          `A ${fileType} document has no page count.`
        );
  }
  if (typeof raw !== 'string' || !guards.PAGE_COUNT_PATTERN.test(raw)) {
    return validationFailure(UPLOAD_GUARD_CODES.INVALID_PAGE_COUNT, 'Invalid page count.');
  }
  return { ok: true, pageCount: Number(raw) };
}

/** The stored object: the exact validated bytes (or the text, encoded as UTF-8), typed text/markdown | Wrap Markdown text or bytes in an uploadable Blob  */
export function markdownBlob(
  content: string | Uint8Array<ArrayBuffer>,
  guards = UPLOAD_GUARDS
): Blob {
  return new Blob([content], { type: guards.MARKDOWN_CONTENT_TYPE });
}

/** Measure the Markdown content's UTF-8 byte size for documents.file_size. */
export function storedFileSize(content: string | Uint8Array): number {
  return typeof content === 'string' ? utf8Length(content) : content.byteLength;
}

/** Create a filename-error result without a reload hint (validationFailure()). */
const guardFailure = (
  code: typeof UPLOAD_GUARD_CODES.INVALID_FILE_NAME,
  message: string
): UploadGuardFailure => ({ ok: false, code, message });
