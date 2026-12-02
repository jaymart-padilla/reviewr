/*
  Markdown parser helpers and the ONE page-marker grammar, shared by the conversion Worker (browser), the
  normalizer, the upload validator (server worker thread), the chunker and the viewer. 

  Plain .mjs because Next.js does not bundle this Node worker; it loads these files directly from disk as executable JavaScript | the server's validation worker loads this file unbundled (see validate-in-worker.ts), so it
  and everything it imports use relative imports only (no '@/' alias, no 'server-only').

  Environment-neutral: pure JS, no DOM, no Node built-ins. Parser = micromark via mdast-util-from-markdown + GFM,
  i.e. the same CommonMark/GFM engine react-markdown + remark-gfm use.

  Page markers: a page/slide starts with a line that is exactly `<!-- page:N -->` (N = 1-based page or slide number,
  no leading zero, at most PAGE_MARKER.maxDigits digits), followed by a blank line. Only PDF and PPTX output carries
  markers; DOCX/TXT output has none. Markers are never part of chunk content.
*/
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfm } from 'micromark-extension-gfm';
import { gfmFromMarkdown } from 'mdast-util-gfm';

/**
 * @typedef {import('mdast').Root} MarkdownRoot
 * @typedef {import('mdast').Nodes} MarkdownNode
 * @typedef {import('mdast').Parents} MarkdownParent
 * @typedef {{ start: number, end: number, text: string }} TextEdit source edit: replace [start, end) with text
 * @typedef {{ pageNumber: number | null, content: string }} MarkdownPage
 * @typedef {{ pageNumber: number, line: number }} PageMarkerLine line = 0-based line index
 */

/**
 * @callback MarkdownVisitor
 * @param {MarkdownNode} node
 * @param {MarkdownParent | null} parent null for the root
 * @param {number} index position in parent.children (-1 for the root)
 * @param {MarkdownParent[]} ancestors root first, parent last
 * @returns {'skip' | void} 'skip' = do not descend into node
 */

// ---------------------------------------------------------------- parser helpers

// extension objects are static data: build once (re-creating them per parse cost ~40% on small pages)
const PARSE_OPTIONS = Object.freeze({
  extensions: [gfm()],
  mdastExtensions: [gfmFromMarkdown()],
});

/**
 * Parse markdown (CommonMark + GFM) into an mdast tree with source positions.
 * Convert Markdown text into a tree of headings, paragraphs, links, tables, and other Markdown nodes.
 * Input: Markdown string, such as "# Hello".
 * Output: Parsed MarkdownRoot tree.
 * @param {string} markdown
 * @returns {MarkdownRoot}
 */
export function parseMarkdown(markdown) {
  return fromMarkdown(markdown, PARSE_OPTIONS);
}

/** @type {(node: MarkdownNode) => number} */
// Get where a parsed Markdown node starts in the original text.
export const startOf = (node) => node.position.start.offset;
// Get where a parsed Markdown node ends in the original text.
/** @type {(node: MarkdownNode) => number} */
export const endOf = (node) => node.position.end.offset;

/**
 * Depth-first walk with parent + ancestors; visitor may return 'skip' to not descend.
 * @param {MarkdownRoot} tree
 * @param {MarkdownVisitor} visitor
 */
export function walk(tree, visitor) {
  const stack = [];
  // visit one node, then recursively visit its children unless the visitor returns "skip".
  const visit = (node, parent, index) => {
    const verdict = visitor(node, parent, index, stack);
    if (verdict === 'skip' || !node.children) return;
    stack.push(node);
    node.children.forEach((child, i) => visit(child, node, i));
    stack.pop();
  };
  visit(tree, null, -1);
}

/**
 * Apply non-overlapping edits {start, end, text}; returns the new string.
 * @param {string} source
 * @param {readonly TextEdit[]} edits
 * @returns {string}
 */
export function applyEdits(source, edits) {
  const sorted = [...edits].sort((a, b) => a.start - b.start || a.end - b.end);
  const parts = [];
  let cursor = 0;
  for (const edit of sorted) {
    parts.push(source.slice(cursor, edit.start), edit.text);
    cursor = edit.end;
  }
  parts.push(source.slice(cursor));
  return parts.join('');
}

/**
 * Greedily pick edits that do not overlap, in the given priority order (array order).
 * Skipped edits are not lost: the caller re-parses and re-runs rules until nothing changes.
 * Edits whose text is null / undefined are ignored.
 *
 * Input: `[{ start: 0, end: 10 }, { start: 5, end: 8 }, { start: 12, end: 15 }]`.
 * Output: `[{ start: 0, end: 10 }, { start: 12, end: 15 }]`.
 * @template {{ start: number, end: number, text?: string | null }} T
 * @param {readonly T[]} edits
 * @returns {T[]} chosen edits, sorted by start
 */
