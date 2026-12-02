/**
 * Precomputed character lookups used by embeddings.ts to check embedding input size before API requests.
 * Recognized characters count as one token instead of the more pessimistic one-token-per-UTF-8-byte fallback,
 * reducing unnecessary text splitting. Regenerate the tables when updating coverage; do not edit them by hand.
 *
 * - isSingleToken: checks 19,107 non-ASCII characters represented by single vocabulary tokens.
 * - mergesWithSpace: checks 2,610 characters whose preceding space can share one vocabulary piece.
 * - codePointSet: decompresses a character bitmap on first use, then checks the character's bit.
 * - decodeRanges / inRanges: reconstructs and searches character-number ranges for characters above U+FFFF.
 *
 * Lookup tables used for fast local character checks when estimating token counts/estimates: [SINGLE_BMP_BITMAP, SINGLE_SUPPLEMENTARY_RANGES, SPACE_MERGE_BMP_BITMAP, SPACE_MERGE_SUPPLEMENTARY_RANGES]
 *
 * The lookups describe Gemma 3's SentencePiece vocabulary, used to approximate gemini-embedding-001.
 * They use Unicode 14 character assignments; characters absent from the tables receive fallback costs
 * in embeddings.ts. These checks support a conservative estimate, not Gemini's exact token count.
 * Server-only: uses Node Buffer and node:zlib. These tables are not a complete tokenizer.
 */
import 'server-only';
import { inflateRawSync } from 'node:zlib';

export const TOKENIZER_COVERAGE_INFO = Object.freeze({
  tokenizer: 'gemma3-sentencepiece-262k',
  firstCodePoint: 0x80,
  singleTokenCodePoints: 19107,
  spaceMergeCodePoints: 2610,
});

const SINGLE_BMP_BITMAP = [
  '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',
].join('');

const SINGLE_SUPPLEMENTARY_RANGES = [
  '2dc,0,3,0,3,1,a,0,5,0,4,0,4,0,4,2,c,0,2,0,2,0,6,0,2,1,6,0,2,0,ve,0,30x,2,2,w,2,9,3,3,3,9,3,0,2,3,2,3,3,0,2,10,2,5,2,a,',
  '3,0,7,5,5,6,2,1,2,0,2,1,2,a,2,0,2,3,3,4,2,6,2,1,2,6,2,g,3,0,2,0,2,0,2,5,2,6,2,9,2,0,2,3,2,4,2,0,2,j,2,0,2,4,5,6,2,3,2,',
  '5,4,5,2,4,2,2,2,2,2,0,2,4,2,0,2,0,2,0,4,0,2,a,3,2,2,0,2,0,2,4,2,0,2,1,2,g,2,1,2,1,2,1,2,0,2,l,3,4,2,7,2,3,2,d,2,3,2,8,',
  '3,3,3,0,2,0,2,0,3,3,3,2,3,6,2,g,4,0,3,2,2,7,2,6,2,8,2,4,2,0,2,3,2,2,3,1,2,9,2,7,b,3,2,8,2,1,2,4,2,4,2,2,2,b,2,2,3,10,2,',
  'f,7,4,2,1,2,a,3,4,2,e,2,2,2,2,2,4,2,4,2,0,2,0,2,4,5,0,2,0,2,8,2,0,2,0,3,6,2,4,2,6,42,18,8,1a,e,3,2cp,1,z,0,3,0,36,0,7b,',
  '0,m,0,8o,0,4d,0,h,0,c,0,ah8,0,1w,0,ki2,0,ki,8,2,5,2,7,2,u,2,f,2,9,2,0,2,5,2,9,2,6,3,0,2,0,5,1,2,0,5,f,2,4,2,1,2,0,2,1,',
  'f,0,8,0,2,1,4,1,2,3,4,3,2,0,2,0,2,1,5,1,2,0,2,1,3,0,3,0,8,0,2,2,2,2,3,4,2,3,2,0,2,0,s,0,8,0,4,0,2,0,3,2,7,1,2,1,2,0,2,',
  '0,2,0,2,0,2,0,4,2,4,0,2,0,3,1,2,2,2,5,2,3,2,0,u,0,4,0,4,0,2,4,3,3,6,0,q,0,3,1,3,1,2,4,3,3,6,f,2,5,2,0,2,f,2,5,2,2,3,0,',
  '4,1,4,0,2,0,8,0,4,f,2,5,2,6,3,1,3,4,2,2,5,0,2,0,2,6,2,5,2,4,3,0,2,8,3,4,2,7,2,f,2,4,3,1,2h,0,5,0,2,0,3,1,4,1,2,0,5c,3,',
  '4,1,2,1,j,4,4wv,0,2p,0,4,0,s,0,4,0,4,0,o,1,3,0,3,0,4,0,2,2,2,0,7,0,a,3,2,3,24,p,3,0,o,0,l,0,6,2,3,0,m,1,4v,0,2,v,3,33,',
  '3,1,2,0,5,7,2,c,2,7,2,i,2,0,2,e,2,c,3,2,2,2t,2,2,2,26,2,4,2,1,2,1,2,8,2,10,2,0,2,2,3,8,4,0,2,b,2,4,2,9,2,1,3,c,2,a,c,5,',
  '2,d,6,1,b,1,4,6,d,0,2,4,3,0,2,0,2,2,e,1,c,0,b,0,h,0,4,2,a,1,3,0,2,0,5,0,7,0,4,0,5,0,2,1v,2,g,1d,9,2,2,3,5,2,5,2,0,2,0,',
  '2,c,3,1,2,2,4,1,2,0,2,3,9,3,2,2,4,0,a,1,2,2,6,0,5,0,3,3,2,1,1b,0,54,3,2,2,2,0,n,0,7g,18,2,0,3,0,3,5,2,4,3,0,2,f,2,c,2,',
  '7,2,2,6,e,2,3,2,2,5,0,2,2,2,0,4,0,9,0,4,5,6,0,2,2,3,0,2,3,3,0,3,2,2,0,2,6,2,7,2,3,2,1,4,0,3,2,2,2,2,0,2,1,35,0,8,2,7,0,',
  '3,0,c,0,9,0,3,0,o,1,d,0,e,0,g,4,2,1,9,0,6,0,15g,0,2,1,1r,0,3fy,0,3dw,0,lqj,0,2ny,0,fzgb,1,2,0,2,0,5,0,2,0,5,1,3,0,8,0,',
  '1eh1,0,1n4,1,1d0u,0,1n,0,jd,0,1d3e,0',
].join('');

