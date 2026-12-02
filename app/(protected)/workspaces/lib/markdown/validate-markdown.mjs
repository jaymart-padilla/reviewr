/*
 * Check converted Markdown before accepting an upload.
 * Markdown was already normalized before upload; normalize it again to confirm nothing changes,
 * Used before uploading in the browser and checked again on the server.
 *
 * 1. Check size, file type, page markers, token/chunk budgets, and complexity.
 * 2. Confirm the text is already normalized and contains no raw HTML.
 * 3. Return the accepted text and estimates, or an error code and message.
 *
 * Input: converted Markdown plus its original file type, page count, and budgets.
 * Output: { ok: true, ... } or { ok: false, code, message, ... }.
 *
 * Plain .mjs, relative imports only: loaded unbundled by the server's validation worker (see markdown-core.mjs).
 * Environment-neutral: pure JS + micromark (via markdown-core / normalize-markdown).
 */
import {
  parseMarkdown,
  walk,
  listPageMarkers,
  parsePageMarkerLine,
  splitPages,
} from './markdown-core.mjs';
import { normalizeMarkdown } from './normalize-markdown.mjs';
import { estimateTokens } from './token-estimate.mjs';

const MB = 1024 * 1024;

export const MARKDOWN_UPLOAD = Object.freeze({
  /** One .md per Server Action request; the app's serverActions.bodySizeLimit is 4.5 MB. */
  MAX_MARKDOWN_BYTES: 4 * MB,
  /** Upper bound for a declared pageCount (PDF pages / PPTX slides; converters stop at 2,000). */
  MAX_PAGE_COUNT: 2000,
  /** These source types require one "<!-- page:N -->" marker per page/slide. */
  PAGED_FILE_TYPES: Object.freeze(['pdf', 'pptx']),
  FILE_TYPES: Object.freeze(['pdf', 'docx', 'pptx', 'txt']),

  // ---- complexity pre-scan (linear, before any parse). micromark (also react-markdown's engine) is quadratic in
  // unmatched inline delimiters per paragraph (a 60 KB paragraph of 'a_ ' or 'a] ' takes > 30 s) and recursive in
  // container nesting (thousands of '- ' / '> ' on one line overflow the stack).
  /** Max inline delimiter events per segment (paragraph, list item, heading or table row): unescaped '*', '~' and
   *  '_' runs that can open or close emphasis, backtick runs, '[', ']' and '<'. Real outputs peak at 20. */
  MAX_INLINE_DELIMITERS: 500,
  /** Max UTF-16 units per segment (a paragraph between blank lines, a list item, a table row, ...). Real outputs
   *  peak at 20,061 (a TXT with 20 KB lines). */
  MAX_SEGMENT_CHARS: 32 * 1024,
  /** Max sum over segments of chars x (delimiters + UNBALANCED_BRACKET_WEIGHT x unbalanced brackets) +
   *  LABEL_WALK_WEIGHT x label walk, per document: the quadratic terms of the parse cost. Real outputs peak at 4.2 M
   *  per MB (16.7 M for 4 MB); measured parse-phase cost per unit: <= 0.07 us (nested emphasis, open-label walks),
   *  so <= ~3 s for an accepted document | Maximum counted formatting markers/runs in one section before TOO_COMPLEX. */
  MAX_INLINE_COST: 40_000_000,
  /** Extra weight of an unclosed '[' / unmatched ']' in a segment (~0.3 us per bracket x char vs 0.07 us). */
  UNBALANCED_BRACKET_WEIGHT: 5,
  /** Weight of one label-walk unit in MAX_INLINE_COST. While a '[' is open, GFM autolink-literal walks back to it at
   *  every autolink attempt (a word start), so the cost is attempts x token boundaries since that '[' (quadratic in
   *  the span: ONE '[' before 8 KB of '_ ' took 5.8 s). See scanInline. */
  LABEL_WALK_WEIGHT: 2,
  /** Maximum estimated nesting depth for lists, quotes, and footnote definitions. */
  MAX_CONTAINER_DEPTH: 32,
  /** On lines with nesting markers, count every 2 whitespace columns as another depth level */
  INDENT_COLUMNS_PER_LEVEL: 2,
  TAB_COLUMNS: 4,
  /** Four indentation columns can mean code or continued text | account for that when deciding whether a new heading/list item starts. */
  CODE_INDENT_COLUMNS: 4,

  // ---- parse phase
  /** Normal-form check = ONE normalizer pass changes nothing (a fixpoint). The full normalizer may run up to
   *  maxPasses x maxPasses parses per page on text that is not normalized; one pass costs one parse per page | Allow one cleanup round during validation; reject if it changes the uploaded text. */
  NORMAL_FORM_CHECK_PASSES: 1,

  // ---- chunk-count estimate (the chunker itself runs later, in the background job)
  /** Average share of chunkTokens a packed chunk uses (chunks end at block / sentence boundaries). Same value as
   *  INGEST_BUDGET.PLANNED_CHUNK_FILL (ai/model-limits.ts). | estimate chunk count assuming chunks use 85% of token capacity. */
  CHUNK_FILL_RATIO: 0.85,
});

