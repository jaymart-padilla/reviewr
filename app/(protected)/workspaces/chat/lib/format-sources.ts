/**
 * Formats retrieved document sources for AI context, saved chat references, and citation chips.
 * One citation vocabulary, shared by the chat route (server) and the chat UI (client):
 *
 * - formatContextHeader: labels each passage with its filename and page, slide, or section.
 * - toSourceRef / buildSourcesPayload / encodeSourcesHeader: prepare deduplicated references for
 *   storage and X-Sources, trimming references to fit the header limit.
 * - parseSourcesHeader / toSourceList: read source references, tolerating missing or malformed data.
 * - pageRangeOf / formatPageRanges: validate locations and combine overlapping or adjacent page ranges.
 * - buildSourceChips / formatSources: group references by document and produce citation labels.
 *
 * PDF/PPTX cite pages or slides (e.g., 'Page 4', 'Slides 6–8'); DOCX/TXT cite sections
 * (e.g., 'Section "Cells > Structure"' or 'Section "Part 3 of 9"' when no heading exists).
 * Missing locations are omitted. This file formats source information; it does not verify that
 * a passage supports the AI's answer.
 *
 * Source chips come from retrieved matches, independently of citations the LLM writes inside its answer
 * to support facts, definitions, or quotes. This file prepares passage headers to guide those citations;
 * it does not generate or extract the AI answer's (in chat response) inline citations.
 */
import type { DocumentType } from '@/app/(protected)/workspaces/constants';
import type { DocumentChunkMatch, SourceRef } from '@/app/(protected)/workspaces/types';

type PageWords = { one: string; many: string };
type PageRange = { start: number; end: number };
/** A cited chunk as read back from chat_messages.sources / X-Sources (untrusted JSON). */
type SourceLike = {
  file_name: string;
  document_id: string;
  page_number?: number | null;
  page_end?: number | null;
  section?: string | null;
  file_type?: string | null;
};
/** key = the document id; page = first cited page/slide (null for section citations). */
export type SourceChip = { key: string; label: string; title: string; page: number | null };

const SOURCE_LABELS = {
  /** Paged types: label words, singular / plural. */
  PAGED: {
    pdf: { one: 'Page', many: 'Pages' },
    pptx: { one: 'Slide', many: 'Slides' },
  } satisfies Partial<Record<DocumentType, PageWords>>,
  /** Label words when the type is missing from a stored ref. */
  PAGED_FALLBACK: { one: 'Page', many: 'Pages' },
  SECTION_WORD: 'Section',
  CONTEXT_HEADER: { open: '[Source: ', close: ']', partSeparator: ', ' },
  FILE_SEPARATOR: ' — ',
  SECTION_SEPARATOR: '; ',
  PAGE_LIST_SEPARATOR: ', ',
  PAGE_RANGE_SEPARATOR: '–',
  ELLIPSIS: '…',
  /** Visible chip text is cut to this many chars; the full text goes in the tooltip. */
  CHIP_MAX_CHARS: 120,
  /** When a chip is too long, the file name keeps at most this many chars (and its extension). */
  CHIP_FILE_NAME_MAX_CHARS: 60,
  /** Section chars kept per persisted/streamed ref (the chunker caps sections at 120 chars too). */
  REF_SECTION_MAX_CHARS: 120,
  /** X-Sources is ASCII-only JSON; refs past this size are dropped from the end (least similar). */
  HEADER_MAX_BYTES: 8192,
  /** Replaces lone surrogates: Postgres rejects them in jsonb (a cut emoji fails the insert). */
  REPLACEMENT_CHAR: '\u{FFFD}',
} as const;

const NON_PRINTABLE_ASCII = /[^\x20-\x7e]/g; // escaped in X-Sources (per UTF-16 code unit)
const CONTROL_CHARS = /[\p{Cc}\p{Zl}\p{Zp}]+/gu; // C0/C1 controls, line and paragraph separators
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const HIGH_SURROGATE = /[\uD800-\uDBFF]/;
const EXTENSION = /\.([A-Za-z0-9]{1,5})$/;

/** One-line, well-formed text ('' for non-strings): keeps headers and JSON intact. */
function cleanText(value: unknown): string {
  return typeof value === 'string'
    ? value
        .replace(LONE_SURROGATE, SOURCE_LABELS.REPLACEMENT_CHAR)
        .replace(CONTROL_CHARS, ' ')
        .trim()
    : '';
}

