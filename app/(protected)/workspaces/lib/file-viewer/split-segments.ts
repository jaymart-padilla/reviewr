/**
 * Splits saved Markdown into display segments so the viewer can render large documents gradually.
 *
 * Already-loaded Markdown → collect footnote definitions → separate PDF/PPTX pages or DOCX/TXT blocks
 * → split large content and group small pages → append footnotes needed by each segment
 * → return Markdown pieces with indexes and page ranges for independent rendering.
 *
 * - splitViewerSegments / splitPageUnits / groupPieces: keep page markers and group neighboring
 *   PDF/PPTX pages according to character and line targets; split oversized pages further.
 * - cutBlocks / shouldCutBefore / nextFence: choose heading, block, or line boundaries for long
 *   content while avoiding cuts inside fenced code and between recognized table rows.
 * - hoistFootnoteDefinitions / referencedDefinitions / toSegment: collect note definitions and
 *   append each one to every segment that references it, so independently rendered notes still work.
 * - findSegmentForPage / initialSegmentIndexes: find the segment containing a cited page and select
 *   the first segments to render when opening the document or jumping to that page.
 * - estimateSegmentHeight: estimate vertical placeholder height in pixels for unrendered segments,
 *   keeping the scrollable document approximately sized before their content is displayed (otherwise, the document would initially appear short and abruptly expand as you scroll.)
 *
 * Uses line scanning rather than a full Markdown parse. These are viewer segments, not embedding chunks;
 * actual rendering and deferred mounting happen in MarkdownDocumentView.
 */
// Plain line scanning, no markdown parse (the parse is the cost being deferred). Environment-neutral.
import { parsePageMarkerLine } from '@/app/(protected)/workspaces/lib/markdown/markdown-core.mjs';
import type { DocumentType } from '@/app/(protected)/workspaces/constants';

export interface ViewerSegmentSettings {
  pagedFileTypes: readonly DocumentType[];
  targetChars: number;
  targetLines: number;
  minHeadingCutChars: number;
  headingCutMaxLevel: number;
  hardMaxChars: number;
  initialChars: number;
  estimate: Readonly<{
    charsPerLine: number;
    linePx: number;
    blockPx: number;
    pageMarkerPx: number;
    minPx: number;
  }>;
}

/** One independently rendered piece of the document. */
export interface ViewerSegment {
  index: number;
  /** React key; also part of the segment's footnote id prefix. */
  key: string;
  /** First / last page (slide) whose marker line is in the segment; null without page markers (DOCX/TXT). */
  pageStart: number | null;
  pageEnd: number | null;
  markdown: string;
  chars: number;
}

export const VIEWER_SEGMENTS = Object.freeze<ViewerSegmentSettings>({
  /** documents.file_type values whose markdown carries page markers. */
  pagedFileTypes: Object.freeze(['pdf', 'pptx'] as const),
  /** A segment grows to about this many chars (~5-20 ms of react-markdown work on a desktop, measured). */
  targetChars: 8_000,
  /** ...or this many lines (render cost follows the element count: 60 short slides cost 3x one dense page). */
  targetLines: 150,
  /** DOCX/TXT: a heading starts a new segment once the current one has this many chars. */
  minHeadingCutChars: 2_000,
  /** Deepest heading level that is a preferred cut point. */
  headingCutMaxLevel: 3,
  /** With no block boundary in sight (tight lists, long paragraphs), cut between lines past this many chars. */
  hardMaxChars: 16_000,
  /**
   * Chars mounted at first paint (from the start or from a cited page); the rest mount near the viewport. 8,000 still
   * fills a desktop viewport and cut the warm first paint of 4 MB documents by 25-40% vs 16,000 (Chromium, WebKit).
   */
  initialChars: 8_000,
  /** Placeholder height estimate for unmounted segments (content-visibility keeps the real size once rendered). */
  estimate: Object.freeze({
    charsPerLine: 90,
    linePx: 24,
    blockPx: 16,
    pageMarkerPx: 40,
    minPx: 48,
  }),
});