export const MARKDOWN_VALIDATION_CODES = Object.freeze({
  TOO_LARGE: 'TOO_LARGE',
  INVALID_UTF8: 'INVALID_UTF8',
  INVALID_FILE_TYPE: 'INVALID_FILE_TYPE',
  INVALID_PAGE_COUNT: 'INVALID_PAGE_COUNT',
  INVALID_PAGE_MARKERS: 'INVALID_PAGE_MARKERS',
  NOT_NORMALIZED: 'NOT_NORMALIZED',
  TOO_COMPLEX: 'TOO_COMPLEX',
  RAW_HTML: 'RAW_HTML',
  NO_TEXT: 'NO_TEXT',
  OVER_BUDGET: 'OVER_BUDGET',
});

/**
 * @typedef {'pdf' | 'docx' | 'pptx' | 'txt'} UploadFileType one of MARKDOWN_UPLOAD.FILE_TYPES
 * @typedef {(typeof MARKDOWN_VALIDATION_CODES)[keyof typeof MARKDOWN_VALIDATION_CODES]} MarkdownValidationCode
 * @typedef {{ chunkTokens: number, overlapTokens?: number, mergeFloorTokens?: number }} ChunkEstimateConfig
 *   the deriveChunkConfig result (ai/model-limits.ts) satisfies it
 * @typedef {{ ok: false, code: MarkdownValidationCode, message: string, reload?: true }} ValidationFailure
 *   reload: a contract failure (an outdated tab after a deploy); the message then ends with RELOAD_HINT
 * @typedef {{ ok: true, markdown: string, byteLength: number, tokenEstimate: number, chunkEstimate: number | null,
 *   pageNumbers: number[] }} ValidationSuccess
 * @typedef {ValidationSuccess | ValidationFailure} ValidationResult
 * @typedef {{ maxDelimiters: number, maxUnbalanced: number, maxLabelWalk: number, maxChars: number,
 *   maxDepth: number, cost: number }} ComplexityStats checkComplexity measurements (per segment maxima, total cost)
 */

/**
 * @typedef {object} ValidationMeta
 * @property {UploadFileType} fileType
 * @property {number | null} pageCount PDF pages / PPTX slides; null for DOCX / TXT
 * @property {number} [tokenBudget] estimated content tokens still free in the workspace -> OVER_BUDGET
 * @property {number} [chunkBudget] chunks (embedding requests) still free in the workspace -> OVER_BUDGET
 * @property {number} [maxDocumentTokens] what ONE document (one background job) may need -> TOO_LARGE
 * @property {number} [maxDocumentChunks] what ONE document (one background job) may need -> TOO_LARGE
 * @property {ChunkEstimateConfig | null} [chunkConfig] required by the chunk checks; also enables `chunkEstimate`
 * The budgets default to Infinity (no check); uploadBudgetFor (ai/model-limits.ts) builds the four numbers.
 */

const V = MARKDOWN_VALIDATION_CODES;

/** Appended to failures that mean "the page's converter does not match this server" (most often a tab opened
 *  before a deploy; reloading fetches the matching converter). */
export const RELOAD_HINT = 'Reload the page and upload the file again.';
const RELOAD_CODES = new Set([
  V.INVALID_UTF8,
  V.INVALID_FILE_TYPE,
  V.INVALID_PAGE_COUNT,
  V.INVALID_PAGE_MARKERS,
  V.NOT_NORMALIZED,
  V.RAW_HTML,
]);

/**
 * A validation failure; contract failures (RELOAD_CODES) carry `reload: true` and end with RELOAD_HINT.
 * @type {(code: MarkdownValidationCode, message: string) => ValidationFailure}
 */
export const validationFailure = (code, message) =>
  RELOAD_CODES.has(code)
    ? { ok: false, code, message: `${message} ${RELOAD_HINT}`, reload: true }
    : { ok: false, code, message };
const fail = validationFailure;

/**
 * Full check (both phases).
 * @param {string | Uint8Array} input markdown text, or the uploaded bytes (server: strict UTF-8 is enforced)
 * @param {ValidationMeta} meta
 * @returns {ValidationResult}
 */
export function validateMarkdown(input, meta) {
  const linear = prevalidateMarkdown(input, meta);
  if (!linear.ok) return linear;
  return validateMarkdownSyntax(linear.markdown) ?? linear;
}

/**
 * Phase 1: every check that does not parse (linear time; ~30-80 ms per MB).
 * Check size, encoding, file type, page markers, budgets, and complexity before parsing.
 * Returns the decoded markdown and the estimates on success.
 * @param {string | Uint8Array} input
 * @param {ValidationMeta} meta
 * @returns {ValidationResult}
 */