function toPage(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : null;
}

function pageWordsFor(fileType: string | null): PageWords {
  const paged: Record<string, PageWords> = SOURCE_LABELS.PAGED;
  if (fileType && Object.hasOwn(paged, fileType)) return paged[fileType];
  return SOURCE_LABELS.PAGED_FALLBACK;
}

/** { start, end } pages of a ref (end > start only for a chunk merged from pages), or null. */
export function pageRangeOf(source: {
  page_number?: number | null;
  page_end?: number | null;
}): PageRange | null {
  const start = toPage(source.page_number);
  if (start === null) return null;
  const end = toPage(source.page_end);
  return { start, end: end !== null && end > start ? end : start };
}

/** 'Page 7' | 'Pages 2, 9' | 'Pages 12–13' | 'Slides 6–8, 12': overlapping/adjacent runs merge. */
export function formatPageRanges(fileType: string | null, ranges: PageRange[]): string {
  const runs = mergeRanges(ranges);
  if (!runs.length) return '';
  const words = pageWordsFor(fileType);
  const single = runs.length === 1 && runs[0].start === runs[0].end;
  const list = runs.map(({ start, end }) =>
    start === end ? `${start}` : `${start}${SOURCE_LABELS.PAGE_RANGE_SEPARATOR}${end}`
  );
  return `${single ? words.one : words.many} ${list.join(SOURCE_LABELS.PAGE_LIST_SEPARATOR)}`;
}

function mergeRanges(ranges: PageRange[]): PageRange[] {
  const runs: PageRange[] = [];
  for (const range of [...ranges].sort((a, b) => a.start - b.start || a.end - b.end)) {
    const last = runs.at(-1);
    if (last && range.start <= last.end + 1) last.end = Math.max(last.end, range.end);
    else runs.push({ ...range });
  }
  return runs;
}

/**
 * Header line in front of each retrieved chunk in the LLM context; the system prompt asks the model
 * to cite the location exactly as written here: '[Source: a.pdf, Page 9]',
 * '[Source: d.pptx, Slides 6–8]', '[Source: n.docx, Section "A > B"]' (JSON-escaped), or
 * '[Source: n.docx]' when a chunk has no location.
 */
export function formatContextHeader(match: DocumentChunkMatch): string {
  const { open, close, partSeparator } = SOURCE_LABELS.CONTEXT_HEADER;
  const range = pageRangeOf(match);
  const section = cleanText(match.section);
  let location = '';
  if (range) {
    location = formatPageRanges(match.file_type, [range]);
  } else if (section) {
    location = `${SOURCE_LABELS.SECTION_WORD} ${JSON.stringify(section)}`;
  }
  const fileName = cleanText(match.file_name);
  return `${open}${fileName}${location ? `${partSeparator}${location}` : ''}${close}`;
}

/**
 * Compact ref for chat_messages.sources and X-Sources. page_number is always present (null when
 * none); page_end and section only when set. A paged ref carries no section.
 */
export function toSourceRef(match: DocumentChunkMatch): SourceRef {
  const range = pageRangeOf(match);
  const ref: SourceRef = {
    file_name: cleanText(match.file_name),
    page_number: range ? range.start : null,
    file_type: match.file_type,
    document_id: match.document_id,
  };
  if (range && range.end > range.start) ref.page_end = range.end;
  const section = cleanText(match.section);
  if (section && !range) ref.section = truncateEnd(section, SOURCE_LABELS.REF_SECTION_MAX_CHARS);
  return ref;
}

