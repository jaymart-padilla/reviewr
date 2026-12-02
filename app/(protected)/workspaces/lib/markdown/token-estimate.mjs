/* Do a rough estimation of will be used tokens
  Step 1: Define the cost of each character category | refer: TOKEN_ESTIMATE
  Step 2: Loop through each character | refer: forEachTokenCost()
  Step 3: Handle ASCII letters using their context (refer to TOKEN_ESTIMATE for different context | e.g., normal chars, isolated chars, camel-case boundaries) | refer: forEachTokenCost()
  Step 4: Handle numbers, whitespace, and punctuations | refer: forEachTokenCost()
  Step 5: Handle non-ASCII chars 
    -> check special unicode ranges first
    -> if no matches, fallback to broad unique category (e.g., astral/emoji)
    -> ultimately fallback to TOKEN_ESTIMATE.other
    | refer: nonAsciiCost(), TOKEN_ESTIMATE
  Step 6: Summarize all costs
    -> tokenSum() - returns the fractional (unrounded decimal) total for the entire input
    -> estimateTokens() - rounds fractional cost upward
    -> tokenPrefixSums() - allows specific slices cost to be estimated
*/

// Plain .mjs without imports: loaded unbundled by the server's validation worker (see markdown-core.mjs).

/**
 * Safety margin for cases where the estimated token count is lower than the model's actual token count.
 * Keeping embedding inputs within the model's token limit.
 */
export const TOKEN_ESTIMATE_CALIBRATION = Object.freeze({
  // The actual token count may be up to twice the estimate
  worstUnderCount: 2,
});

/**
 * Blocks whose characters are mostly NOT vocabulary tokens: [first code point, last code point, tokens per character] (sorted).
 * (supplementary). Unlisted characters use the class weights of TOKEN_ESTIMATE (wide / symbol / astral / other).
 * @type {ReadonlyArray<readonly [first: number, last: number, tokensPerCharacter: number]>}
 */
export const RANGE_WEIGHTS = Object.freeze([
  [0x0800, 0x08ff, 3], // Samaritan, Mandaic, Syriac Supplement, Arabic Extended-A/B
  [0x1100, 0x11ff, 2.5], // Hangul Jamo (decomposed Korean): vowels and finals fall back to bytes
  [0x1200, 0x137f, 0.6], // Ethiopic: natural Amharic was under-counted (actual/estimate 1.20 -> 1.0)
  [0x1380, 0x139f, 3], // Ethiopic Supplement
  [0x1400, 0x177f, 3], // Canadian Syllabics, Ogham, Runic, Tagalog (Baybayin), Hanunoo, Buhid, Tagbanwa
  [0x1800, 0x1cff, 3], // Mongolian, Limbu, Tai Le, New Tai Lue, Buginese, Tai Tham, Balinese, ..., Vedic Extensions
  [0x1d80, 0x1dff, 3], // Phonetic Extensions Supplement, Combining Diacritical Marks Supplement
  [0x2300, 0x245f, 3], // Miscellaneous Technical, Control Pictures, OCR
  [0x27c0, 0x2bff, 3], // Math Symbols A/B, Supplemental Arrows A/B, Braille, Supplemental Math Operators, ...
  [0x2c00, 0x2d2f, 3], // Glagolitic, Latin Extended-C, Coptic, Georgian Supplement
  [0x2d80, 0x2fdf, 3], // Ethiopic Extended, Cyrillic Extended-A, Supplemental Punctuation, CJK and Kangxi Radicals
  [0x3190, 0x4dff, 3], // Kanbun, CJK Strokes, Enclosed CJK, CJK Compatibility, CJK Extension A, Yijing
  [0xa000, 0xabff, 3], // Yi, Lisu, Vai, Cyrillic Extended-B, Bamum, Latin Extended-D, ..., Meetei Mayek
  [0xd7b0, 0xd7ff, 3], // Hangul Jamo Extended-B
  [0xe000, 0xf8ff, 3], // Private Use Area (glyphs of fonts without a Unicode map)
  [0xf900, 0xfaff, 3], // CJK Compatibility Ideographs
  [0xfb50, 0xfdff, 3], // Arabic Presentation Forms-A
  [0xfe10, 0xfe2f, 3], // Vertical Forms, Combining Half Marks
  [0x10000, 0x1d3ff, 4], // historic scripts, cuneiform, hieroglyphs, musical symbols
  [0x1d800, 0x1f2ff, 4], // SignWriting, ..., Mahjong / Domino / Playing Cards, Enclosed Supplements
  [0x1f700, 0x1f8ff, 4], // Alchemical Symbols, Geometric Shapes Extended, Supplemental Arrows-C
  [0x1fa00, 0x10ffff, 4], // Chess, Symbols and Pictographs Ext-A, CJK Extensions B-H, Tags, Supplementary Private Use
]);

export const TOKEN_ESTIMATE = Object.freeze({
  letter: 0.25, // ASCII A-Z a-z inside a word
  isolatedLetter: 1, // a single ASCII letter between non-letters ('a', 'I', list labels, one-letter lines)
  caseBreak: 0.75, // upper-case letter right after a lower-case one (camelCase, random IDs)
  upperRunLetter: 0.35, // upper-case letter right after an upper-case one (acronyms, ALL-CAPS words: fewer vocabulary merges)
  longRunLetter: 0.5, // letters after the first `longRunAfter` of one run (sequences, hashes, long compounds)
  longRunAfter: 12,
  digit: 1,
  space: 0.25, // space, tab
  newline: 1, // first newline of a run; the following ones cost 0 (a newline run is one token)
  punct: 0.5, // other printable ASCII
  wide: 0.9, // CJK / Kana / Hangul / fullwidth
  astral: 1.5, // supplementary-plane code point (emoji, math alphanumerics); its low surrogate costs 0
  symbol: 1, // arrows, math operators, technical, box drawing, dingbats, misc symbols (U+2190-U+2BFF)
  other: 0.5, // everything else (accented Latin, Cyrillic, Greek, Arabic, Indic, ...)
  ranges: RANGE_WEIGHTS, // byte-fallback blocks, checked before the classes above
});