export function prevalidateMarkdown(input, meta) {
  const { fileType, pageCount, chunkConfig = null } = meta;
  const budgets = {
    tokenBudget: meta.tokenBudget ?? Infinity,
    chunkBudget: meta.chunkBudget ?? Infinity,
    maxDocumentTokens: meta.maxDocumentTokens ?? Infinity,
    maxDocumentChunks: meta.maxDocumentChunks ?? Infinity,
  };
  if (
    !chunkConfig &&
    (Number.isFinite(budgets.chunkBudget) || Number.isFinite(budgets.maxDocumentChunks))
  ) {
    throw new TypeError('validateMarkdown: chunk budgets need meta.chunkConfig');
  }
  const byteLength = typeof input === 'string' ? utf8Length(input) : input.byteLength;
  if (byteLength > MARKDOWN_UPLOAD.MAX_MARKDOWN_BYTES) {
    return fail(
      V.TOO_LARGE,
      `The converted text is ${byteLength} bytes, more than the ${MARKDOWN_UPLOAD.MAX_MARKDOWN_BYTES} allowed.`
    );
  }
  let markdown = input;
  if (typeof input !== 'string') {
    try {
      markdown = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(input);
    } catch {
      return fail(V.INVALID_UTF8, 'The converted text is not valid UTF-8.');
    }
  }
  if (!MARKDOWN_UPLOAD.FILE_TYPES.includes(fileType))
    return fail(V.INVALID_FILE_TYPE, `Unsupported file type: ${fileType}.`);

  const markerCheck = checkPageMarkers(markdown, fileType, pageCount);
  if (markerCheck) return markerCheck;

  const pages = splitPages(markdown);
  if (!pages.some((page) => page.content.trim() !== ''))
    return fail(V.NO_TEXT, 'The document contains no extractable text.');

  // budgets before the complexity pre-scan: both are linear, and "too long, split it" is the actionable message
  // for a large document (a 3.8 MB table of digits: ~2 M tokens -> TOO_LARGE in < 0.3 s, never parsed)
  const pageTokens = pages.map((page) => estimateTokens(page.content));
  let tokenEstimate = 0;
  for (const tokens of pageTokens) tokenEstimate += tokens;
  const chunkEstimate = chunkConfig ? estimateChunkCount(pageTokens, chunkConfig) : null;
  const linearCheck =
    checkBudgets({ tokenEstimate, chunkEstimate, ...budgets }) ?? checkComplexitySafely(markdown);
  if (linearCheck) return linearCheck;

  const pageNumbers = pages.map((page) => page.pageNumber).filter((n) => n !== null);
  return { ok: true, markdown, byteLength, tokenEstimate, chunkEstimate, pageNumbers };
}

/**
 * Phase 2: the checks that parse. Call only on text that passed prevalidateMarkdown (the pre-scan bounds the
 * parse cost). Cost: one normalizer pass (one parse per page) + one parse per page that contains '<'.
 * Check that Markdown is already normalized and contains no raw HTML.
 * Return an upload error if either check fails; parsing RangeErrors become TOO_COMPLEX.
 * @param {string} markdown
 * @returns {ValidationFailure | null}
 */
export function validateMarkdownSyntax(markdown) {
  try {
    if (
      normalizeMarkdown(markdown, { maxPasses: MARKDOWN_UPLOAD.NORMAL_FORM_CHECK_PASSES }) !==
      markdown
    ) {
      return fail(
        V.NOT_NORMALIZED,
        'The converted text is not in the normalized form this version of the app expects.'
      );
    }
    return checkRawHtml(markdown);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return fail(
      V.TOO_COMPLEX,
      'The converted text is nested too deeply or is too complex to process safely.'
    );
  }
}

/**
 * Estimate chunk count before actual chunking, merging small pages and accounting for fill and overlap
 * Packed the way the chunker packs: consecutive small pages are merged while
 * the group is below `mergeFloorTokens` and stays within chunkTokens; a larger unit is cut into pieces of
 * chunkTokens x CHUNK_FILL_RATIO that repeat overlapTokens. DOCX/TXT are one unit (one null page).
 *
 * Used to check document and workspace chunk budgets
 * Input: [100, 100, 1500], { chunkTokens: 960, overlapTokens: 96, mergeFloorTokens: 336 }
 * Output: 3
 * @param {readonly number[]} unitTokens estimated tokens per page, in order (0 = empty page, no chunk)
 * @param {ChunkEstimateConfig} chunkConfig
 * @param {number} [fillRatio]
 * @returns {number}
 */
export function estimateChunkCount(
  unitTokens,
  { chunkTokens, overlapTokens = 0, mergeFloorTokens = 0 },
  fillRatio = MARKDOWN_UPLOAD.CHUNK_FILL_RATIO
) {
  const step = Math.max(1, chunkTokens * fillRatio - overlapTokens);
  let chunks = 0;
  let group = 0;
  const flush = () => {
    if (group > 0) chunks += group <= chunkTokens ? 1 : Math.ceil((group - overlapTokens) / step);
    group = 0;
  };
  for (const tokens of unitTokens) {
    if (tokens <= 0) continue;
    if (group > 0 && (group >= mergeFloorTokens || group + tokens > chunkTokens)) flush();
    group += tokens;
  }
  flush();
  return chunks;
}

/**
 * Per-document caps first (TOO_LARGE: splitting the file helps), then remaining workspace capacity (OVER_BUDGET).
 * Return null if within both.
 */
