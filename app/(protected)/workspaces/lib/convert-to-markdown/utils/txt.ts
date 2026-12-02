/**
 * Converts text-file contents into Markdown, preserving existing Markdown when detected.
 *
 * - decodeText: handles UTF-8, UTF-16, and Windows-1252, recovering some damaged UTF-8 with a warning.
 * - txtToMarkdownDetailed / looksLikeMarkdown: rejects binary-looking input, checks token limits,
 *   and selects Markdown or plain-text handling.
 * - sanitizeMarkdownText: preserves Markdown while escaping raw HTML and page-marker look-alikes.
 * - plainTextToMarkdown / splitLongLine: converts lists, underlined titles, separators, and pipe tables;
 *   splits oversized prose and escapes unintended Markdown formatting.
 *
 * Paragraph line breaks remain newlines by default; hard breaks are optional.
 * Environment-neutral: TextDecoder (browsers + Node), no DOM, no Buffer.
 * Generic whitespace/unicode cleanup is NOT done here: Shared normalizeMarkdown runs afterwards.
 */
import {
  applyEdits,
  endOf,
  isPageMarkerLookAlike,
  parseMarkdown,
  selectNonOverlapping,
  startOf,
  walk,
  type MarkdownRoot,
  type TextEdit,
} from '@/app/(protected)/workspaces/lib/markdown/markdown-core.mjs';
import { isHighSurrogate } from '@/app/(protected)/workspaces/lib/markdown/token-estimate.mjs';
import {
  CONVERSION_ERROR_CODES as CODES,
  CONVERSION_PHASES as PHASES,
  ConversionError,
  createBudgetGuard,
  minimumTokensOfKeptLines,
  toConversionError,
  type ConverterResult,
  type ConverterRunOptions,
} from '@/app/(protected)/workspaces/lib/convert-to-markdown/contract';

type TxtMode = 'auto' | 'plain' | 'markdown';
type TxtLineBreaks = 'soft' | 'hard';

export const TXT_DEFAULTS = Object.freeze({
  mode: 'auto' as TxtMode,
  lineBreaks: 'soft' as TxtLineBreaks,
  utf16SniffBytes: 4096, // BOM-less UTF-16 detection window
  utf16NulShare: 0.3, // share of NUL bytes at odd (LE) / even (BE) offsets that means UTF-16
  maxControlShare: 0.01, // C0 controls (except TAB LF VT FF CR) per char above which input is binary
  markdownMinScore: 3, // auto mode: weighted evidence needed to keep the text as markdown...
  markdownMinSignals: 2, // ...from at least this many distinct kinds of syntax
  maxTitleLength: 120,
  bulletGlyphs:
    '\u{2022}\u{25E6}\u{25AA}\u{25AB}\u{2023}\u{2219}\u{25CF}\u{25CB}\u{25A0}\u{25A1}\u{25BA}\u{25B8}\u{27A2}\u{27A4}\u{2713}\u{2714}\u{F0B7}\u{F0A7}',
  tabWidth: 4,
  maxEscapePasses: 8,
  // A paragraph of plain-text lines ends (blank line inserted) before it would pass this many chars, and a longer
  // single line is split at spaces into paragraphs of at most this size: the server validator rejects segments
  // over MARKDOWN_UPLOAD.MAX_SEGMENT_CHARS (32 KB), and a log or dump without blank lines is one paragraph.
  maxParagraphChars: 4096,
  // ...or before it would hold more inline delimiters (runs of * _ ~ ` and single [ ] <) than this: the validator
  // allows 500 per segment and prices chars x delimiters per document (bracket-heavy logs, code listings)
  maxParagraphDelimiters: 100,
  // a long line is cut at the last space before a letter in the last (1 - share) of the window, else hard
  minLineCutShare: 0.5,
});

type TxtTunables = typeof TXT_DEFAULTS;

/** Tunables (TXT_DEFAULTS) + the runtime inputs every converter receives. */
export type TxtOptions = Partial<TxtTunables> & ConverterRunOptions;

interface DecodedText {
  text: string;
  encoding: string;
  lossy: boolean;
}

/**
 * Runtime inputs: maxDocumentTokens = tokens one upload may index (TOO_LARGE, checked first) and tokenBudget =
 * workspace tokens left (OVER_BUDGET), both right after decoding; onProgress.
 * @throws {ConversionError} EMPTY | WRONG_FORMAT | TOO_LARGE | TOO_COMPLEX | OVER_BUDGET | CONVERSION_FAILED
 */