// Header values must be Latin-1 (ByteString): file names with '–', curly quotes or CJK would throw.
// Escaping everything outside printable ASCII as \uXXXX keeps the header plain JSON, so any
// client's JSON.parse still reads it
export function encodeSourcesHeader(refs: SourceRef[]): string {
  return JSON.stringify(refs).replace(
    NON_PRINTABLE_ASCII,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`
  );
}

/**
 * Refs for the RPC matches (similarity order), de-duplicated, trimmed from the end until the header
 * fits. The route persists `sources` and sends `header`, so live and reloaded chips are the same.
 */
export function buildSourcesPayload(
  matches: DocumentChunkMatch[],
  maxBytes: number = SOURCE_LABELS.HEADER_MAX_BYTES
): { sources: SourceRef[]; header: string } {
  const seen = new Set<string>();
  const sources: SourceRef[] = [];
  for (const match of matches) {
    const ref = toSourceRef(match);
    const key = JSON.stringify([
      ref.document_id,
      ref.page_number,
      ref.page_end ?? null,
      ref.section ?? null,
    ]);
    if (seen.has(key)) continue;
    seen.add(key);
    sources.push(ref);
  }
  let header = encodeSourcesHeader(sources);
  while (header.length > maxBytes && sources.length) {
    sources.pop();
    header = encodeSourcesHeader(sources);
  }
  return { sources, header };
}

/**
 * Client side of X-Sources; [] when unreadable (citations must never fail a reply that was already
 * generated).
 */
export function parseSourcesHeader(value: string | null): SourceRef[] {
  if (!value) return [];
  try {
    return toSourceList(JSON.parse(value)) as SourceRef[];
  } catch {
    return [];
  }
}

/** Persisted or streamed sources (any JSON) -> the objects that have a file name and a document id. */
export function toSourceList(value: unknown): SourceLike[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (item): item is SourceLike =>
      item !== null &&
      typeof item === 'object' &&
      typeof item.file_name === 'string' &&
      typeof item.document_id === 'string'
  );
}

/**
 * Citation chips, one per document (grouped by document_id), in retrieval order: { key, label (at most CHIP_MAX_CHARS), title (full text, for the tooltip) }.
 */
export function buildSourceChips(sources: unknown): SourceChip[] {
  return groupByDocument(sources).map(({ key, fileName, fileType, ranges, sections }) => {
    const locations = [
      ranges.length ? formatPageRanges(fileType, ranges) : '',
      sections.join(SOURCE_LABELS.SECTION_SEPARATOR),
    ]
      .filter(Boolean)
      .join(SOURCE_LABELS.SECTION_SEPARATOR);
    const title = locations ? `${fileName}${SOURCE_LABELS.FILE_SEPARATOR}${locations}` : fileName;
    let page: number | null = null;
    for (const range of ranges) {
      if (page === null || range.start < page) page = range.start;
    }
    return { key, label: chipLabel(fileName, locations, title), title, page };
  });
}

/** Chip texts in full: 'file — Pages 2, 9' / 'deck — Slides 6–8' / 'notes — A > B; Part 3 of 9'. */
export function formatSources(sources: unknown): string[] {
  return buildSourceChips(sources).map((chip) => chip.title);
}

type SourceGroup = {
  key: string;
  fileName: string;
  fileType: string | null;
  ranges: PageRange[];
  sections: string[];
};

function groupByDocument(sources: unknown): SourceGroup[] {
  const groups = new Map<string, SourceGroup>();
  for (const source of toSourceList(sources)) {
    const key = source.document_id;
    const group = groups.get(key) ?? {
      key,
      fileName: cleanText(source.file_name),
      fileType: typeof source.file_type === 'string' ? source.file_type : null,
      ranges: [],
      sections: [],
    };
    const range = pageRangeOf(source);
    const section = cleanText(source.section);
    if (range) group.ranges.push(range);
    else if (section && !group.sections.includes(section)) group.sections.push(section);
    groups.set(key, group);
  }
  return [...groups.values()];
}

function chipLabel(fileName: string, locations: string, title: string): string {
  if (title.length <= SOURCE_LABELS.CHIP_MAX_CHARS) return title;
  if (!locations) return truncateFileName(fileName, SOURCE_LABELS.CHIP_MAX_CHARS);
  const name = truncateFileName(fileName, SOURCE_LABELS.CHIP_FILE_NAME_MAX_CHARS);
  return truncateEnd(
    `${name}${SOURCE_LABELS.FILE_SEPARATOR}${locations}`,
    SOURCE_LABELS.CHIP_MAX_CHARS
  );
}

function truncateFileName(name: string, maxChars: number): string {
  if (name.length <= maxChars) return name;
  const extension = EXTENSION.exec(name)?.[0] ?? '';
  const stem = name.slice(0, name.length - extension.length);
  return `${truncateEnd(stem, maxChars - extension.length)}${extension}`;
}

/** At most maxChars, ending in an ellipsis when cut; never splits a surrogate pair. */
function truncateEnd(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let cut = Math.max(0, maxChars - SOURCE_LABELS.ELLIPSIS.length);
  if (cut > 0 && HIGH_SURROGATE.test(text[cut - 1])) cut -= 1;
  return `${text.slice(0, cut).trimEnd()}${SOURCE_LABELS.ELLIPSIS}`;
}
