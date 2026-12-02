/*
 * Clean converted Markdown into the consistent, token-efficient format required before validation,
 * chunking, and embedding. Page boundaries and meaningful Markdown structure are preserved.
 *
 * Basic flow:
 * 1. Clean invalid characters and line endings in the full document.
 * 2. Split the document at page markers.
 * 3. Parse and clean each page independently.
 * 4. Apply non-overlapping edits, then parse again until nothing changes.
 * 5. Remove excess whitespace outside code and raw HTML.
 * 6. Join the cleaned pages again.
 *
 * Programming code and raw HTML are preserved. Only whole-document cleanup such as newline
 * normalization and NUL removal may affect their source.
 *
 * Example:
 * Input: "<!-- page:1 -->\r\n\r\nTitle\n=====\n\nHello     world\n"
 * Output: "<!-- page:1 -->\n\n# Title\n\nHello world\n"
 *
 * normalizeMarkdown() returns the cleaned Markdown.
 * normalizeMarkdownDetailed() also returns how many edits each rule made.
 *
 * 
 * normalizeMarkdown(md): the shared, token-lean, STRUCTURE-PRESERVING markdown normalizer. The conversion Worker writes its output in this normal form; the server's upload check requires it (one pass changes nothing).
 * Design
 * - Document rules (line endings, BOM, NUL) run on the raw string.
 * - The document is split on page markers; every page is normalized on its own (a page is a self-contained markdown fragment, exactly what the chunker and the citations rely on).
 * Per page:
 *  -> Parse (micromark + GFM, the engine behind react-markdown + remark-gfm)
 *  -> Every enabled rule proposes source edits  limited to node ranges it may touch
 *  -> Non-overlapping edits are applied
 *  -> Re-parse
 *  -> Repeat until no rule proposes anything
 *  -> Then line rules (trailing whitespace, blank lines) run outside code/html ranges
 *  -> The page loop repeats until the page is stable
 *  Idempotent by construction
 * - Code (fenced, indented, inline) and raw HTML are never edited (only line endings + NUL).

 * Plain .mjs, relative imports only: loaded unbundled by the server's validation worker (refer: markdown-core.mjs).
 * Environment-neutral: pure functions, no DOM / Buffer / fs. Uses String.prototype.normalize (Arabic presentation forms only) and RegExp lookbehind + \p{..} (ES2018; all evergreen browsers).
 */
import {
  parseMarkdown,
  walk,
  startOf,
  endOf,
  applyEdits,
  selectNonOverlapping,
  splitPages,
  joinPages,
} from './markdown-core.mjs';

/**
 * @typedef {keyof typeof NORMALIZE_DEFAULTS.rules} NormalizeRule
 * @typedef {Record<string, number>} NormalizeStats edits made per rule
 * @typedef {Required<Omit<NormalizeOptions, 'rules' | 'onProgress'>> & { rules: Record<NormalizeRule, boolean> }} NormalizeConfig
 */

/**
 * Partial NORMALIZE_DEFAULTS; `rules` is merged rule by rule.
 * @typedef {object} NormalizeOptions
 * @property {Partial<Record<NormalizeRule, boolean>>} [rules]
 * @property {string | null} [imagePlaceholder] e.g. '[image: {alt}]' ({alt} is escaped); null = drop images
 * @property {number} [dotLeaderMinRun]
 * @property {number} [spacedDotLeaderMinDots]
 * @property {string} [dotLeaderReplacement]
 * @property {number} [underscoreMinRun]
 * @property {string} [underscoreReplacement]
 * @property {number} [symbolRunMin]
 * @property {number} [symbolRunKeep]
 * @property {string} [symbolRunChars]
 * @property {RegExp} [trackingParamPattern]
 * @property {number} [maxBlankLines]
 * @property {number} [maxPasses]
 * @property {(donePages: number, totalPages: number) => void} [onProgress] called after every page
 */