export async function txtToMarkdown(
  data: Uint8Array | ArrayBuffer,
  options: TxtOptions = {}
): Promise<ConverterResult> {
  const { markdown, pageCount, warnings } = txtToMarkdownDetailed(data, options);
  return { markdown, pageCount, warnings };
}

/** Synchronous variant that also reports the detected encoding and mode. */
export function txtToMarkdownDetailed(data: Uint8Array | ArrayBuffer, options: TxtOptions = {}) {
  const config = { ...TXT_DEFAULTS, ...options };
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (bytes.length === 0) throw new ConversionError(CODES.EMPTY, 'The file is empty.');
  config.onProgress?.({ phase: PHASES.READING });
  const decoded = decodeText(bytes, config);
  if (controlShare(decoded.text) > config.maxControlShare) {
    throw new ConversionError(
      CODES.WRONG_FORMAT,
      'The file does not look like plain text (too many control characters).'
    );
  }
  // the decoded text is the markdown's text: a lower bound over it fails a too-large file before any parsing
  createBudgetGuard(config, { measure: minimumTokensOfKeptLines }).add(decoded.text);
  config.onProgress?.({ phase: PHASES.LAYOUT });
  try {
    let mode = config.mode;
    if (mode === 'auto') mode = looksLikeMarkdown(decoded.text, config) ? 'markdown' : 'plain';
    const markdown =
      mode === 'markdown'
        ? sanitizeMarkdownText(decoded.text, config)
        : plainTextToMarkdown(decoded.text, config);
    const warnings = decoded.lossy
      ? [`Some bytes were not valid ${decoded.encoding} and were dropped.`]
      : [];
    return {
      markdown,
      pageCount: null,
      warnings,
      encoding: decoded.encoding,
      lossy: decoded.lossy,
      mode,
    };
  } catch (error) {
    throw toConversionError(
      error,
      CODES.CONVERSION_FAILED,
      'The text file could not be converted to Markdown'
    );
  }
}

type Decode = (encoding: string, view: Uint8Array, fatal?: boolean) => string;

export function decodeText(bytes: Uint8Array, config: TxtTunables = TXT_DEFAULTS): DecodedText {
  const decode: Decode = (encoding, view, fatal = false) =>
    new TextDecoder(encoding, { fatal, ignoreBOM: true }).decode(view);
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return decodeUtf8(bytes.subarray(3), decode);
  }
  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    return { text: decode('utf-16le', bytes.subarray(2)), encoding: 'utf-16le', lossy: false };
  }
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    return { text: decode('utf-16be', bytes.subarray(2)), encoding: 'utf-16be', lossy: false };
  }
  const utf16 = sniffUtf16(bytes, config);
  if (utf16) return { text: decode(utf16, bytes), encoding: utf16, lossy: false };
  return decodeUtf8(bytes, decode);
}

function decodeUtf8(bytes: Uint8Array, decode: Decode): DecodedText {
  try {
    return { text: decode('utf-8', bytes, true), encoding: 'utf-8', lossy: false };
  } catch {}
  const tail = incompleteUtf8Tail(bytes); // file cut inside the last character
  if (tail > 0) {
    try {
      return {
        text: decode('utf-8', bytes.subarray(0, bytes.length - tail), true),
        encoding: 'utf-8',
        lossy: true,
      };
    } catch {
      // more damage than the tail
    }
  }
  const lossyText = decode('utf-8', bytes);
  const replacements = (lossyText.match(/\u{FFFD}/gu) ?? []).length;
  const validNonAscii = (lossyText.match(/[^\u{0000}-\u{007F}\u{FFFD}]/gu) ?? []).length;
  // real UTF-8 with a few stray bytes: keep UTF-8, drop the replacement characters
  if (validNonAscii >= 2 * replacements) {
    return { text: lossyText.replace(/\u{FFFD}/gu, ''), encoding: 'utf-8', lossy: true };
  }
  return { text: decode('windows-1252', bytes), encoding: 'windows-1252', lossy: false };
}