const FENCE = /^[ \t>]*(`{3,}|~{3,})(.*)$/;
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]|$)/;
const FOOTNOTE_DEFINITION = /^ {0,3}\[\^([^\]\s][^\]]*)\]:/;
const FOOTNOTE_REFERENCE = /\[\^([^\]\s][^\]]*)\]/g;
const TABLE_ROW = /^[ \t>]*\|/;
const INDENTED = /^[ \t]/;
const CODE_INDENT = /^(?: {4}|\t)/;

/** Lines of one page (its marker line included), or of the whole document when it has no pages. */
interface LineUnit {
  pageNumber: number | null;
  lines: string[];
}

interface LinePiece extends LineUnit {
  chars: number;
}

/** Footnote key (normalized label) -> the definition's markdown. */
type FootnoteDefinitions = Map<string, string>;

const isBlank = (line: string) => line.trim() === '';
const footnoteKey = (label: string) => label.toLowerCase().replace(/\s+/g, ' ').trim();

/**
 * Segments of a stored (normalized, validated) markdown document, in document order.
 * @param options.fileType documents.file_type (PDF / PPTX are cut by pages)
 */
export function splitViewerSegments(
  markdown: string,
  { fileType }: { fileType: DocumentType },
  settings: ViewerSegmentSettings = VIEWER_SEGMENTS
): ViewerSegment[] {
  const { lines, definitions } = hoistFootnoteDefinitions(markdown.split(/\r?\n/));
  const paged = settings.pagedFileTypes.includes(fileType);
  const units: LineUnit[] = paged ? splitPageUnits(lines) : [{ pageNumber: null, lines }];
  const pieces = units.flatMap((unit): LinePiece[] => {
    const chars = charsOf(unit.lines);
    if (paged && chars <= settings.hardMaxChars) return [{ ...unit, chars }];
    return cutBlocks(unit.lines, settings).map((part) => ({
      pageNumber: unit.pageNumber,
      lines: part,
      chars: charsOf(part),
    }));
  });
  const groups = paged ? groupPieces(pieces, settings) : pieces.map((piece) => [piece]);
  return groups.map((group, index) => toSegment(group, index, definitions));
}

/** Index of the segment that holds `pageNumber` (jump to a cited page), or -1. */
export function findSegmentForPage(segments: readonly ViewerSegment[], pageNumber: number): number {
  return segments.findIndex(
    (segment) =>
      segment.pageStart !== null &&
      segment.pageEnd !== null &&
      pageNumber >= segment.pageStart &&
      pageNumber <= segment.pageEnd
  );
}

/** Indexes mounted at first paint: from `startIndex` on, until initialChars (at least one segment). */
export function initialSegmentIndexes(
  segments: readonly ViewerSegment[],
  startIndex = 0,
  { initialChars }: Pick<ViewerSegmentSettings, 'initialChars'> = VIEWER_SEGMENTS
): number[] {
  const indexes: number[] = [];
  let chars = 0;
  for (
    let i = Math.max(0, startIndex);
    i < segments.length && (indexes.length === 0 || chars < initialChars);
    i++
  ) {
    indexes.push(i);
    chars += segments[i].chars;
  }
  return indexes;
}

/** Placeholder height (px) of an unmounted segment. */
export function estimateSegmentHeight(
  segment: Pick<ViewerSegment, 'markdown'>,
  { estimate }: Pick<ViewerSegmentSettings, 'estimate'> = VIEWER_SEGMENTS
): number {
  let lines = 0;
  let blocks = 0;
  let markers = 0;
  for (const line of segment.markdown.split('\n')) {
    if (isBlank(line)) blocks++;
    else if (parsePageMarkerLine(line) !== null) markers++;
    else lines += Math.max(1, Math.ceil(line.length / estimate.charsPerLine));
  }
  return Math.max(
    estimate.minPx,
    lines * estimate.linePx + blocks * estimate.blockPx + markers * estimate.pageMarkerPx
  );
}

function charsOf(lines: readonly string[]): number {
  let chars = 0;
  for (const line of lines) chars += line.length + 1;
  return chars;
}

/** One unit per page (its marker line included); text before the first marker is a unit with pageNumber null. */
function splitPageUnits(lines: readonly string[]): LineUnit[] {
  const units: LineUnit[] = [];
  let current: LineUnit = { pageNumber: null, lines: [] };
  for (const line of lines) {
    const pageNumber = parsePageMarkerLine(line);
    if (pageNumber !== null) {
      if (current.lines.length) units.push(current);
      current = { pageNumber, lines: [] };
    }
    current.lines.push(line);
  }
  if (current.lines.length) units.push(current);
  return units;
}

/** Consecutive pages share a segment while it stays within targetChars and targetLines. */
function groupPieces(
  pieces: readonly LinePiece[],
  { targetChars, targetLines }: ViewerSegmentSettings
): LinePiece[][] {
  const groups: LinePiece[][] = [];
  let current: LinePiece[] = [];
  let chars = 0;
  let lines = 0;
  for (const piece of pieces) {
    if (
      current.length &&
      (chars + piece.chars > targetChars || lines + piece.lines.length > targetLines)
    ) {
      groups.push(current);
      current = [];
      chars = 0;
      lines = 0;
    }
    current.push(piece);
    chars += piece.chars;
    lines += piece.lines.length;
  }
  if (current.length) groups.push(current);
  return groups;
}

function cutBlocks(lines: readonly string[], settings: ViewerSegmentSettings): string[][] {
  const parts: string[][] = [];
  let current: string[] = [];
  let chars = 0;
  let fence: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    if (
      !fence &&
      current.length &&
      shouldCutBefore(lines[i], lines[i - 1], { chars, lines: current.length }, settings)
    ) {
      parts.push(current);
      current = [];
      chars = 0;
    }
    current.push(lines[i]);
    chars += lines[i].length + 1;
    fence = nextFence(fence, lines[i]);
  }
  if (current.length) parts.push(current);
  return parts;
}

function shouldCutBefore(
  line: string,
  previous: string,
  size: { chars: number; lines: number },
  settings: ViewerSegmentSettings
): boolean {
  if (isBlank(line) || INDENTED.test(line)) return false;
  if (isBlank(previous)) {
    if (size.chars >= settings.targetChars || size.lines >= settings.targetLines) return true;
    const heading = HEADING.exec(line);
    return (
      heading !== null &&
      heading[1].length <= settings.headingCutMaxLevel &&
      size.chars >= settings.minHeadingCutChars
    );
  }
  return size.chars >= settings.hardMaxChars && !TABLE_ROW.test(line) && !TABLE_ROW.test(previous);
}

/** Fence state after `line`: null outside fenced code, else the opening fence ('```', '~~~~'...). */
function nextFence(fence: string | null, line: string): string | null {
  const match = FENCE.exec(line);
  if (fence) {
    const closes =
      match !== null &&
      match[1][0] === fence[0] &&
      match[1].length >= fence.length &&
      isBlank(match[2]);
    return closes ? null : fence;
  }
  if (!match) return null;
  const backtickInInfo = match[1][0] === '`' && match[2].includes('`');
  return backtickInInfo ? null : match[1];
}

/** Takes footnote definitions (outside fenced code) out of the lines. */
function hoistFootnoteDefinitions(lines: readonly string[]): {
  lines: string[];
  definitions: FootnoteDefinitions;
} {
  const kept: string[] = [];
  const definitions: FootnoteDefinitions = new Map();
  let fence: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const match = fence ? null : FOOTNOTE_DEFINITION.exec(lines[i]);
    if (!match) {
      fence = nextFence(fence, lines[i]);
      kept.push(lines[i]);
      continue;
    }
    let end = i + 1;
    while (end < lines.length && continuesDefinition(lines, end)) end++;
    const key = footnoteKey(match[1]);
    if (!definitions.has(key)) definitions.set(key, lines.slice(i, end).join('\n').trimEnd());
    i = end - 1;
  }
  return { lines: kept, definitions };
}