export const NORMALIZE_DEFAULTS = Object.freeze({
  rules: Object.freeze({
    // document level (raw string; the only changes ever made inside code)
    lineEndings: true, // CRLF / CR / U+2028 -> LF, U+2029 -> blank line
    stripBom: true, // leading U+FEFF
    removeNul: true, // U+0000 (CommonMark would turn it into U+FFFD anyway)
    // character rules (text nodes only)
    invisibleChars: true, // ZWSP, WJ, inner BOM, soft hyphen, invisible math operators, U+FFFC
    // U+E000-F8FF + planes 15/16: glyphs without a Unicode meaning (fonts without ToUnicode, unmapped symbol
    // fonts; the converters map Symbol/Wingdings first). Unreadable for retrieval and up to 5.85x under-counted
    // by the token estimate. A run between two letters/digits becomes a space (no merged words); at a paragraph line start
    // they are dropped only when what follows cannot start block syntax (else kept verbatim).
    privateUseChars: true,
    controlChars: true, // C0/DEL removed, VT/FF -> space, C1 -> windows-1252 meaning (mojibake repair)
    unicodeSpaces: true, // NBSP, en/em/thin/narrow/ideographic spaces -> ' ' (never at a block start)
    ligatures: true, // U+FB00-FB06 -> ff fi fl ffi ffl st st
    arabicPresentationForms: true, // U+FB50-FDFF, U+FE70-FEFE -> base letters (NFKC on that range only)
    fullwidthAscii: false, // U+FF01-FF5E -> ASCII (off: CJK punctuation is legitimately full-width)
    collapseSpaces: true, // runs of spaces/tabs inside a line -> one space (indentation untouched)
    dotLeaders: true, // '.......' / '. . . .' / '·····' -> '...'
    underscoreRuns: true, // worksheet blanks '________' -> '___' (only when not touching a word)
    symbolRuns: true, // '----------', '=====', '─────', '————' inside text -> 3 chars
    emptyEmphasis: true, // literal '** **', '__ __', '~~ ~~' (CommonMark never parses them) -> ' '
    // node rules
    images: true, // drop ![..](..), ![..][..], <img> (incl. data: URIs); optional placeholder
    dataUriLinks: true, // [text](data:...) -> text
    trackingParams: true, // utm_*, fbclid, gclid, ... removed from link URLs
    emptyLinks: true, // [](url) -> ''
    emptyHeadings: true, // '##' lines without text
    emptyListItems: true, // '-' / '1.' items without content
    hardBreaks: true, // trailing-two-space hard break -> backslash hard break (survives trimming)
    canonicalHeadings: true, // setext -> ATX, '#   x  ##' -> '# x'
    thematicBreaks: true, // '- - - - -', '__________' -> '---' ('***' where '---' would be setext)
    compactTables: true, // strip cell padding, minimal delimiter row, drop empty rows/columns
    closeFences: true, // an unclosed fence is closed at the end of its page
    // line rules
    trailingWhitespace: true,
    blankLines: true, // at most `maxBlankLines` consecutive blank lines outside code
  }),
  imagePlaceholder: null, // e.g. '[image: {alt}]' ({alt} is escaped); null = drop images silently
  dotLeaderMinRun: 5, // '.....' (5+) is a leader; 3-4 dots are an ellipsis and stay
  spacedDotLeaderMinDots: 4, // '. . . .'
  dotLeaderReplacement: '...',
  underscoreMinRun: 4,
  underscoreReplacement: '___', // keeps the "fill in the blank" signal
  symbolRunMin: 4,
  symbolRunKeep: 3,
  symbolRunChars: '-=\u{2500}\u{2501}\u{2550}\u{2012}\u{2013}\u{2014}\u{2015}',
  trackingParamPattern:
    /^(?:utm_[a-z0-9_]+|fbclid|gclid|dclid|gbraid|wbraid|msclkid|mc_cid|mc_eid|_hsenc|_hsmi|igshid|yclid)$/i,
  maxBlankLines: 1,
  maxPasses: 8,
});

// ---------------------------------------------------------------- character tables

const INVISIBLE_CHARS = /[\u{200B}\u{2060}\u{FEFF}\u{00AD}\u{2061}-\u{2064}\u{FFFC}]/gu;
const WHITESPACE_CONTROLS = /[\u{000B}\u{000C}]/gu;
const REMOVABLE_CONTROLS = /[\u{0001}-\u{0008}\u{000E}-\u{001F}\u{007F}]/gu;
const C1_CONTROLS = /[\u{0080}-\u{009F}]/gu;
// windows-1252 bytes 0x80-0x9F; '' = undefined in windows-1252 (dropped)
const WINDOWS_1252_C1 = [
  '€',
  '',
  '‚',
  'ƒ',
  '„',
  '…',
  '†',
  '‡',
  'ˆ',
  '‰',
  'Š',
  '‹',
  'Œ',
  '',
  'Ž',
  '',
  '',
  '‘',
  '’',
  '“',
  '”',
  '•',
  '–',
  '—',
  '˜',
  '™',
  'š',
  '›',
  'œ',
  '',
  'ž',
  'Ÿ',
];
// Zs except U+0020 (space) and U+1680 (Ogham space mark, a visible glyph)
const UNICODE_SPACES = /[\u{00A0}\u{2000}-\u{200A}\u{202F}\u{205F}\u{3000}]/gu;
const LIGATURES = new Map([
  ['\u{FB00}', 'ff'],
  ['\u{FB01}', 'fi'],
  ['\u{FB02}', 'fl'],
  ['\u{FB03}', 'ffi'],
  ['\u{FB04}', 'ffl'],
  ['\u{FB05}', 'st'],
  ['\u{FB06}', 'st'],
]);
const LIGATURE_CHARS = /[\u{FB00}-\u{FB06}]/gu;
const ARABIC_PRESENTATION_FORMS = /[\u{FB50}-\u{FDFF}\u{FE70}-\u{FEFE}]+/gu;
const FULLWIDTH_ASCII = /[\u{FF01}-\u{FF5E}]/gu;
// junk that may hide block syntax at the start of a paragraph line: kept verbatim there
const LEADING_JUNK_CLASS =
  '\\s\\u{00A0}\\u{2000}-\\u{200B}\\u{202F}\\u{205F}\\u{3000}\\u{2060}\\u{FEFF}\\u{00AD}\\u{0000}-\\u{001F}\\u{007F}-\\u{009F}';