/** Bytes of an incomplete multi-byte sequence at the very end (0 if none). */
function incompleteUtf8Tail(bytes: Uint8Array): number {
  for (let back = 1; back <= Math.min(3, bytes.length); back++) {
    const byte = bytes[bytes.length - back];
    if ((byte & 0xc0) === 0x80) continue; // continuation byte, keep looking for the lead byte
    let needed = 1;
    if (byte >= 0xf0) needed = 4;
    else if (byte >= 0xe0) needed = 3;
    else if (byte >= 0xc0) needed = 2;
    return needed > back ? back : 0;
  }
  return 0;
}

function sniffUtf16(bytes: Uint8Array, config: TxtTunables): 'utf-16le' | 'utf-16be' | null {
  const n = Math.min(bytes.length, config.utf16SniffBytes) & ~1;
  if (n < 4) return null;
  let evenNul = 0;
  let oddNul = 0;
  for (let i = 0; i < n; i += 2) {
    if (bytes[i] === 0) evenNul++;
    if (bytes[i + 1] === 0) oddNul++;
  }
  const pairs = n / 2;
  if (oddNul / pairs >= config.utf16NulShare && evenNul / pairs < 0.05) return 'utf-16le';
  if (evenNul / pairs >= config.utf16NulShare && oddNul / pairs < 0.05) return 'utf-16be';
  return null;
}

function controlShare(text: string): number {
  if (!text) return 0;
  const controls = (text.match(/[\u{0000}-\u{0008}\u{000E}-\u{001F}]/gu) ?? []).length;
  return controls / text.length;
}

interface MarkdownSignal {
  kind: string;
  /** counted per matching line... */
  line?: RegExp;
  /** ...or per match in the whole text */
  inline?: RegExp;
  weight: number;
  cap: number;
}