function checkBudgets({
  tokenEstimate,
  chunkEstimate,
  tokenBudget,
  chunkBudget,
  maxDocumentTokens,
  maxDocumentChunks,
}) {
  const tokens = Math.ceil(tokenEstimate);
  const splitHint = 'Split it into smaller files and upload them one by one.';
  if (tokens > maxDocumentTokens) {
    return fail(
      V.TOO_LARGE,
      `The document is too long to index in one upload (about ${tokens} tokens, at most ${maxDocumentTokens}). ${splitHint}`
    );
  }
  if (chunkEstimate !== null && chunkEstimate > maxDocumentChunks) {
    return fail(
      V.TOO_LARGE,
      `The document is too long to index in one upload (about ${chunkEstimate} sections, at most ${maxDocumentChunks}). ${splitHint}`
    );
  }
  if (tokens > tokenBudget) {
    return fail(
      V.OVER_BUDGET,
      `The document needs about ${tokens} tokens, more than the ${Math.max(0, tokenBudget)} left in this workspace.`
    );
  }
  if (chunkEstimate !== null && chunkEstimate > chunkBudget) {
    return fail(
      V.OVER_BUDGET,
      `The document needs about ${chunkEstimate} sections, more than the ${Math.max(0, chunkBudget)} this workspace can still index.`
    );
  }
  return null;
}

/*
 * Validate PDF/PPTX page markers: first line is page 1, numbering has no gaps (e.g., 1, 2, 4) or duplicates,
 * and marker count matches pageCount (a whole number from 1 to 2,000).
 * DOCX/TXT must have no markers and a null pageCount.
 * Input: "<!-- page:1 -->\nHello", "pdf", 1.
 * Output: null (passed).
 */
function checkPageMarkers(markdown, fileType, pageCount) {
  const markers = listPageMarkers(markdown);
  const paged = MARKDOWN_UPLOAD.PAGED_FILE_TYPES.includes(fileType);
  if (!paged) {
    if (pageCount !== null)
      return fail(V.INVALID_PAGE_COUNT, `A ${fileType} document has no page count.`);
    return markers.length
      ? fail(V.INVALID_PAGE_MARKERS, `A ${fileType} document must not contain page markers.`)
      : null;
  }
  if (!Number.isInteger(pageCount) || pageCount < 1 || pageCount > MARKDOWN_UPLOAD.MAX_PAGE_COUNT) {
    return fail(V.INVALID_PAGE_COUNT, `Invalid page count: ${pageCount}.`);
  }
  if (markers.length === 0)
    return fail(V.INVALID_PAGE_MARKERS, 'The converted text has no page markers.');
  if (markers[0].line !== 0)
    return fail(V.INVALID_PAGE_MARKERS, 'The converted text must start with a page marker.');
  const gap = markers.findIndex((marker, index) => marker.pageNumber !== index + 1);
  if (gap !== -1) {
    return fail(
      V.INVALID_PAGE_MARKERS,
      `Page markers must run 1, 2, 3, ... without gaps (found ${markers[gap].pageNumber} where ${gap + 1} was expected).`
    );
  }
  if (markers.length !== pageCount) {
    return fail(
      V.INVALID_PAGE_MARKERS,
      `The converted text has ${markers.length} page markers for ${pageCount} pages.`
    );
  }
  return null;
}

// ---------------------------------------------------------------- complexity pre-scan