export function selectNonOverlapping(edits) {
  const chosen = []; // kept sorted by start
  const firstIndexWithStartGte = (pos) => {
    let lo = 0;
    let hi = chosen.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (chosen[mid].start < pos) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const touches = (a, b) =>
    (a.start < b.end && b.start < a.end) || // ranges intersect
    (a.start === a.end && a.start >= b.start && a.start <= b.end) || // insertion inside/at edge of b
    (b.start === b.end && b.start >= a.start && b.start <= a.end);
  for (const edit of edits) {
    if (edit.text === null || edit.text === undefined) continue;
    const i = firstIndexWithStartGte(edit.start);
    const neighbours = [chosen[i - 1], chosen[i], chosen[i + 1]].filter(Boolean);
    if (neighbours.some((c) => touches(c, edit))) continue;
    chosen.splice(i, 0, edit);
  }
  return chosen;
}

// ---------------------------------------------------------------- page markers

export const PAGE_MARKER = Object.freeze({
  prefix: '<!-- page:',
  suffix: ' -->',
  /** Upper bound for N's digits (bounds the regex and the page count: at most 999,999). */
  maxDigits: 6,
});

/*
 * Escape special regex characters so text is matched literally.
 * Input: Plain text, such as "page.1".
 * Output: Regex-safe text, such as "page\\.1".
 */
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const NUMBER = `([1-9]\\d{0,${PAGE_MARKER.maxDigits - 1}})`;
const BODY = `${escapeRegExp(PAGE_MARKER.prefix)}${NUMBER}${escapeRegExp(PAGE_MARKER.suffix)}`;

/** Exactly one marker, nothing else (group 1 = page number). */
const EXACT = new RegExp(`^${BODY}$`);
/** A marker LINE as the splitter accepts it (trailing spaces/tabs tolerated; the normalizer trims them). */
const LINE = new RegExp(`^${BODY}[ \\t]*$`);
/** Anything that could be read as a marker by a looser reader (used to neutralize look-alikes in text). */
const LOOK_ALIKE = /^[ \t]*<!--\s*page\s*:/i;

/**
 * '<!-- page:N -->' for a 1-based page number.
 * @param {number} pageNumber
 * @returns {string}
 */
export function formatPageMarker(pageNumber) {
  if (
    !Number.isInteger(pageNumber) ||
    pageNumber < 1 ||
    String(pageNumber).length > PAGE_MARKER.maxDigits
  ) {
    throw new RangeError(`Invalid page number: ${pageNumber}`);
  }
  return `${PAGE_MARKER.prefix}${pageNumber}${PAGE_MARKER.suffix}`;
}

/**
 * Page number if `value` is exactly one marker (outer whitespace ignored, e.g. an mdast `html` value), else null | marker must occupy the whole line..
 * @param {unknown} value
 * @returns {number | null}
 */
export function parsePageMarker(value) {
  if (typeof value !== 'string') return null;
  const match = EXACT.exec(value.trim());
  return match ? Number(match[1]) : null;
}

/**
 * Page number if `line` is a marker line, else null.
 * @param {string} line
 * @returns {number | null}
 */
export function parsePageMarkerLine(line) {
  const match = LINE.exec(line);
  return match ? Number(match[1]) : null;
}

/**
 * True for text lines a reader could mistake for a marker; converters escape these ('\<!-- page:...').
 * @param {string} line
 * @returns {boolean}
 */
export function isPageMarkerLookAlike(line) {
  return LOOK_ALIKE.test(line);
}

/**
 * Split markdown into pages on marker lines. Content before the first marker becomes a page with
 * pageNumber null (DOCX/TXT have no markers at all, so they are one null page). Marker lines are
 * removed from page content.
 *
 * Input: `"<!-- page:1 -->\n\nHello\n<!-- page:2 -->\n\nWorld"`.
 * Output: `[{ pageNumber: 1, content: "\nHello" }, { pageNumber: 2, content: "\nWorld" }]`.
 * @param {string} markdown
 * @returns {MarkdownPage[]}
 */
export function splitPages(markdown) {
  const pages = [];
  let current = { pageNumber: null, lines: [] };
  for (const line of markdown.split('\n')) {
    const pageNumber = parsePageMarkerLine(line);
    if (pageNumber !== null) {
      pages.push(current);
      current = { pageNumber, lines: [] };
    } else {
      current.lines.push(line);
    }
  }
  pages.push(current);
  const split = pages.map((page) => ({
    pageNumber: page.pageNumber,
    content: page.lines.join('\n'),
  }));
  // a blank lead-in before the first marker is not a page
  if (split.length > 1 && split[0].content.trim() === '') split.shift();
  return split;
}

/**
 * Inverse of splitPages for normalized page contents (blank line after/between markers, final newline) | Combine separated pages into one Markdown string with page markers.
 *
 * Input: [{ pageNumber: 1, content: 'Hello' }, { pageNumber: 2, content: 'World' }]
 * Output: '<!-- page:1 -->\n\nHello\n\n<!-- page:2 -->\n\nWorld\n'
 * @param {readonly MarkdownPage[]} pages
 * @returns {string}
 */
export function joinPages(pages) {
  const parts = [];
  for (const page of pages) {
    const content = page.content.trim() === '' ? '' : page.content;
    if (page.pageNumber === null) {
      if (content) parts.push(content);
      continue;
    }
    const marker = formatPageMarker(page.pageNumber);
    parts.push(content ? `${marker}\n\n${content}` : marker);
  }
  return parts.length ? `${parts.join('\n\n')}\n` : '';
}

/**
 * Every marker line in document order (validation, diagnostics) | Find every page marker and its zero-based line position
 *
 * Input: '<!-- page:1 -->\n\nHello\n\n<!-- page:2 -->\n\nWorld\n'
 * Output: [{ pageNumber: 1, line: 0 }, { pageNumber: 2, line: 4 }]
 * @param {string} markdown
 * @returns {PageMarkerLine[]}
 */
export function listPageMarkers(markdown) {
  const markers = [];
  markdown.split('\n').forEach((line, index) => {
    const pageNumber = parsePageMarkerLine(line);
    if (pageNumber !== null) markers.push({ pageNumber, line: index });
  });
  return markers;
}