const LEADING_JUNK = new RegExp(`^[${LEADING_JUNK_CLASS}]*`, 'u');
const LEADING_JUNK_OR_PRIVATE_USE = new RegExp(`^[${LEADING_JUNK_CLASS}\\p{Co}]*`, 'u');
const PRIVATE_USE_RUN = /\p{Co}+/gu;
// word characters on both sides of a dropped private-use run -> a space (tested on 2 code units: astral letters).
// Alternation, not [\p{..}]$: Chromium 153 / Firefox 155 (irregexp) miss an astral code point matched by a bracketed
// property class right before `$`; Node 24 and WebKit do not.
const WORD_CHAR_BEFORE = /(?:\p{L}|\p{N}|\p{M})$/u;
const WORD_CHAR_AFTER = /^[\p{L}\p{N}\p{M}]/u;
const PRIVATE_USE_OR_SPACE = /[\p{Co} \t]+/gu;
// a line starting with this could become block syntax (any ASCII punctuation, '1.' / '1)'), so leading
// private-use glyphs in front of it are kept
const BLOCK_SYNTAX_START = /^(?:[!-\/:-@[-`{-~]|\d{1,9}[.)])/;
// container syntax that may precede inline content on the same line (indent, '>', list markers)
const CONTAINER_PREFIX = /^[ \t>]*(?:(?:[-*+]|\d{1,9}[.)])(?:[ \t]+[ \t>]*|$))*$/;

// ---------------------------------------------------------------- public API

/**
 * Normalize/compact markdown without changing its block structure.
 *
 * Input: "Title\n=====\n\nHello     world"
 * Output: "# Title\n\nHello world\n"
 * @param {string} markdown
 * @param {NormalizeOptions} [options] partial NORMALIZE_DEFAULTS; `rules` is merged rule by rule
 * @returns {string}
 */
export function normalizeMarkdown(markdown, options = {}) {
  return normalizeMarkdownDetailed(markdown, options).markdown;
}

/**
 * Same as normalizeMarkdown but also returns how many edits each rule made (measurements).
 * options.onProgress?(donePages, totalPages) is called after every page (conversion Worker progress).
 *
 * Input: "Hello     world"
 * Output: { markdown: "Hello world\n", stats: { text: 1 } }
 * @param {string} markdown
 * @param {NormalizeOptions} [options]
 * @returns {{ markdown: string, stats: NormalizeStats }}
 */
export function normalizeMarkdownDetailed(markdown, options = {}) {
  const { onProgress, ...overrides } = options;
  const config = resolveConfig(overrides);
  const stats = {};
  const prepared = applyDocumentRules(markdown, config, stats);
  const split = splitPages(prepared);
  const pages = split.map((page, index) => {
    const content = normalizePage(page.content, config, stats);
    onProgress?.(index + 1, split.length);
    return { pageNumber: page.pageNumber, content };
  });
  return { markdown: joinPages(pages), stats };
}

/**
 * Combine custom options with the default normalization settings.
 * Input: { maxBlankLines: 2, rules: { images: false } }
 * Output: the full default config with maxBlankLines = 2 and images = false
 * @param {Omit<NormalizeOptions, 'onProgress'>} [options]
 * @returns {NormalizeConfig}
 */
export function resolveConfig(options = {}) {
  return {
    ...NORMALIZE_DEFAULTS,
    ...options,
    rules: { ...NORMALIZE_DEFAULTS.rules, ...(options.rules ?? {}) },
  };
}

// ---------------------------------------------------------------- document rules

/**
 * Clean characters that are safe to change throughout the complete document.
 *
 * Input: "\uFEFFHello\r\nWorld\u0000"
 * Output: "Hello\nWorld"
 */
function applyDocumentRules(markdown, config, stats) {
  let text = markdown;
  if (config.rules.lineEndings) {
    text = countReplace(text, /\r\n?|\u{2028}/gu, '\n', 'lineEndings', stats);
    text = countReplace(text, /\u{2029}/gu, '\n\n', 'lineEndings', stats);
  }
  if (config.rules.stripBom) text = countReplace(text, /^\u{FEFF}+/u, '', 'stripBom', stats);
  if (config.rules.removeNul) text = countReplace(text, /\u{0000}/gu, '', 'removeNul', stats);
  return text;
}

// ---------------------------------------------------------------- page pipeline

/**
 * Repeatedly clean one page until another pass produces no changes.
 *
 * Input: "Title\n=====\n\nHello     world"
 * Output: "# Title\n\nHello world"
 */
function normalizePage(content, config, stats) {
  let current = content;
  for (let round = 0; round < config.maxPasses; round++) {
    const { text: afterNodes, tree } = runNodeRules(current, config, stats);
    const afterLines = applyLineRules(afterNodes, config, stats, tree);
    const trimmed = trimPage(afterLines);
    if (trimmed === current) break;
    current = trimmed;
  }
  return current;
}

/** Remove leading blank lines and trailing whitespace (leading spaces of line 1 are significant).
 *
 * Input: "\n\nHello   \n\n"
 * Output: "Hello"
 */
function trimPage(text) {
  return text.replace(/^(?:[ \t]*\n)+/, '').replace(/\s+$/, '');
}

/**
 * Parse one page, apply safe non-overlapping edits, and repeat until no edits remain.
 *
 * Input: "##   Title   ##"
 * Output: { text: "## Title", tree: parsedMarkdownTree }
 */
function runNodeRules(source, config, stats) {
  let current = source;
  for (let pass = 0; pass < config.maxPasses; pass++) {
    const tree = parseMarkdown(current);
    const proposed = collectEdits(tree, current, config).filter(
      (edit) => current.slice(edit.start, edit.end) !== edit.text
    );
    const chosen = selectNonOverlapping(proposed);
    if (chosen.length === 0) return { text: current, tree }; // tree reused by the line rules
    for (const edit of chosen) stats[edit.rule] = (stats[edit.rule] ?? 0) + 1;
    current = applyEdits(current, chosen);
  }
  return { text: current, tree: null };
}

/** Edits in priority order: removals first, then text cleanup, then canonical rewrites.
 *
 * Input: parsed Markdown for "![Chart](chart.png)"
 * Output: [{ start: 0, end: 19, text: "", rule: "images" }]
 */
function collectEdits(tree, source, config) {
  const r = config.rules;
  const ctx = { tree, source, config };
  return [
    ...(r.images ? imageEdits(ctx) : []),
    ...(r.dataUriLinks ? dataUriLinkEdits(ctx) : []),
    ...(r.emptyLinks ? emptyLinkEdits(ctx) : []),
    ...(r.emptyHeadings ? emptyHeadingEdits(ctx) : []),
    ...(r.emptyListItems ? emptyListItemEdits(ctx) : []),
    ...textEdits(ctx),
    ...(r.trackingParams ? trackingParamEdits(ctx) : []),
    ...(r.hardBreaks ? hardBreakEdits(ctx) : []),
    ...(r.canonicalHeadings ? headingEdits(ctx) : []),
    ...(r.thematicBreaks ? thematicBreakEdits(ctx) : []),
    ...(r.compactTables ? tableEdits(ctx) : []),
    ...(r.closeFences ? closeFenceEdits(ctx) : []),
  ];
}

// ---------------------------------------------------------------- helpers

/**
 * Replace every regex match and add the number of replacements to the rule statistics.
 *
 * Input: text = "One\r\nTwo\r\n", pattern = /\r\n/g, replacement = "\n"
 * Output: "One\nTwo\n", with stats.lineEndings increased by 2
 */
function countReplace(text, pattern, replacement, rule, stats) {
  let count = 0;
  const out = text.replace(pattern, () => {
    count++;
    return replacement;
  });
  if (count) stats[rule] = (stats[rule] ?? 0) + count;
  return out;
}

const lineStartOf = (source, offset) => source.lastIndexOf('\n', offset - 1) + 1;
const lineEndOf = (source, offset) => {
  const i = source.indexOf('\n', offset);
  return i === -1 ? source.length : i;
};

/*
 * Include the whole line when the selected Markdown is alone on that line.
 * This lets removal rules delete the leftover blank line too.
 *
 * Input: source = "Before\n##\nAfter", start = 7, end = 9
 * Output: { start: 7, end: 10 } // includes "##\n"
 */
function wholeLineRange(source, start, end) {
  const lineStart = lineStartOf(source, start);
  const lineEnd = lineEndOf(source, end);
  const onlySpaceBefore = /^[ \t]*$/.test(source.slice(lineStart, start));
  const onlySpaceAfter = /^[ \t]*$/.test(source.slice(end, lineEnd));
  if (onlySpaceBefore && onlySpaceAfter)
    return { start: lineStart, end: Math.min(lineEnd + 1, source.length) };
  return { start, end };
}

const contentRange = (node) =>
  node.children?.length
    ? { start: startOf(node.children[0]), end: endOf(node.children.at(-1)) }
    : null;

/*
 * Check whether text contains only normal or Unicode whitespace.
 * Input: "\u00A0  "
 * Output: true
 */
const isBlank = (text) => text.replace(UNICODE_SPACES, ' ').trim() === '';

/*
 * Check whether a parsed node contains only blank text children.
 * Input: the parsed heading node for "##   "
 * Output: true
 */
const hasOnlyWhitespaceText = (node) =>
  (node.children ?? []).every((child) => child.type === 'text' && isBlank(child.value));

/**
 * Escape text so it stays literal inline markdown (used for placeholders).
 *
 * Input: "A *special* [image]"
 * Output: "A \\*special\\* \\[image\\]"
 * @param {string} text
 * @returns {string}
 */
export function escapeInlineMarkdown(text) {
  return text.replace(/[\\`*_[\]<>|~]/g, '\\$&');
}