/** @typedef {typeof TOKEN_ESTIMATE} TokenWeights */

// Han, Hiragana, Katakana, Hangul, CJK symbols/punctuation, fullwidth forms
const WIDE =
  /[\u{1100}-\u{11FF}\u{2E80}-\u{2FDF}\u{3000}-\u{30FF}\u{3130}-\u{318F}\u{31F0}-\u{31FF}\u{3400}-\u{4DBF}\u{4E00}-\u{9FFF}\u{A960}-\u{A97F}\u{AC00}-\u{D7AF}\u{F900}-\u{FAFF}\u{FF00}-\u{FFEF}]/u;
const SYMBOL_FIRST = 0x2190;
const SYMBOL_LAST = 0x2bff;
const WIDE_FIRST = 0x1100;

const isUpper = (code) => code >= 65 && code <= 90;
const isLower = (code) => code >= 97 && code <= 122;
const isLetter = (code) => isUpper(code) || isLower(code);
/** @type {(code: number) => boolean} */
export const isHighSurrogate = (code) => code >= 0xd800 && code <= 0xdbff;
/** @type {(code: number) => boolean} */
export const isLowSurrogate = (code) => code >= 0xdc00 && code <= 0xdfff;

/**
 * Code point starting at code unit i (a lone surrogate is returned as is).
 * @param {string} text
 * @param {number} i
 * @returns {number}
 */
export function codePointAt(text, i) {
  const code = text.charCodeAt(i);
  if (!isHighSurrogate(code)) return code;
  const low = text.charCodeAt(i + 1);
  return isLowSurrogate(low) ? ((code - 0xd800) << 10) + (low - 0xdc00) + 0x10000 : code;
}

/** Weight of code point cp from a RANGE_WEIGHTS-shaped table (binary search), or undefined. */
function rangeWeight(cp, ranges) {
  let lo = 0;
  let hi = (ranges?.length ?? 0) - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const [first, last, weight] = ranges[mid];
    if (cp < first) hi = mid - 1;
    else if (cp > last) lo = mid + 1;
    else return weight;
  }
  return undefined;
}

/** Cost of the non-ASCII character starting at code unit i (0 for a low surrogate). */
function nonAsciiCost(text, i, code, weights) {
  if (isLowSurrogate(code)) return 0;
  const cp = codePointAt(text, i);
  const ranged = rangeWeight(cp, weights.ranges);
  if (ranged !== undefined) return ranged;
  if (cp >= 0x10000 || isHighSurrogate(code)) return weights.astral;
  if (code >= SYMBOL_FIRST && code <= SYMBOL_LAST) return weights.symbol;
  if (code >= WIDE_FIRST && WIDE.test(text[i])) return weights.wide;
  return weights.other;
}

/**
 * Calls visit(i, cost) for every code unit, left to right (one pass, context-aware).
 * @param {string} text
 * @param {TokenWeights} weights
 * @param {(index: number, cost: number) => void} visit
 */
export function forEachTokenCost(text, weights, visit) {
  let run = 0; // ASCII letters in the current run, including this one
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    let cost;
    if (isLetter(code)) {
      run++;
      const prev = i > 0 ? text.charCodeAt(i - 1) : -1;
      if (run === 1 && !(i + 1 < text.length && isLetter(text.charCodeAt(i + 1))))
        cost = weights.isolatedLetter;
      else if (isUpper(code) && isLower(prev)) cost = weights.caseBreak;
      else if (run > weights.longRunAfter) cost = weights.longRunLetter;
      else cost = isUpper(code) && isUpper(prev) ? weights.upperRunLetter : weights.letter;
    } else {
      run = 0;
      if (code >= 48 && code <= 57) cost = weights.digit;
      else if (code === 32 || code === 9) cost = weights.space;
      else if (code === 10) cost = i > 0 && text.charCodeAt(i - 1) === 10 ? 0 : weights.newline;
      else if (code < 128) cost = code > 32 && code < 127 ? weights.punct : weights.other;
      else cost = nonAsciiCost(text, i, code, weights);
    }
    visit(i, cost);
  }
}

/**
 * Fractional estimate (sums of slices add up; use estimateTokens for a whole-number count).
 * @param {string} text
 * @param {TokenWeights} [weights]
 * @returns {number}
 */
export function tokenSum(text, weights = TOKEN_ESTIMATE) {
  let total = 0;
  forEachTokenCost(text, weights, (_, cost) => {
    total += cost;
  });
  return total;
}

/**
 * Whole-number estimate (tokenSum rounded up).
 * @param {string} text
 * @param {TokenWeights} [weights]
 * @returns {number}
 */
export function estimateTokens(text, weights = TOKEN_ESTIMATE) {
  return Math.ceil(tokenSum(text, weights));
}

/**
 * Prefix sums: estimate of text.slice(a, b) ~= sums[b] - sums[a] (fractional; context taken from the whole text).
 * @param {string} text
 * @param {TokenWeights} [weights]
 * @returns {Float64Array}
 */
export function tokenPrefixSums(text, weights = TOKEN_ESTIMATE) {
  const sums = new Float64Array(text.length + 1);
  forEachTokenCost(text, weights, (i, cost) => {
    sums[i + 1] = sums[i] + cost;
  });
  return sums;
}