const CODE = Object.freeze({
  TAB: 9,
  SPACE: 32,
  EXCLAMATION: 33,
  STAR: 42,
  PLUS: 43,
  CLOSE_PAREN: 41,
  DASH: 45,
  DOT: 46,
  SLASH: 47,
  ZERO: 48,
  NINE: 57,
  COLON: 58,
  LT: 60,
  GT: 62,
  AT: 64,
  UPPER_A: 65,
  UPPER_Z: 90,
  LBRACKET: 91,
  BACKSLASH: 92,
  RBRACKET: 93,
  CARET: 94,
  UNDERSCORE: 95,
  BACKTICK: 96,
  LOWER_A: 97,
  LOWER_Z: 122,
  LBRACE: 123,
  TILDE: 126,
  LOWERCASE_BIT: 0x20,
  LOWER_H: 104,
  LOWER_W: 119,
});
const MAX_ORDERED_DIGITS = 9;
const ATX_HEADING = /^#{1,6}(?:[ \t]|$)/;
// Line regexes have no quantified group: V8 pushes a backtrack entry per iteration of one, and a ~4M-char line
// ('*' x 4M, '|-' x 2M) overflowed its regexp stack (RangeError) in the pre-scan.
/** One cell of a GFM table delimiter row ('| :--- |'), matched sticky from a position (see isTableDelimiterRow). */
const TABLE_DELIMITER_CELL = /[ \t]*:?-+:?[ \t]*/y;
/** A fence run at the start of a line body (group 2 = info string; a backtick fence's info has no backtick). */
const FENCE_OPENING = /^(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSING = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
/** CommonMark HTML block starts (types 1-7): inside one, a fence line is not a fence. */
const HTML_BLOCK_START = /^<[A-Za-z!?/]/;
/** Thematic break or setext underline: may close open lists without a blank line. (= /^(?:[-*_=][ \t]*)+$/) */
const RULE_LINE = /^[-*_=][-*_= \t]*$/;
const BLANK_LINE = /^[ \t>]*$/;

const isBlankCode = (code) => code === CODE.SPACE || code === CODE.TAB;
const isAsciiAlnumCode = (code) =>
  (code >= CODE.ZERO && code <= CODE.NINE) ||
  (code >= CODE.UPPER_A && code <= CODE.UPPER_Z) ||
  (code >= CODE.LOWER_A && code <= CODE.LOWER_Z);
/** GFM email autolink characters (micromark-extension-gfm-autolink-literal's gfmAtext + '.' / '_' / '-' / '+'). */
const isEmailAtextCode = (code) =>
  isAsciiAlnumCode(code) ||
  code === CODE.PLUS ||
  code === CODE.DASH ||
  code === CODE.DOT ||
  code === CODE.UNDERSCORE;
const isAsciiPunctuationCode = (code) =>
  (code >= CODE.EXCLAMATION && code <= CODE.SLASH) ||
  (code >= CODE.COLON && code <= CODE.AT) ||
  (code >= CODE.LBRACKET && code <= CODE.BACKTICK) ||
  (code >= CODE.LBRACE && code <= CODE.TILDE);
const isListBreak = (line, index) => index >= line.length || isBlankCode(line.charCodeAt(index));

/**
 * checkComplexity(); convert RangeErrors such as stack overflows into TOO_COMPLEX
 * Other errors are allowed to propagate.
 */
function checkComplexitySafely(markdown) {
  try {
    return checkComplexity(markdown);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return fail(
      V.TOO_COMPLEX,
      'The converted text has a line too long or too complex to process safely.'
    );
  }
}

/**
 * Linear pre-scan (no parse). Segments approximate micromark's inline contexts and only end where a new one surely
 * starts: blank line, page marker, trusted fence, heading, row of a confirmed top-level table, or a list item that
 * can interrupt a paragraph / continues a list seen in this block. Anything uncertain (lazy continuation lines,
 * '2.' after a paragraph, '|' lines without a delimiter row, deep indentation) stays in the current segment, so the
 * counts are an upper bound.
 * Fenced code is skipped only for a column-0 fence while no line that may hide a fence boundary (an indented or
 * nested fence, an HTML block start) was seen on the page; it ends at an exact closing fence or a page marker.
 * Cost of a segment = chars x (delimiters + UNBALANCED_BRACKET_WEIGHT x unbalanced brackets) + LABEL_WALK_WEIGHT x
 * label walk, summed per document.
 *
 * Scan Markdown before parsing; reject excessive section length, formatting, nesting, or total complexity.
 * Keep uncertain section boundaries together and skip code blocks only when confidently identified.
 * @param {string} markdown
 * @param {typeof MARKDOWN_UPLOAD} [limits]
 * @param {Partial<ComplexityStats>} [stats] filled in (measurements)
 * @returns {ValidationFailure | null} null, or a TOO_COMPLEX failure
 */
export function checkComplexity(markdown, limits = MARKDOWN_UPLOAD, stats = {}) {
  Object.assign(stats, {
    maxDelimiters: 0,
    maxUnbalanced: 0,
    maxLabelWalk: 0,
    maxChars: 0,
    maxDepth: 0,
    cost: 0,
  });
  const state = {
    chars: 0,
    ...emptyInlineCounts(),
    cost: 0,
    paragraphOpen: false,
    table: false,
    nested: false,
    afterBlank: true,
    lists: [],
  };
  let fence = null;
  let fenceTrust = true;
  const closeSegment = () => {
    const unbalanced = state.openLabels.length + state.unmatchedBrackets;
    stats.maxUnbalanced = Math.max(stats.maxUnbalanced, unbalanced);
    stats.maxLabelWalk = Math.max(stats.maxLabelWalk, state.labelWalk);
    state.cost +=
      state.chars * (state.delimiters + limits.UNBALANCED_BRACKET_WEIGHT * unbalanced) +
      limits.LABEL_WALK_WEIGHT * state.labelWalk;
    stats.cost = state.cost;
    Object.assign(state, { chars: 0, ...emptyInlineCounts() });
    return state.cost > limits.MAX_INLINE_COST;
  };
  const boundary = (afterBlank) =>
    Object.assign(state, {
      paragraphOpen: false,
      table: false,
      nested: false,
      afterBlank,
      lists: [],
    });
  const overCost = () =>
    fail(
      V.TOO_COMPLEX,
      'The converted text has more inline markup overall than can be processed safely.'
    );
  for (const line of markdown.split('\n')) {
    const isMarker = parsePageMarkerLine(line) !== null;
    if (fence !== null && !isMarker) {
      if (closesFence(line, fence)) fence = null;
      continue;
    }
    fence = null;
    if (isMarker) {
      if (closeSegment()) return overCost();
      boundary(true);
      fenceTrust = true;
      continue;
    }
    if (BLANK_LINE.test(line)) {
      if (closeSegment()) return overCost();
      Object.assign(state, { paragraphOpen: false, table: false, nested: false, afterBlank: true });
      continue;
    }
    const prefix = readContainerPrefix(line, limits);
    stats.maxDepth = Math.max(stats.maxDepth, prefix.depth);
    if (prefix.depth > limits.MAX_CONTAINER_DEPTH) {
      return fail(
        V.TOO_COMPLEX,
        `The converted text nests lists or quotes deeper than ${limits.MAX_CONTAINER_DEPTH} levels.`
      );
    }
    const body = line.slice(prefix.bodyStart);
    const fenceRun = FENCE_OPENING.exec(body);
    if (fenceRun && !(fenceRun[1][0] === '`' && fenceRun[2].includes('`'))) {
      if (prefix.bodyStart === 0 && fenceTrust) {
        if (closeSegment()) return overCost();
        fence = fenceRun[1];
        boundary(false);
        continue;
      }
      fenceTrust = false;
    }
    if (HTML_BLOCK_START.test(body)) fenceTrust = false;
    const kind = classifyLine(body, prefix, state, limits);
    if (kind.startsSegment && closeSegment()) return overCost();
    state.chars += line.length + 1;
    scanInline(body, state);
    stats.maxDelimiters = Math.max(stats.maxDelimiters, state.delimiters);
    stats.maxChars = Math.max(stats.maxChars, state.chars);
    if (state.chars > limits.MAX_SEGMENT_CHARS) {
      return fail(
        V.TOO_COMPLEX,
        `The converted text has a paragraph, list item or table row longer than ${limits.MAX_SEGMENT_CHARS} characters.`
      );
    }
    if (state.delimiters > limits.MAX_INLINE_DELIMITERS) {
      return fail(
        V.TOO_COMPLEX,
        `The converted text has more inline markup in one paragraph than can be processed safely (over ${limits.MAX_INLINE_DELIMITERS} '*', '_', '~', '\`', '[', ']' or '<').`
      );
    }
    if (kind.endsSegment && closeSegment()) return overCost();
    state.paragraphOpen = kind.paragraph;
    state.nested ||= prefix.markers > 0 || prefix.leading > 0;
    state.afterBlank = false;
  }
  return closeSegment() ? overCost() : null;
}

/**
 * Check whether a line closes the current code block: same fence character,
 * at least the opening length, up to 3 leading spaces, and no trailing text.
 */
function closesFence(line, fence) {
  const close = FENCE_CLOSING.exec(line);
  return close !== null && close[1][0] === fence[0] && close[1].length >= fence.length;
}

/**
 * Decide whether a line starts/ends a complexity-scanning section or continues paragraph text.
 * Remember surrounding lists/tables; keep uncertain boundaries together to avoid under-counting.
 */
function classifyLine(body, prefix, state, limits) {
  const segment = (startsSegment, endsSegment, paragraph) => ({
    startsSegment,
    endsSegment,
    paragraph,
  });
  const quotesOnly = prefix.firstList === null && prefix.markers === prefix.quotes;
  if (quotesOnly && prefix.maxGap < limits.CODE_INDENT_COLUMNS && ATX_HEADING.test(body)) {
    Object.assign(state, { table: false, nested: false, lists: [] });
    return segment(true, true, false);
  }
  const topLevel = prefix.markers === 0 && prefix.leading === 0;
  if (state.table && topLevel && body.startsWith('|')) return segment(true, true, false);
  state.table = false;
  if (
    topLevel &&
    state.paragraphOpen &&
    !state.nested &&
    body.includes('|') &&
    isTableDelimiterRow(body)
  ) {
    Object.assign(state, { table: true, lists: [] });
    return segment(true, true, false);
  }
  if (prefix.firstList !== null) {
    const item = prefix.firstList;
    const sound = !state.paragraphOpen || startsListItem(item, body, prefix, state, limits);
    if (sound) rememberListItem(state.lists, item);
    return segment(sound, false, true);
  }
  if (prefix.quotes > 0 || RULE_LINE.test(body)) state.lists = [];
  else if (state.afterBlank)
    state.lists = state.lists.filter((list) => prefix.leading >= list.contentColumn);
  return segment(false, false, true);
}

/**
 * After paragraph text, check whether a marker continues a remembered list
 * or starts a new one with content and less than 4 columns of relative indentation.
 * New numbered lists must start with 1; remembered lists may continue with other numbers.
 */
function startsListItem(item, body, prefix, state, limits) {
  if (state.lists.some((list) => list.column === item.column && list.marker === item.marker))
    return true;
  if (body.trim() === '' || (item.ordered && item.number !== 1)) return false;
  const parent = state.lists.findLast((list) => item.column >= list.contentColumn);
  const indent = parent ? item.column - parent.contentColumn : prefix.gapBeforeList;
  return indent < limits.CODE_INDENT_COLUMNS;
}

/**
 * GFM delimiter row, = /^\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/ scanned cell by cell (linear, no
 * backtrack stack): an optional leading '|', cells separated by '|', an optional trailing '|' and blanks.
 *
 * Recognize a Markdown table separator row: dash cells with optional alignment colons,
 * separated by pipes. Check cells individually to avoid regex stack overflow on huge lines.
 * Input: "|---|:---:|" → Output: true.
 * Input: "--- | ---" → Output: true - outer pipes are optional
 * Input: "|Name|Age|" → Output: false - text instead of dashes
 * @param {string} line
 * @returns {boolean}
 */
export function isTableDelimiterRow(line) {
  let position = line.startsWith('|') ? 1 : 0;
  for (;;) {
    TABLE_DELIMITER_CELL.lastIndex = position;
    if (!TABLE_DELIMITER_CELL.test(line)) return false;
    position = TABLE_DELIMITER_CELL.lastIndex;
    if (position === line.length) return true;
    if (line[position] !== '|') return false;
    position++;
    BLANK_TAIL.lastIndex = position;
    if (BLANK_TAIL.test(line)) return true;
  }
}
const BLANK_TAIL = /[ \t]*$/y;

/**
 * Remove remembered list items at the same indentation or deeper, then add the current item.
 */
function rememberListItem(lists, item) {
  while (lists.length && lists.at(-1).column >= item.column) lists.pop();
  lists.push(item);
}

/**
 * Container prefix of a line: '>' markers, list markers and footnote definitions ('[^x]:') with the whitespace
 * around them. depth = markers + (markers ? indentation columns / INDENT_COLUMNS_PER_LEVEL : 0).
 *
 * Read leading spaces, quote/list/footnote markers, and where ordinary text begins.
 * Return nesting and spacing details for the complexity scanner.
 */
function readContainerPrefix(line, limits) {
  let index = 0;
  let column = 0;
  let whitespace = 0;
  let gap = 0;
  let maxGap = 0;
  let markers = 0;
  let quotes = 0;
  let leading = -1;
  let firstList = null;
  let gapBeforeList = 0;
  while (index < line.length) {
    const code = line.charCodeAt(index);
    if (isBlankCode(code)) {
      const width = code === CODE.TAB ? limits.TAB_COLUMNS : 1;
      column += width;
      whitespace += width;
      gap += width;
      index++;
      continue;
    }
    if (leading < 0) leading = column;
    const list = code === CODE.GT ? null : readListMarker(line, index);
    const footnote = code === CODE.GT || list ? 0 : readFootnoteDefinitionStart(line, index);
    if (code !== CODE.GT && !list && !footnote) break;
    maxGap = Math.max(maxGap, gap);
    if (list && !firstList) {
      firstList = { ...list, column, contentColumn: column + list.length + 1 };
      gapBeforeList = maxGap;
    }
    let length = footnote;
    if (code === CODE.GT) {
      length = 1;
      quotes++;
    } else if (list) {
      length = list.length;
    }
    markers++;
    gap = 0;
    column += length;
    index += length;
  }
  maxGap = Math.max(maxGap, gap);
  const depth = markers + (markers ? Math.floor(whitespace / limits.INDENT_COLUMNS_PER_LEVEL) : 0);
  return {
    depth,
    bodyStart: index,
    markers,
    quotes,
    firstList,
    gapBeforeList,
    maxGap,
    leading: Math.max(0, leading),
  };
}

/*
 * Read a bullet (-, +, *) or numbered marker (up to 9 digits followed by "." or ")").
 * Require a following space, tab, or line ending; return marker details or null.
 * Input: "25. Apple", 0 → Output: { length: 3, marker: ".", ordered: true, number: 25 }
 * Input: "-Apple", 0 → Output: null.
 */
function readListMarker(line, index) {
  const code = line.charCodeAt(index);
  if (code === CODE.DASH || code === CODE.PLUS || code === CODE.STAR) {
    return isListBreak(line, index + 1)
      ? { length: 1, marker: line[index], ordered: false, number: null }
      : null;
  }
  let end = index;
  while (
    end < line.length &&
    end - index < MAX_ORDERED_DIGITS &&
    line.charCodeAt(end) >= CODE.ZERO &&
    line.charCodeAt(end) <= CODE.NINE
  )
    end++;
  if (end === index || end >= line.length) return null;
  const delimiter = line.charCodeAt(end);
  if ((delimiter !== CODE.DOT && delimiter !== CODE.CLOSE_PAREN) || !isListBreak(line, end + 1))
    return null;
  return {
    length: end + 1 - index,
    marker: line[end],
    ordered: true,
    number: Number(line.slice(index, end)),
  };
}

/**
 * Measure a "[^label]:" footnote-definition marker at the supplied position.
 * Require a nonempty label and ":" after "]"; return 0 if absent.
 */
function readFootnoteDefinitionStart(line, index) {
  if (line.charCodeAt(index) !== CODE.LBRACKET || line.charCodeAt(index + 1) !== CODE.CARET)
    return 0;
  const close = line.indexOf(']', index + 2);
  return close > index + 2 && line.charCodeAt(close + 1) === CODE.COLON ? close + 2 - index : 0;
}

/** openLabels = boundary index of each '[' still open in the segment (innermost last) | openLabels stores scanner-event positions of unclosed "[" markers, most recent last. */
const emptyInlineCounts = () => ({
  delimiters: 0,
  unmatchedBrackets: 0,
  openLabels: [],
  boundaries: 0,
  labelWalk: 0,
});

/**
 * Adds one line of a segment to `counts` (linear):
 * - delimiters: '*' / '~' runs not surrounded by whitespace, '_' runs that are neither surrounded by whitespace nor
 *   between ASCII letters/digits (a superset of CommonMark's flanking runs), backtick runs, '[', ']' and '<'.
 *   Backslash-escaped ASCII punctuation is skipped ('\\*' is an escaped backslash followed by a real '*').
 * - bracket balance: unclosed '[' ('![', '[^') and unmatched ']' (micromark walks back through the segment's events
 *   at every ']' that finds no open '[').
 * - label walk: micromark-extension-gfm-autolink-literal tries an autolink at every start of a run of email
 *   characters (letters, digits, '+', '-', '.', '_'; plus www / protocol at 'w' / 'h') and, while any '[' is open,
 *   walks back to the innermost one first. Each attempt adds the token boundaries (attempts, line endings,
 *   delimiter runs, brackets, escapes) since that '['.
 *
 * Scan one line into the section's existing formatting/bracket counters,
 * skipping escaped punctuation and estimating repeated searches toward open "[" markers.
 * @param {string} text
 * @param {ReturnType<typeof emptyInlineCounts>} counts updated in place
 */
function scanInline(text, counts) {
  counts.boundaries++; // the line ending before this line (or the segment start)
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === CODE.BACKSLASH) {
      if (i + 1 < text.length && isAsciiPunctuationCode(text.charCodeAt(i + 1))) i++;
      counts.boundaries++;
      continue;
    }
    if (isEmailAtextCode(code) && (i === 0 || !isEmailAtextCode(text.charCodeAt(i - 1))))
      addAutolinkAttempt(code, counts);
    if (code === CODE.LBRACKET || code === CODE.RBRACKET || code === CODE.LT) {
      counts.delimiters++;
      counts.boundaries++;
      if (code === CODE.LBRACKET) counts.openLabels.push(counts.boundaries);
      else if (code === CODE.RBRACKET && counts.openLabels.length > 0) counts.openLabels.pop();
      else if (code === CODE.RBRACKET) counts.unmatchedBrackets++;
      continue;
    }
    if (
      code !== CODE.STAR &&
      code !== CODE.UNDERSCORE &&
      code !== CODE.TILDE &&
      code !== CODE.BACKTICK
    )
      continue;
    let end = i + 1;
    while (end < text.length && text.charCodeAt(end) === code) end++;
    if (code === CODE.BACKTICK || isDelimiterRun(text, i, end, code === CODE.UNDERSCORE))
      counts.delimiters++;
    counts.boundaries++;
    i = end - 1;
  }
  return counts;
}