// ---------------------------------------------------------------- removal rules

const WRAPPER_TYPES = new Set(['link', 'linkReference', 'emphasis', 'strong', 'delete']);

/*
 * Propose edits that remove images or replace them with the configured alt-text placeholder.
 * Input: "![Chart](chart.png)"
 * Output with no placeholder: ""
 * Output with "[image: {alt}]": "[image: Chart]"
 */
function imageEdits({ tree, source, config }) {
  const edits = [];
  walk(tree, (node, parent) => {
    const isMarkdownImage = node.type === 'image' || node.type === 'imageReference';
    const isHtmlImage = node.type === 'html' && /^<img\b[^>]*>$/i.test(node.value.trim());
    if (!isMarkdownImage && !isHtmlImage) return;
    // remove a wrapper (link/emphasis) that the removal would leave empty
    const wrapperLeftEmpty =
      parent &&
      WRAPPER_TYPES.has(parent.type) &&
      parent.children.every((c) => c === node || (c.type === 'text' && isBlank(c.value)));
    const target = wrapperLeftEmpty ? parent : node;
    const alt = isMarkdownImage ? (node.alt ?? '').trim() : '';
    const placeholder =
      config.imagePlaceholder && alt
        ? config.imagePlaceholder.replace('{alt}', () => escapeInlineMarkdown(alt))
        : '';
    const range = placeholder
      ? { start: startOf(target), end: endOf(target) }
      : wholeLineRange(source, startOf(target), endOf(target));
    edits.push({ ...range, text: placeholder, rule: 'images' });
    return 'skip';
  });
  return edits;
}

/*
 * Remove a data URI from a link while keeping its visible text.
 * Input: "[Download](data:text/plain,hello)"
 * Output: "Download"
 */
function dataUriLinkEdits({ tree, source }) {
  const edits = [];
  walk(tree, (node) => {
    if (node.type !== 'link' || !/^\s*data:/i.test(node.url ?? '')) return;
    const content = contentRange(node);
    const text = content ? source.slice(content.start, content.end) : '';
    edits.push({ start: startOf(node), end: endOf(node), text, rule: 'dataUriLinks' });
    return 'skip';
  });
  return edits;
}

/*
 * Propose edits that remove links containing no visible text.
 * Input: "[](https://example.com)"
 * Output: ""
 */