const MARKDOWN_SIGNALS: readonly MarkdownSignal[] = [
  { kind: 'atxHeading', line: /^ {0,3}#{1,6}[ \t]+\S/, weight: 2, cap: 4 },
  { kind: 'fence', line: /^ {0,3}(?:`{3,}|~{3,})/, weight: 1, cap: 4 },
  {
    kind: 'tableDelimiter',
    line: /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)+\|?[ \t]*$/,
    weight: 3,
    cap: 3,
  },
  { kind: 'inlineLink', inline: /\[[^\]\n]+\]\([^)\s]+\)/g, weight: 2, cap: 4 },
  { kind: 'strong', inline: /(\*\*|__)(?=\S)[^*_\n]+?(?<=\S)\1/g, weight: 1, cap: 3 },
  { kind: 'listItem', line: /^ {0,3}(?:[-*+]|\d{1,9}[.)])[ \t]+\S/, weight: 0.5, cap: 2 },
];

/** Weighted evidence that the text was written as markdown. */
export function markdownEvidence(text: string): Record<string, number> {
  const lines = text.split(/\r\n|\r|\n/);
  const result: Record<string, number> = {};
  for (const signal of MARKDOWN_SIGNALS) {
    const { line } = signal;
    const count = line
      ? lines.filter((l) => line.test(l)).length
      : (text.match(signal.inline as RegExp) ?? []).length;
    if (count) result[signal.kind] = Math.min(count * signal.weight, signal.cap);
  }
  return result;
}

export function looksLikeMarkdown(text: string, config: TxtTunables = TXT_DEFAULTS): boolean {
  const evidence = markdownEvidence(text);
  const kinds = Object.keys(evidence).filter((k) => k !== 'listItem'); // lists are common in plain text too
  let score = 0;
  for (const value of Object.values(evidence)) score += value;
  return score >= config.markdownMinScore && kinds.length >= config.markdownMinSignals;
}

/** Text that already is markdown: only neutralize page-marker look-alikes and raw HTML. */
export function sanitizeMarkdownText(text: string, config: TxtTunables = TXT_DEFAULTS): string {
  const lines = text
    .split(/\r\n|\r|\n/)
    .map((line) => (isPageMarkerLookAlike(line) ? line.replace('<', '\\<') : line));
  return escapeLoop(lines.join('\n'), config, htmlEdits);
}

const SEPARATOR_LINE = /^(?:([-=_*~#+.])\1{2,}|(?:[-*_][ \t]+){2,}[-*_])$/;
const ORDERED_ITEM = /^(\d{1,9})([.)])[ \t]+(?=\S)/;
const BULLET_ITEM = /^([-*+])[ \t]+(?=\S)/;
const TABLE_DELIMITER_ROW = /^\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)+\|?$/;

/** One line of the paragraph being built (text lines may be re-split; tables and items are kept whole). */
interface ParagraphLine {
  kind: 'text' | 'table' | 'item';
  text: string;
}

/** An open list level: indentation of its marker, where its content starts, its number (ordered) or null. */
interface ListLevel {
  indent: number;
  contentOffset: number;
  number: number | null;
}

export function plainTextToMarkdown(text: string, config: TxtTunables = TXT_DEFAULTS): string {
  const glyphBullet = new RegExp(`^[${config.bulletGlyphs}][ \\t]*(?=\\S)`, 'u');
  // trailing whitespace never carries meaning in a .txt (in markdown 2+ spaces would be a hard break)
  const lines = text.split(/\r\n|\r|\n/).map((line) => line.replace(/[ \t\f\v]+$/, ''));
  const blocks: string[] = [];
  let paragraph: ParagraphLine[] = [];
  let paragraphChars = 0; // text lines only (lists and tables flush before and after themselves)
  let paragraphDelimiters = 0;
  let list: ListLevel[] = [];
  let inTable = false;
  const flush = () => {
    if (paragraph.length) blocks.push(joinLines(paragraph, config.lineBreaks === 'hard'));
    paragraph = [];
    paragraphChars = 0;
    paragraphDelimiters = 0;
  };
  // a text line that would grow the paragraph past maxParagraphChars / maxParagraphDelimiters starts a new one
  // (made safe as a block start)
  const pushText = (text: string, forceNewParagraph = false) => {
    let line = text;
    const delimiters = (line.match(INLINE_DELIMITER_RUN) ?? []).length;
    const tooBig =
      paragraphChars + line.length + 1 > config.maxParagraphChars ||
      paragraphDelimiters + delimiters > config.maxParagraphDelimiters;
    if (paragraph.length && (forceNewParagraph || tooBig)) {
      flush();
      line = escapeOrderedMarker(line);
    }
    paragraph.push({ kind: 'text', text: line });
    paragraphChars += line.length + 1;
    paragraphDelimiters += delimiters;
  };
  const endList = () => {
    if (list.length) flush();
    list = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const { indent, body } = splitIndent(lines[i], config.tabWidth);
    if (body === '') {
      flush();
      list = [];
      inTable = false;
      continue;
    }
    // a pipe table drawn in the text stays a table, but must not swallow the lines after it
    if (inTable && body.includes('|')) {
      paragraph.push({ kind: 'table', text: escapeLineText(body) });
      continue;
    }
    if (inTable) {
      flush();
      inTable = false;
    }
    if (body.includes('|') && TABLE_DELIMITER_ROW.test((lines[i + 1] ?? '').trim())) {
      flush();
      list = [];
      inTable = true;
      paragraph.push({ kind: 'table', text: escapeLineText(body) });
      continue;
    }
    const next = lines[i + 1] === undefined ? '' : lines[i + 1].trim();
    const afterNext = lines[i + 2] === undefined ? '' : lines[i + 2].trim();
    if (
      paragraph.length === 0 &&
      /^(?:={3,}|-{3,})$/.test(next) &&
      afterNext === '' &&
      body.length <= config.maxTitleLength
    ) {
      blocks.push(`${next[0] === '=' ? '#' : '##'} ${escapeLineText(body)}`);
      list = [];
      i++;
      continue;
    }
    if (SEPARATOR_LINE.test(body)) {
      flush();
      list = [];
      blocks.push('---');
      continue;
    }
    const item = listItemOf(body, glyphBullet, indent, list);
    // markdown renumbers ordered items (1, 2, 2019 renders as 1, 2, 3): a number that does not
    // continue its sibling is text, not an item
    const sibling = item ? list.find((entry) => entry.indent === indent) : null;
    const breaksSequence =
      item?.number != null && sibling?.number != null && item.number !== sibling.number + 1;
    // CommonMark: only an ordered list starting at 1 may interrupt a paragraph ("...in\n1998. The")
    if (item?.number != null && item.number !== 1 && paragraph.length && !list.length) {
      pushText(escapeLineStart(escapeLineText(body)));
      continue;
    }
    if (item && !breaksSequence) {
      if (!list.length) flush();
      while (list.length && indent <= list[list.length - 1].indent) list.pop();
      const prefix = list.length ? ' '.repeat(list[list.length - 1].contentOffset) : '';
      list.push({
        indent,
        contentOffset: prefix.length + item.marker.length + 1,
        number: item.number,
      });
      paragraph.push({
        kind: 'item',
        text: `${prefix}${item.marker} ${escapeLineStart(escapeLineText(item.text))}`,
      });
      continue;
    }
    if (list.length) endList();
    // escaped piece by piece, so a cut never separates a backslash escape or a code span from its own escaping
    splitLongLine(body, config).forEach((piece, k) => {
      const line = escapeLineStart(escapeLineText(piece));
      if (k > 0) pushText(escapeOrderedMarker(line), true);
      else pushText(breaksSequence ? escapeOrderedMarker(line) : line);
    });
  }
  flush();
  return escapeLoop(blocks.join('\n\n'), config, inlineConstructEdits);
}

const LETTER_START = /^\p{L}/u;
/** Over-counts the validator's inline delimiters (escaped ones included): emphasis / code runs, brackets, '<'. */
const INLINE_DELIMITER_RUN = /[*_~`]+|[[\]<]/g;
/** A text line that starts a paragraph: an ordered marker ('2019. ', '3.' alone) would start a list there. */
const escapeOrderedMarker = (line: string) => line.replace(/^(\d{1,9})([.)])/, '$1\\$2');

/**
 * Splits a raw text line longer than maxParagraphChars: at the last space or tab before a letter within the last
 * (1 - minLineCutShare) of the window, else hard at the window end (never inside a surrogate pair).
 * @returns pieces without the cut whitespace; [line] when short enough
 */
export function splitLongLine(line: string, config: TxtTunables = TXT_DEFAULTS): string[] {
  const max = config.maxParagraphChars;
  const pieces: string[] = [];
  let rest = line;
  while (rest.length > max) {
    let cut = -1;
    for (let i = max; i >= Math.floor(max * config.minLineCutShare) && cut === -1; i--) {
      if ((rest[i] === ' ' || rest[i] === '\t') && LETTER_START.test(rest.slice(i + 1, i + 3)))
        cut = i;
    }
    if (cut === -1) cut = isHighSurrogate(rest.charCodeAt(max - 1)) ? max - 1 : max;
    pieces.push(rest.slice(0, cut).replace(/[ \t]+$/, ''));
    rest = rest.slice(cut).replace(/^[ \t]+/, '');
  }
  pieces.push(rest);
  return pieces.filter((piece) => piece !== '');
}

/** Hard breaks only between two plain-text lines: at the end of a block a '\' would stay visible. */
function joinLines(lines: ParagraphLine[], hard: boolean): string {
  return lines
    .map((line, k) => {
      if (k === 0) return line.text;
      const separator =
        hard && line.kind === 'text' && lines[k - 1].kind === 'text' ? '\\\n' : '\n';
      return separator + line.text;
    })
    .join('');
}

function splitIndent(line: string, tabWidth: number): { indent: number; body: string } {
  const match = (/^[ \t]*/.exec(line) as RegExpExecArray)[0]; // always matches (possibly empty)
  let width = 0;
  for (const ch of match) width = ch === '\t' ? width + tabWidth - (width % tabWidth) : width + 1;
  return { indent: width, body: line.slice(match.length) };
}

function listItemOf(
  body: string,
  glyphBullet: RegExp,
  indent: number,
  list: ListLevel[]
): { marker: string; number: number | null; text: string } | null {
  let match = ORDERED_ITEM.exec(body);
  if (match) {
    return {
      marker: `${match[1]}${match[2]}`,
      number: Number(match[1]),
      text: body.slice(match[0].length),
    };
  }
  match = BULLET_ITEM.exec(body) ?? glyphBullet.exec(body);
  if (match) return { marker: '-', number: null, text: body.slice(match[0].length) };
  // Word's "o" sub-bullet, only when nested under a bullet line
  match = /^o[ \t]+(?=\S)/.exec(body);
  if (match && list.length && indent > list[list.length - 1].indent) {
    return { marker: '-', number: null, text: body.slice(match[0].length) };
  }
  return null;
}

const ASCII_PUNCT = '!-/:-@[-`{-~';
const BACKSLASH_BEFORE_PUNCT = new RegExp(`\\\\(?=[${ASCII_PUNCT}]|$)`, 'g');
const ENTITY_LIKE = /&(?=#\d{1,7};|#[xX][\da-fA-F]{1,6};|[A-Za-z][A-Za-z\d]{1,31};)/g;

/** Backslashes before punctuation and entity-like '&' would be consumed by markdown: escape them (outside `code`). */
export function escapeLineText(text: string): string {
  return mapOutsideCodeSpans(text, (part) =>
    part.replace(BACKSLASH_BEFORE_PUNCT, '\\\\').replace(ENTITY_LIKE, '\\&')
  );
}

/** Line-start syntax that would create structure the plain text does not have. */
export function escapeLineStart(line: string): string {
  if (/^#{1,6}(?:[ \t]|$)/.test(line)) return `\\${line}`; // ATX heading
  if (/^(?:>|`{3,}|~{3,}|<)/.test(line)) return `\\${line}`; // quote, fence, HTML / comment / page marker
  if (/^\[[^\]]*\]:/.test(line)) return `\\${line}`; // link reference / footnote definition
  if (/^(?:=+|-+)$/.test(line)) return `\\${line}`; // setext underline / empty list item
  if (/^[-*+](?:[ \t]|$)/.test(line)) return `\\${line}`; // (non-item) bullet char, e.g. a lone '*'
  return line;
}

function mapOutsideCodeSpans(text: string, fn: (part: string) => string): string {
  const parts: string[] = [];
  let last = 0;
  for (const match of text.matchAll(/(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g)) {
    parts.push(fn(text.slice(last, match.index)), match[0]);
    last = match.index + match[0].length;
  }
  parts.push(fn(text.slice(last)));
  return parts.join('');
}

type EditCollector = (tree: MarkdownRoot, source: string) => TextEdit[];

/** Re-parse and escape until the rule finds nothing (each pass removes at least one construct). */
function escapeLoop(markdown: string, config: TxtTunables, collect: EditCollector): string {
  let current = markdown;
  for (let pass = 0; pass < config.maxEscapePasses; pass++) {
    const edits = selectNonOverlapping(collect(parseMarkdown(current), current));
    if (!edits.length) break;
    current = applyEdits(current, edits);
  }
  return current;
}

const insertBackslash = (offset: number): TextEdit => ({ start: offset, end: offset, text: '\\' });

/** Raw HTML (block and inline) -> literal text. */
function htmlEdits(tree: MarkdownRoot, source: string): TextEdit[] {
  const edits: TextEdit[] = [];
  walk(tree, (node) => {
    if (node.type === 'html' && source[startOf(node)] === '<')
      edits.push(insertBackslash(startOf(node)));
  });
  return edits;
}

/** Inline constructs that plain text never intends: emphasis, links, images, raw HTML, <autolinks>. */
function inlineConstructEdits(tree: MarkdownRoot, source: string): TextEdit[] {
  const edits = [...htmlEdits(tree, source)];
  walk(tree, (node) => {
    if (
      (node.type === 'emphasis' || node.type === 'strong' || node.type === 'delete') &&
      node.children?.length
    ) {
      for (let i = startOf(node); i < startOf(node.children[0]); i++)
        edits.push(insertBackslash(i));
      const lastChild = node.children[node.children.length - 1];
      for (let i = endOf(lastChild); i < endOf(node); i++) edits.push(insertBackslash(i));
      return 'skip';
    }
    if (node.type === 'link' || node.type === 'linkReference') {
      const start = startOf(node);
      if (source[start] === '[' || source[start] === '<') edits.push(insertBackslash(start));
      return 'skip';
    }
    if (
      (node.type === 'image' || node.type === 'imageReference') &&
      source[startOf(node) + 1] === '['
    ) {
      edits.push(insertBackslash(startOf(node) + 1));
      return 'skip';
    }
    if (node.type === 'definition' || node.type === 'footnoteDefinition') {
      edits.push(insertBackslash(startOf(node)));
      return 'skip';
    }
  });
  // insertions at distinct offsets never conflict; keep them all (selectNonOverlapping drops touching ones)
  return dedupeInsertions(edits);
}

function dedupeInsertions(edits: TextEdit[]): TextEdit[] {
  const seen = new Set<number>();
  const unique: TextEdit[] = [];
  for (const edit of edits) {
    if (seen.has(edit.start)) continue;
    seen.add(edit.start);
    unique.push(edit);
  }
  return unique;
}