/**
 * Estimate repeated parser searches back to an unclosed "[" during automatic-link checks.
 * Count twice for h/w: they can trigger both email and URL checks (http/www).
 * With no open "[", only advance the scanner-event counter.
 */
function addAutolinkAttempt(code, counts) {
  counts.boundaries++;
  if (counts.openLabels.length === 0) return;
  const lower = code | CODE.LOWERCASE_BIT;
  const attempts = lower === CODE.LOWER_H || lower === CODE.LOWER_W ? 2 : 1;
  counts.labelWalk += attempts * (counts.boundaries - counts.openLabels.at(-1));
}

/*
 * Decide whether a symbol run should count as possible formatting.
 * Ignore runs surrounded by spaces/tabs, and underscores between English letters/digits.
 * Input: "**Hi**", 0, 2, false → Output: true.
 * Input: "file_name", 4, 5, true (is between letters) → Output: false.
 */
function isDelimiterRun(text, start, end, underscore) {
  const before = start > 0 ? text.charCodeAt(start - 1) : CODE.SPACE;
  const after = end < text.length ? text.charCodeAt(end) : CODE.SPACE;
  if (isBlankCode(before) && isBlankCode(after)) return false;
  return !(underscore && isAsciiAlnumCode(before) && isAsciiAlnumCode(after));
}