function emptyLinkEdits({ tree, source }) {
  const edits = [];
  walk(tree, (node) => {
    if (node.type !== 'link' && node.type !== 'linkReference') return;
    if (!hasOnlyWhitespaceText(node)) return;
    edits.push({
      ...wholeLineRange(source, startOf(node), endOf(node)),
      text: '',
      rule: 'emptyLinks',
    });
    return 'skip';
  });
  return edits;
}

/*
 * Propose edits that remove headings containing no text.
 * Input: "##"
 * Output: ""
 */
function emptyHeadingEdits({ tree, source }) {
  const edits = [];
  walk(tree, (node) => {
    if (node.type !== 'heading' || !hasOnlyWhitespaceText(node)) return;
    edits.push({
      ...wholeLineRange(source, startOf(node), endOf(node)),
      text: '',
      rule: 'emptyHeadings',
    });
    return 'skip';
  });
  return edits;
}

/*
 * Propose edits that remove list items containing no content.
 * Input: "-"
 * Output: ""
 */
function emptyListItemEdits({ tree, source }) {
  const edits = [];
  walk(tree, (node) => {
    if (node.type !== 'listItem' || (node.children?.length ?? 0) > 0) return;
    edits.push({
      ...wholeLineRange(source, startOf(node), endOf(node)),
      text: '',
      rule: 'emptyListItems',
    });
  });
  return edits;
}

// ---------------------------------------------------------------- text rules

/*
 * Propose cleanup edits for ordinary Markdown text while leaving code, raw HTML,
 * and the visible URLs of automatic links unchanged.
 * Input: "Explanation     here. `const     total = 10;`"
 * Output: "Explanation here. `const     total = 10;`"
 */
function textEdits({ tree, source, config }) {
  const edits = [];
  walk(tree, (node, parent, index, ancestors) => {
    if (node.type !== 'text') return;
    if (parent?.type === 'link' && isAutolinkText(node, parent, source)) return;
    const start = startOf(node);
    const end = endOf(node);
    const original = source.slice(start, end);
    const inParagraph = ancestors.some((a) => a.type === 'paragraph');
    const next = parent?.children?.[index + 1];
    const options = {
      // a paragraph line start may hide block syntax behind junk chars: keep that prefix verbatim
      firstLineLeading:
        inParagraph && CONTAINER_PREFIX.test(source.slice(lineStartOf(source, start), start)),
      continuationLinesLeading: inParagraph,
      trimLastLineEnd: next?.type === 'break' || (!next && inParagraph),
      lineTail: source.slice(end, lineEndOf(source, end)), // what follows the node on its last line
    };
    const text = normalizeTextSource(original, options, config);
    if (text !== original) edits.push({ start, end, text, rule: 'text' });
  });
  return edits;
}

/*
 * Check whether a link displays its URL directly instead of using a separate label.
 * Input: "<https://example.com>"
 * Output: true
 *
 * Input: "[Example](https://example.com)"
 * Output: false
 */
function isAutolinkText(textNode, link, source) {
  const raw = source.slice(startOf(link), endOf(link));
  return (
    startOf(textNode) - startOf(link) <= 1 &&
    endOf(link) - endOf(textNode) <= 1 &&
    !raw.startsWith('[')
  );
}

/**
 * Normalize the SOURCE slice of one text node. Continuation lines keep their container prefix
 * (indentation / '>' markers); paragraph line starts keep leading junk so block syntax cannot appear.
 *
 * Input: "> Hello     world"
 * Output: "> Hello world"
 * @param {string} source
 * @param {{ firstLineLeading: boolean, continuationLinesLeading: boolean, trimLastLineEnd: boolean,
 *   lineTail?: string }} options lineTail = what follows the node on its last line
 * @param {NormalizeConfig} config
 * @returns {string}
 */
export function normalizeTextSource(source, options, config) {
  const lines = source.split('\n');
  return lines
    .map((line, i) => {
      const isFirst = i === 0;
      const isLast = i === lines.length - 1;
      const prefix = isFirst ? '' : /^[ \t>]*/.exec(line)[0];
      const body = line.slice(prefix.length);
      const leading = isFirst ? options.firstLineLeading : options.continuationLinesLeading;
      const { consumed, kept } = leading
        ? splitLineStart(body, isLast ? (options.lineTail ?? '') : '', config)
        : { consumed: 0, kept: '' };
      let out = normalizeInlineText(body.slice(consumed), config, kept.length > 0 || !leading);
      if (!isLast || options.trimLastLineEnd) out = out.replace(/[ \t]+$/, '');
      return prefix + kept + out;
    })
    .join('\n');
}

/**
 * Paragraph line start: leading junk is kept verbatim (removing it could expose block syntax). Private-use glyphs
 * there (and the spaces after them) are dropped only when the line then starts with something that cannot be
 * block syntax, or ends (the line may become blank: a paragraph split, never new syntax).
 * Decide which suspicious characters at the beginning of a paragraph can safely be removed.
 *
 * Input: "\uE000Hello"
 * Output: { consumed: 1, kept: "" }
 *
 * Input: "\uE000# Heading"
 * Output: { consumed: 1, kept: "\uE000" } // prevents creating a Markdown heading
 * @returns {{ consumed: number, kept: string }} source chars taken from `body`, text written in their place
 */
function splitLineStart(body, lineTail, config) {
  const junk = LEADING_JUNK.exec(body)[0];
  const lead = config.rules.privateUseChars ? LEADING_JUNK_OR_PRIVATE_USE.exec(body)[0] : junk;
  if (lead.length === junk.length) return { consumed: junk.length, kept: junk };
  const next = lead.length < body.length ? body.slice(lead.length) : lineTail;
  return {
    consumed: lead.length,
    kept: BLOCK_SYNTAX_START.test(next) ? lead : lead.replace(PRIVATE_USE_OR_SPACE, ''),
  };
}