/** Indented lines, blank lines before indented ones, and lazy paragraph lines continue a definition. */
function continuesDefinition(lines: readonly string[], index: number): boolean {
  const line = lines[index];
  if (CODE_INDENT.test(line)) return true;
  if (isBlank(line)) {
    let next = index + 1;
    while (next < lines.length && isBlank(lines[next])) next++;
    return next < lines.length && CODE_INDENT.test(lines[next]);
  }
  return (
    !isBlank(lines[index - 1]) &&
    !FOOTNOTE_DEFINITION.test(line) &&
    !HEADING.test(line) &&
    !FENCE.test(line)
  );
}

function toSegment(
  pieces: readonly LinePiece[],
  index: number,
  definitions: FootnoteDefinitions
): ViewerSegment {
  const body = pieces.map((piece) => piece.lines.join('\n')).join('\n');
  const notes = referencedDefinitions(body, definitions);
  const markdown = notes.length ? `${body.trimEnd()}\n\n${notes.join('\n\n')}\n` : body;
  const pages = pieces.map((piece) => piece.pageNumber).filter((page) => page !== null);
  return {
    index,
    key: `segment-${index}`,
    pageStart: pages.length ? pages[0] : null,
    pageEnd: pages.length ? pages[pages.length - 1] : null,
    markdown,
    chars: markdown.length,
  };
}

function referencedDefinitions(body: string, definitions: FootnoteDefinitions): string[] {
  if (!definitions.size) return [];
  const notes: string[] = [];
  const seen = new Set<string>();
  for (const match of body.matchAll(FOOTNOTE_REFERENCE)) {
    const key = footnoteKey(match[1]);
    const note = definitions.get(key);
    if (seen.has(key) || note === undefined) continue;
    seen.add(key);
    notes.push(note);
  }
  return notes;
}