/*
 * Reject raw HTML in page content, excluding page markers and HTML shown inside code.
 * Only parse pages containing "<"; return null if no HTML is found.
 * Input: "<b>Hello</b>" → Output: { code: "RAW_HTML", ... }
 * Input: "`<b>Hello</b>`" → Output: null | backticks render enclosed text as literal code text (not interpreted)
 */
function checkRawHtml(markdown) {
  for (const page of splitPages(markdown)) {
    if (!page.content.includes('<')) continue;
    const offending = findHtmlNode(parseMarkdown(page.content));
    if (offending !== null)
      return fail(
        V.RAW_HTML,
        `The converted text contains raw HTML (${JSON.stringify(offending)}).`
      );
  }
  return null;
}

/** Find the first HTML node in parsed Markdown; return up to 40 characters for the error message. */
function findHtmlNode(tree) {
  let offending = null;
  walk(tree, (node) => {
    if (offending !== null) return 'skip';
    if (node.type === 'html') offending = node.value.slice(0, 40);
    return undefined;
  });
  return offending;
}

/**
 * UTF-8 byte length of a JS string (a lone surrogate counts 3 bytes, as TextEncoder writes U+FFFD).
 * Calculate text's UTF-8 byte size without creating an encoded copy.
 * Count valid character pairs as 4 bytes and broken halves as 3, matching TextEncoder.
 * Input: "A😀" → Output: 5.
 * @param {string} text
 * @returns {number}
 */
export function utf8Length(text) {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (
      code >= 0xd800 &&
      code <= 0xdbff &&
      i + 1 < text.length &&
      text.charCodeAt(i + 1) >= 0xdc00 &&
      text.charCodeAt(i + 1) <= 0xdfff
    ) {
      bytes += 4;
      i++;
    } else bytes += 3;
  }
  return bytes;
}