/**
 * Private-use runs: removed; a run between two letters/digits becomes one space (no merged words).
 *
 * Input: "hello\uE000world"
 * Output: "hello world"
 * @param {string} text
 * @returns {string}
 */
export function dropPrivateUse(text) {
  return text.replace(PRIVATE_USE_RUN, (run, offset, whole) => {
    const end = offset + run.length;
    const between =
      WORD_CHAR_BEFORE.test(whole.slice(Math.max(0, offset - 2), offset)) &&
      WORD_CHAR_AFTER.test(whole.slice(end, end + 2));
    return between ? ' ' : '';
  });
}

/**
 * Character + run rules for text that is NOT at a block start (block syntax cannot be created).
 * Input: "ﬁle     ======"
 * Output: "file ==="
 */
function normalizeInlineText(text, config, midLine) {
  const r = config.rules;
  let out = text;
  if (r.invisibleChars) out = out.replace(INVISIBLE_CHARS, '');
  if (r.privateUseChars) out = dropPrivateUse(out);
  if (r.controlChars) {
    out = out
      .replace(WHITESPACE_CONTROLS, ' ')
      .replace(REMOVABLE_CONTROLS, '')
      .replace(C1_CONTROLS, (ch) => WINDOWS_1252_C1[ch.charCodeAt(0) - 0x80]);
  }
  if (r.ligatures) out = out.replace(LIGATURE_CHARS, (ch) => LIGATURES.get(ch));
  if (r.arabicPresentationForms)
    out = out.replace(ARABIC_PRESENTATION_FORMS, (s) => s.normalize('NFKC'));
  if (r.fullwidthAscii)
    out = out.replace(FULLWIDTH_ASCII, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
  if (r.unicodeSpaces) out = out.replace(UNICODE_SPACES, ' ');
  if (r.dotLeaders) out = compactDotLeaders(out, config);
  if (r.underscoreRuns) out = compactUnderscoreRuns(out, config);
  if (r.symbolRuns) out = compactSymbolRuns(out, config);
  if (r.emptyEmphasis) out = out.replace(/(?<![*_~\\])(\*\*|__|~~)[ \t]+\1(?![*_~])/g, ' ');
  if (r.collapseSpaces) {
    // a text node that starts mid-line may begin with spaces (after an inline node): collapse them too
    out = midLine
      ? out.replace(/[ \t]{2,}|\t/g, ' ')
      : out.replace(/(?<=\S)(?:[ \t]{2,}|\t)/g, ' ');
  }
  return out;
}

const patternCache = new WeakMap();

/**
 * Regexes derived from tunables, compiled once per resolved config.
 * Build and cache the regexes created from the current dot, underscore, and symbol settings.
 * Input: the default normalization config
 * Output: regexes matching ". . . .", ".....", "________", and "======"
 */
function runPatterns(config) {
  let patterns = patternCache.get(config);
  if (patterns) return patterns;
  const escapeClass = (chars) => chars.replace(/[-\\\]^]/g, '\\$&');
  patterns = {
    spacedDots: new RegExp(`\\.(?:[ \\t]\\.){${config.spacedDotLeaderMinDots - 1},}`, 'g'),
    dots: new RegExp(`\\.{${config.dotLeaderMinRun},}`, 'g'),
    underscores: new RegExp(
      `(?<![\\p{L}\\p{N}_\\\\])_{${config.underscoreMinRun},}(?![\\p{L}\\p{N}_])`,
      'gu'
    ),
    symbols: new RegExp(
      `(?<!\\\\)([${escapeClass(config.symbolRunChars)}])\\1{${config.symbolRunMin - 1},}`,
      'gu'
    ),
  };
  patternCache.set(config, patterns);
  return patterns;
}

/**
 * Shorten long or spaced dot leaders while keeping short ellipses unchanged.
 * Input: "Chapter . . . . 8"
 * Output: "Chapter ... 8"
 * @param {string} text
 * @param {NormalizeConfig} config
 * @returns {string}
 */
export function compactDotLeaders(text, config) {
  const { spacedDots, dots } = runPatterns(config);
  return text
    .replace(spacedDots, config.dotLeaderReplacement)
    .replace(dots, config.dotLeaderReplacement)
    .replace(/\u{2026}{2,}/gu, '\u{2026}')
    .replace(/[\u{00B7}\u{2024}\u{2025}]{4,}/gu, config.dotLeaderReplacement);
}

/**
 * Shorten long worksheet-style blanks that are not attached to a word.
 * Input: "Answer: ________"
 * Output: "Answer: ___"
 * @param {string} text
 * @param {NormalizeConfig} config
 * @returns {string}
 */
export function compactUnderscoreRuns(text, config) {
  return text.replace(runPatterns(config).underscores, config.underscoreReplacement);
}

/**
 * Shorten long runs of divider symbols to the configured length.
 * Input: "Section ======"
 * Output: "Section ==="
 * @param {string} text
 * @param {NormalizeConfig} config
 * @returns {string}
 */
export function compactSymbolRuns(text, config) {
  return text.replace(runPatterns(config).symbols, (_run, ch) => ch.repeat(config.symbolRunKeep));
}

// ---------------------------------------------------------------- canonical rewrites

/*
 * Propose edits that remove known tracking parameters from Markdown links.
 * Input: "[Example](https://example.com?page=1&utm_source=email#details)"
 * Output: "[Example](https://example.com?page=1#details)"
 */