const SPACE_MERGE_BMP_BITMAP = [
  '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',
].join('');

const SPACE_MERGE_SUPPLEMENTARY_RANGES = [
  '1c1d,0,2g,0,53,0,7,0,2,0,2,2,20,0,9,0,c,0,1t,0,1m,0,63,2,2,0,5,1,3,2,9,0,16,0,a,0,3,0,jp,0,3,0,2h,0',
].join('');

function decodeRanges(base36: string): Uint32Array {
  const values = base36 ? base36.split(',').map((d) => parseInt(d, 36)) : [];
  const flat = new Uint32Array(values.length);
  let prev = 0x10000;
  for (let i = 0; i < values.length; i += 2) {
    flat[i] = prev + values[i];
    flat[i + 1] = flat[i] + values[i + 1];
    prev = flat[i + 1];
  }
  return flat;
}

function inRanges(flat: Uint32Array, cp: number): boolean {
  let lo = 0;
  let hi = flat.length / 2 - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cp < flat[2 * mid]) hi = mid - 1;
    else if (cp > flat[2 * mid + 1]) lo = mid + 1;
    else return true;
  }
  return false;
}

/** Lazily decoded membership test for one set. */
function codePointSet(bitmapBase64: string, rangesBase36: string): (cp: number) => boolean {
  let bitmap: Uint8Array | null = null;
  let ranges: Uint32Array | null = null;
  return (cp) => {
    if (cp < TOKENIZER_COVERAGE_INFO.firstCodePoint) return false;
    if (cp > 0xffff) return inRanges((ranges ??= decodeRanges(rangesBase36)), cp);
    bitmap ??= new Uint8Array(inflateRawSync(Buffer.from(bitmapBase64, 'base64')));
    const i = cp - TOKENIZER_COVERAGE_INFO.firstCodePoint;
    return (bitmap[i >> 3] & (1 << (i & 7))) !== 0;
  };
}

/** true when the non-ASCII code point cp is one vocabulary token (ASCII is handled by the caller). */
export const isSingleToken = codePointSet(SINGLE_BMP_BITMAP, SINGLE_SUPPLEMENTARY_RANGES);

/** true when a space followed by the non-ASCII code point cp is one vocabulary piece. */
export const mergesWithSpace = codePointSet(
  SPACE_MERGE_BMP_BITMAP,
  SPACE_MERGE_SUPPLEMENTARY_RANGES
);