function trackingParamEdits({ tree, source, config }) {
  const edits = [];
  const clean = (url) => stripTrackingParams(url, config.trackingParamPattern);
  walk(tree, (node) => {
    if (node.type !== 'link' && node.type !== 'definition') return;
    if (!/[?&]/.test(node.url ?? '')) return;
    if (node.type === 'link' && isAutolinkText(node.children?.[0] ?? node, node, source)) {
      const text = clean(source.slice(startOf(node), endOf(node)));
      edits.push({ start: startOf(node), end: endOf(node), text, rule: 'trackingParams' });
      return 'skip';
    }
    // only the destination part after the link text: '](url "title")' or the whole definition
    const tailStart = node.children?.length ? endOf(node.children.at(-1)) : startOf(node);
    const text = source.slice(tailStart, endOf(node)).replace(/https?:\/\/[^\s)"'>]+/g, clean);
    edits.push({ start: tailStart, end: endOf(node), text, rule: 'trackingParams' });
    return 'skip';
  });
  return edits;
}

/**
 * The URL without query parameters whose (decoded) name matches `pattern`.
 *
 * Input: "https://example.com?page=1&utm_source=email&fbclid=123#details"
 * Output: "https://example.com?page=1#details"
 * @param {string} url
 * @param {RegExp} pattern
 * @returns {string}
 */
export function stripTrackingParams(url, pattern) {
  const hashIndex = url.indexOf('#');
  const beforeHash = hashIndex === -1 ? url : url.slice(0, hashIndex);
  const hash = hashIndex === -1 ? '' : url.slice(hashIndex);
  const queryIndex = beforeHash.indexOf('?');
  if (queryIndex === -1) return url;
  const kept = beforeHash
    .slice(queryIndex + 1)
    .split('&')
    .filter((pair) => pair && !pattern.test(decodeComponentSafe(pair.split('=')[0])));
  return beforeHash.slice(0, queryIndex) + (kept.length ? `?${kept.join('&')}` : '') + hash;
}

/*
 * Decode a URL component, or return it unchanged when its encoding is invalid.
 * Input: "utm%5Fsource"
 * Output: "utm_source"
 */
function decodeComponentSafe(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/*
 * Replace a two-space Markdown line break with an explicit backslash line break.
 * Input: "First line  \nSecond line"
 * Output: "First line\\\nSecond line"
 */
function hardBreakEdits({ tree, source }) {
  const edits = [];
  walk(tree, (node) => {
    if (node.type !== 'break') return;
    if (/^[ \t]/.test(source.slice(startOf(node), endOf(node)))) {
      edits.push({ start: startOf(node), end: endOf(node), text: '\\\n', rule: 'hardBreaks' });
    }
  });
  return edits;
}

/*
 * Rewrite parsed headings into consistent "# Heading" syntax.
 * Input: "Title\n====="
 * Output: "# Title"
 */
function headingEdits({ tree, source }) {
  const edits = [];
  walk(tree, (node) => {
    if (node.type !== 'heading') return;
    const content = contentRange(node);
    if (!content) return 'skip';
    const inner = source
      .slice(content.start, content.end)
      .replace(/[ \t]*\n[ \t>]*/g, ' ') // setext content may span lines
      .replace(/(^|[ \t])(#+)$/, '$1\\$2'); // a trailing '#' run would read as a closing sequence
    edits.push({
      start: startOf(node),
      end: endOf(node),
      text: `${'#'.repeat(node.depth)} ${inner}`,
      rule: 'canonicalHeadings',
    });
    return 'skip';
  });
  return edits;
}

/*
 * Rewrite horizontal dividers as "---", or "***" when "---" could create a heading.
 * Input: "- - - - -"
 * Output: "---"
 */
function thematicBreakEdits({ tree, source }) {
  const edits = [];
  walk(tree, (node) => {
    if (node.type !== 'thematicBreak') return;
    const start = startOf(node);
    const lineStart = lineStartOf(source, start);
    const atLineStart = /^[ \t]*$/.test(source.slice(lineStart, start));
    const previousLine =
      lineStart === 0 ? '' : source.slice(lineStartOf(source, lineStart - 1), lineStart - 1);
    // '---' directly under a paragraph line would turn that line into a setext heading
    const text = atLineStart && previousLine.trim() === '' ? '---' : '***';
    edits.push({ start, end: endOf(node), text, rule: 'thematicBreaks' });
  });
  return edits;
}

/*
 * Add a matching closing fence when a fenced code block was left open.
 * Input: "```js\nconst total = 10;"
 * Output: "```js\nconst total = 10;\n```"
 */
function closeFenceEdits({ tree, source }) {
  const edits = [];
  walk(tree, (node) => {
    if (node.type !== 'code') return;
    const raw = source.slice(startOf(node), endOf(node));
    const open = /^([`~]{3,})/.exec(raw);
    if (!open) return; // indented code
    const lines = raw.split('\n');
    const last = lines
      .at(-1)
      .replace(/^[ \t>]*/, '')
      .trimEnd();
    const closed =
      lines.length > 1 &&
      last.length >= open[1].length &&
      [...last].every((ch) => ch === open[1][0]);
    if (closed) return;
    const prefix = source
      .slice(lineStartOf(source, startOf(node)), startOf(node))
      .replace(/[^ \t>]/g, ' ');
    edits.push({
      start: endOf(node),
      end: endOf(node),
      text: `\n${prefix}${open[1]}`,
      rule: 'closeFences',
    });
  });
  return edits;
}

// ---------------------------------------------------------------- tables

/*
 * Propose replacing every parsed GFM table with its compact form.
 * Input: "| Name  | Age |\n| ----- | --- |\n| Ana   | 20  |"
 * Output: "|Name|Age|\n|-|-|\n|Ana|20|"
 */
function tableEdits({ tree, source }) {
  const edits = [];
  walk(tree, (node) => {
    if (node.type !== 'table') return;
    edits.push({
      start: startOf(node),
      end: endOf(node),
      text: compactTable(node, source),
      rule: 'compactTables',
    });
    return 'skip';
  });
  return edits;
}

/**
 * Rebuild a GFM table as `|a|b|` rows with a minimal delimiter row; drop empty rows/columns.
 *
 * Input: "| Name  | Age |   |\n| ----- | --- | - |\n| Ana   | 20  |   |"
 * Output: "|Name|Age|\n|-|-|\n|Ana|20|"
 * @param {import('mdast').Table} table
 * @param {string} source the markdown the table was parsed from
 * @returns {string}
 */
export function compactTable(table, source) {
  const rows = table.children.map((row) => row.children.map((cell) => cellSource(cell, source)));
  const headerWidth = table.align.length;
  const width = Math.max(headerWidth, ...rows.map((r) => r.length));
  const keepColumns = Array.from({ length: width }, (_, j) => j).filter((j) =>
    rows.some((r) => (r[j] ?? '') !== '')
  );
  const keepInHeader = keepColumns.filter((j) => j < headerWidth);
  if (keepInHeader.length === 0) return ''; // nothing GFM would display
  const [header, ...body] = rows;
  const keptBody = body.filter((r) => r.some((c) => c !== ''));
  const line = (cells) => `|${cells.map(safeCell).join('|')}|`;
  const delimiter = keepInHeader.map(
    (j) => ({ left: ':-', right: '-:', center: ':-:' })[table.align[j]] ?? '-'
  );
  const lines = [
    line(keepInHeader.map((j) => header[j] ?? '')),
    `|${delimiter.join('|')}|`,
    // GFM fills missing cells itself: never pad; cells beyond the header are kept (text in the source)
    ...keptBody.map((r) => line(keepColumns.filter((j) => j < r.length).map((j) => r[j]))),
  ];
  // continuation lines must keep the container prefix (blockquote '>' / list indentation)
  return lines.join(`\n${containerPrefixOfSecondRow(table, source)}`);
}

/*
 * Return the visible source text inside one parsed table cell.
 * Input: the parsed cell for "|  Ana  |"
 * Output: "Ana"
 */
function cellSource(cell, source) {
  const content = contentRange(cell);
  return content ? source.slice(content.start, content.end).trim() : '';
}

/** A trailing odd backslash would escape the following pipe: pad it. */
const safeCell = (text) => (/(?:^|[^\\])(?:\\\\)*\\$/.test(text) ? `${text} ` : text);

/*
 * Find the quote or indentation prefix that must be preserved on rebuilt table rows.
 * Input: "> |Name|\n> |-|\n> |Ana|"
 * Output: "> "
 */
function containerPrefixOfSecondRow(table, source) {
  const nextLineStart = source.indexOf('\n', endOf(table.children[0])) + 1;
  if (nextLineStart <= 0) return '';
  return /^[ \t>]*/.exec(source.slice(nextLineStart, lineEndOf(source, nextLineStart)))[0];
}

// ---------------------------------------------------------------- line rules

/*
 * Remove trailing whitespace and extra blank lines outside protected code and raw HTML.
 * Input: "Hello   \n\n\nWorld"
 * Output: "Hello\n\nWorld"
 */
function applyLineRules(source, config, stats, tree = null) {
  const { trailingWhitespace, blankLines } = config.rules;
  if (!trailingWhitespace && !blankLines) return source;
  const isProtected = protectedOffsetTest(tree ?? parseMarkdown(source), config);
  const out = [];
  let offset = 0;
  let blankRun = 0;
  for (const line of source.split('\n')) {
    const lineStart = offset;
    offset += line.length + 1;
    let text = line;
    const trailing = trailingWhitespace ? /[ \t]+$/.exec(line) : null;
    if (trailing && !isProtected(lineStart + trailing.index)) {
      text = line.slice(0, trailing.index);
      stats.trailingWhitespace = (stats.trailingWhitespace ?? 0) + 1;
    }
    if (blankLines && text === '' && !isProtected(lineStart)) {
      blankRun++;
      if (blankRun > config.maxBlankLines) {
        stats.blankLines = (stats.blankLines ?? 0) + 1;
        continue;
      }
    } else {
      blankRun = 0;
    }
    out.push(text);
  }
  return out.join('\n');
}

/** Offsets inside code, inline code, raw HTML (and trailing-space breaks when kept) are protected.
 *
 * reports whether a source position is inside code, inline code, raw HTML,
 * or a preserved Markdown line break. Line cleanup must not change whitespace in those locations.
 * Input: parsed tree for "Text `keep   spaces`"
 * Output: isProtected(offset) returns true inside `keep   spaces` and false inside "Text"
 */
function protectedOffsetTest(tree, config) {
  const ranges = [];
  walk(tree, (node) => {
    const keptBreak = node.type === 'break' && !config.rules.hardBreaks;
    if (node.type === 'code' || node.type === 'inlineCode' || node.type === 'html' || keptBreak) {
      ranges.push({ start: startOf(node), end: endOf(node) });
      return 'skip';
    }
  });
  ranges.sort((a, b) => a.start - b.start);
  return (offset) => {
    let lo = 0;
    let hi = ranges.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (offset < ranges[mid].start) hi = mid - 1;
      else if (offset >= ranges[mid].end) lo = mid + 1;
      else return true;
    }
    return false;
  };
}
