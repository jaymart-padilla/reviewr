/**
 * Converts extractable PDF text into Markdown with page markers; images are omitted and no OCR is performed.
 *
 * - pdfToMarkdown / readPage: validates input, enforces page/token limits, and reads text, fonts, and positions.
 * - readBars / rebuildFractions: writes stacked fractions and roots on one line ("(1/2)mv²", "√(x + 1)").
 * - convertPages / orderIntoRows: reconstructs lines and column reading order, removing detected repeated
 *   headers, footers, and page numbers.
 * - buildBlocks / finalizeTable: infers headings, paragraphs, nested lists, and tables from layout;
 *   unclear table layouts become plain lines.
 * - joinLines / joinHyphenationAcrossPages: rejoins wrapped text and words split by typesetting hyphens.
 * - renderPage / conversionWarnings: writes Markdown with <!-- page:N --> markers and warns about
 *   textless pages, removed headers/footers, and equations that may be misread.
 *
 * PDF.js is supplied by the caller, which handles worker setup. Generic cleanup runs afterward
 * through the shared normalizeMarkdown().
 */

// Environment: pure ESM, no Node built-ins. pdf.js is INJECTED via `options.pdfjs` (required): the caller
// imports the LEGACY build 'pdfjs-dist/legacy/build/pdf.mjs' (pdfjs-dist@6.3.289) and sets up its worker
// (the conversion Web Worker uses explicit fake-worker mode: globalThis.pdfjsWorker = the imported
// pdf.worker.min.mjs, see worker.ts). Node needs no worker setup.
import type { OPS, PDFDocumentProxy, PDFPageProxy, Util, getDocument } from 'pdfjs-dist';
import type { TextItem, TextMarkedContent } from 'pdfjs-dist/types/src/display/api';
import { formatPageMarker } from '@/app/(protected)/workspaces/lib/markdown/markdown-core.mjs';
import {
  scriptMarkdown,
  type ScriptKind,
} from '@/app/(protected)/workspaces/lib/convert-to-markdown/utils/script-text';
import {
  CONVERSION_ERROR_CODES as CODES,
  CONVERSION_PHASES as PHASES,
  ConversionError,
  createBudgetGuard,
  toConversionError,
  truncateExample,
  type ConverterRunOptions,
} from '@/app/(protected)/workspaces/lib/convert-to-markdown/contract';

/* =============================== tunables =============================== */

export const PDF_TO_MD_CONFIG = Object.freeze({
  // ---- pdf.js loading
  loadOptions: Object.freeze({
    useSystemFonts: true, // avoids standardFontDataUrl warnings; glyph widths still come from the PDF
    disableFontFace: true, // never create @font-face rules (text extraction only)
    isEvalSupported: false, // no `new Function` for font programs (CSP-safe, faster startup)
    verbosity: 0, // errors only
    stopAtErrors: false, // recover as much text as possible from slightly broken files
  }),
  // ---- font names (needed for bold headings / symbol-font bullets); costs one getOperatorList() per page
  // Images above this pixel count are skipped by the evaluator; we never render, so skip all of them
  // (makes getOperatorList() cheap on image-heavy pages).
  maxImageSizeForFontPass: 1,
  boldFontPattern:
    /bold|black|heavy|semibold|demibold|extrabold|ultrabold|cmbx|cmssbx|[-,]medi(um)?\b|,bd\b|-bd\b/i,
  symbolFontPattern: /wingdings|webdings|symbol|dingbat|zapf/i,
  // a lone unmapped glyph (C0/C1 control or private-use code) from a symbol font is a bullet (PowerPoint/Word exports)
  symbolBulletReplacement: '•',

  // ---- run filtering / orientation
  // runs within this many degrees of the page's dominant text direction are kept; the rest (watermarks, rotated
  // margin stamps such as the arXiv id, rotated figure labels) are dropped
  axisToleranceDeg: 3,

  // ---- line building (all ratios are relative to font size)
  defaultBodySize: 10, // pt; body size of a document without text
  ascentRatio: 0.8,
  descentRatio: 0.2,
  baselineToleranceRatio: 0.3, // runs whose baselines differ by <= 0.3 em share a line (no box chaining across columns)
  lineOverlapRatio: 0.4, // super/subscripts: min vertical overlap (vs. the smaller box) with the larger text's box
  lineSearchWindow: 10, // most recent lines considered when placing a run (runs are visited top-down)
  spaceGapRatio: 0.12, // horizontal gap that implies a word space (pdf.js itself uses ~0.102)
  noSpaceBeforePattern: /^[,.;)\]}%]/, // ...except before closing punctuation when the gap is < punctuationGapRatio em
  punctuationGapRatio: 0.3,
  fragmentGapRatio: 1.5, // larger gaps split a line into separate fragments (columns / table cells)
  // neighbours that are far apart in the content stream (a different column drawn later) split at a smaller gap;
  // narrow gutters (e.g. ACL papers: 17pt next to a 12pt heading) are below 1.5 em
  streamJumpItems: 4,
  streamJumpGapRatio: 0.6,
  duplicateRunRatio: 0.25, // same text drawn twice within this offset = fake-bold double strike
  letterSpacedMinLetters: 4, // "C H A P T E R" -> "CHAPTER"
  // smaller runs that are raised or lowered become super/subscripts ("10²³", "H₂O")
  superscriptRaiseRatio: 0.2, // Chrome raises them by 0.25, small ones by 0.21
  subscriptDropRatio: 0.08,
  superscriptSizeRatio: 0.85,
  scriptMinSizeRatio: 0.45, // smaller still = text beside a drop cap or a big title
  scriptPattern: /^[\p{L}\p{N}+\-\u2212×·⋅*†‡,./()=]{1,16}$/u,
  detachedScriptMinSizeRatio: 0.52, // after a space, smaller text is a label centred beside a big title
  detachedSuperscriptMaxChars: 4, // after a space: "as ¹⁴C" yes, a "2023-24" label after a title no
  scriptGapRatio: 0.2, // a script touches its base; a larger gap is a word space ("as ¹⁴C")

  // ---- stacked equations (ratios are relative to the font size of the text, except for the √ sign)
  barMaxHeight: 1.6, // pt; thicker or shorter shapes are not fraction bars or root tops
  barMinWidth: 2.5, // pt
  barMinWidthRatio: 2, // x its height
  maxBars: 5000, // a page with more lines is a drawing
  barHeightWeight: 0.01, // decides the order of bars whose lengths differ by a rounding error
  barMinOverlap: 0.5, // pt; text that only touches the end of a bar doesn't belong to it
  barOverhang: 1.5, // pt; text of a fraction or root may stick out of its bar by this much
  cellBorderMaxGap: 0.5, // pt
  // KaTeX draws √ as a shape that runs far off the page; without the sign, formulas near it can't be read
  drawnRootMinWidthRatio: 2, // x page width
  drawnRootMargin: 20, // pt
  partSearchRatio: 3, // text further from the bar is ignored
  // [min, max] distance between a bar and the baseline of its text
  numeratorRiseRange: [0.17, 1.5], // an underline is closer to its text
  denominatorDropRange: [0.5, 1.6], // a line through the text (crossed out) is closer
  rootDropRange: [0.4, 2.3], // √x is closer to its line than a denominator, √(a/b) further away
  looseBarDropRatio: 0.8, // another bar this close below the lower text...
  looseBarRiseRatio: 1.5, // ...or above the baseline of the upper text
  stackedScriptRatio: 0.75, // max distance of a super/subscript to the baseline of its part
  stackedMaxGapRatio: 1, // a wider gap separates columns
  subscriptMaxDropRatio: 0.5, // a small character further below a text belongs to the next line
  scriptTouchRatio: 0.3, // max gap between a super/subscript and its text
  maxStretchedSpaceRatio: 0.6, // pdf.js counts a gap up to this wide as part of the text before it
  fractionMaxSlackRatio: 0.6, // the widest part fills the bar except for this much...
  fractionCenterRatio: 0.3, // ...and all parts are centred on it
  fractionSideGapRatio: 1.5, // text next to the bar
  dataSideGapRatio: 0.3, // years, times, prices and scores need text this close, or an operator: "½mv²"
  fractionSideRiseRatio: 0.15, // its baseline is at most this far above the bar...
  fractionSideDropRatio: 0.6, // ...or this far below it
  fractionAxisRatio: 0.25, // a bar sits this far above the baseline of its line
  exponentRaiseRatio: 0.4, // where an exponent normally sits
  exponentMaxRiseRatio: 1, // bar of a fraction that is an exponent
  bracketExponentMaxRiseRatio: 1.6, // exponents after a bracket as tall as a fraction
  // text between two brackets is the subscript of the upper one when it is this much closer to it
  hangingSubscriptRatio: 0.8,
  rootMaxGap: 2, // pt; the top line of a root starts where its √ sign ends
  rootHangRatio: 0.1, // a LaTeX √ sign has its baseline at the top line
  rootFirstBarMaxRatio: 2.5, // height of the first line above the baseline of a √ sign
  rootMaxHeightRatio: 3.5, // height of the top line over a fraction
  // a part that needs no parentheses of its own: "2a", "r²", "∂x^ν′", "(L/g)", "√(x)"
  plainPartPattern: /^(?:[\p{L}\p{N}∂^_′]+|√?\([^()]*\))$/u,
  wordPattern: /(?<!\p{L})(?!(?:sin|cos|tan|log|exp|lim)(?!\p{Script=Latin}))\p{Script=Latin}{3}/u,
  // words ("Year 7", "Name:") next to a bar don't make it a fraction, "sin" and "dx" do
  labelPattern:
    /(?<!\p{L})(?!(?:sin|cos|tan|log|ln|exp|lim|d\p{L})(?!\p{L}))[\p{Script=Latin}\p{Script=Cyrillic}]{2}|[:：]$/u,
  operatorPattern: /[=≈<>≤≥+\-−×·÷(√]/,
  dataPattern: /\d{3}|\d[.:]\d/,
  relationPattern: /[=≈<>≤≥+−×÷]/, // unlike "-" and "(", these are rare next to ordinary words
  equationPattern: /[∑∏∫∮√]/,

  // ---- reading order (recursive XY-cut with column validation)
  minGutterRatio: 0.9, // min whitespace gutter width (x body size) for a column split
  minColumnFragments: 3, // each side of a column split needs at least this many fragments
  minColumnWidthShare: 0.6, // ...unless it is a nearly empty column at least 60% as wide as a prose column
  proseFillRatio: 0.7, // a "prose" line fills >= 70% of its column width ...
  proseMinShare: 0.5, // ... for at least half of the lines on that side
  columnMinOverlapRatio: 0.25, // fragments of two columns overlap at least this much, consecutive lines less
  wordyMinWords: 4, // a line with this many words is part of a sentence, not a label
  streamSwitchRatio: 0.25, // content-stream order switching sides <= 25% of lines = column-wise layout
  streamMinSwitches: 3, // ...or at most 3 switches (a shared header row drawn before both columns)
  minSectionGapRatio: 0.9, // horizontal gap (x body size) that may override a column split
  maxXyCutDepth: 64,

  // ---- running headers / footers
  marginBandRatio: 0.1, // top/bottom 10% of the page height
  marginMaxRows: 3, // only the outermost rows of each band are candidates
  repeatMinPages: 2,
  repeatPageRatio: 0.3, // repeated on >= 30% of pages (alternating even/odd headers still qualify)
  marginalMaxSizeRatio: 1.1, // never remove text larger than body text (slide titles)
  pageNumberPattern:
    /^(?:page|p\.|pg\.?|seite|página|pagina|slide)?\s*[-–—(]?\s*(?:#|[ivx]{1,6})\s*[-–—)]?\s*(?:(?:of|\/|de|von)\s*#)?$/i,
  // a number sharing its row with other text (e.g. a slide number next to the last line) is removed only when
  // (number - pageIndex) is the same offset on enough pages
  pageNumberFragmentPattern: /^(?:page\s*|slide\s*)?(\d{1,4})(?:\s*(?:of|\/)\s*\d{1,4})?$/i,

  // ---- paragraphs
  paragraphGapRatio: 1.35, // baseline distance > ratio x typical line spacing = new paragraph
  defaultLineSpacingRatio: 1.2,
  // line spacing is measured on body-size rows (within 10% of body size) 0.8-3 body sizes apart; with fewer than
  // 3 samples it falls back to the 25th percentile of all such distances, then to defaultLineSpacingRatio
  lineSpacingSizeTolerance: 0.1,
  lineSpacingMinRatio: 0.8,
  lineSpacingMaxRatio: 3,
  lineSpacingMinSamples: 3,
  lineSpacingFallbackPercentile: 0.25,
  blockSizeChangeMin: 0.6, // pt; a size change above max(this, ratio x size) starts a new block
  blockSizeChangeRatio: 0.08,
  indentMinRatio: 0.8, // first-line indent >= 0.8 em starts a paragraph
  marginToleranceRatio: 0.35, // "at the left margin" tolerance (em)
  wouldFitSlack: 1.15, // previous line ended although the next word would have fit = paragraph end
  fallbackCharWidthRatio: 0.5, // em; character width of an empty row
  rightEdgeWindow: 4, // rows around a line used to estimate its column's right margin
  rightEdgeToleranceRatio: 1.5, // em; neighbours starting within this distance share the right margin

  // ---- headings
  headingSizeRatio: 1.15, // >= 15% larger than body text
  headingMaxChars: 200,
  headingNumberPattern:
    /^(?:(?:\d+|[A-Z])(?:\.\d+)*\.?|[IVX]+\.?|(?:chapter|section|part|unit|lesson|module)\s+\w+)$/, // "1.2<tab>Title", "A.4<tab>Title"

  headingMaxLines: 3,
  headingLineGapRatio: 1.8, // max baseline distance (x size) between the lines of one heading
  boldHeadingMaxChars: 90,
  boldHeadingGapRatio: 1.05, // a bold line is standalone when the next line is further than this x line spacing
  boldHeadingMinSizeRatio: 0.88, // bold sans headings are often a point smaller than serif body text (11pt Arial vs 12pt Times)
  boldShare: 0.9, // share of bold characters for a "bold line"
  maxHeadingLevel: 6,
  sizeClusterTolerance: 0.6, // pt; sizes closer than this share a heading level
  // levels are made contiguous in reading order (outline stack: a heading is at most one level below its parent);
  // within one typographic rank, deeper section numbers ("2.1" under "2") nest one step further
  sectionNumberPattern: /^(?:\d{1,3}|[A-Z])(?:\.\d{1,3}){0,5}\.?(?=\s)/,
  numberingDepthStep: 0.1,
  // heading styles used only on the first pages (cover: subtitle, authors, date) stop being parents once the body
  // starts (page index >= max(minPages, share x pageCount)); the first heading (document title) stays the root
  frontMatterMinPages: 2,
  frontMatterShare: 0.1,
  // a short label line printed just above a heading ("CHAPTER 3") is merged into it
  headingLabelPattern:
    /^(?:chapter|part|unit|lesson|module|lecture|section|appendix|book|week|topic)\s+(?:\d{1,3}|[ivxlc]{1,6}|[a-z])[.:]?$/i,
  headingLabelMaxGapRatio: 3.5, // label baseline at most 3.5 x heading size above the heading baseline
  headingLabelJoiner: ': ',
  // table-of-contents rows ("3.2 Glycolysis … 12") become one compact list item each (never merged, never headings)
  tocEntryPattern: /\S\s*…\s*(?:\d{1,4}|[ivxlc]{1,6})$/i,

  // ---- lists
  bulletChars: '•◦▪▫■□●○►▶▸▹➢➤➔→✓✔✗❖◆◇◊∙·‣⁃⦿⦾',
  dashBulletChars: '-–—*+', // only bullets when the row starts a block (not mid-paragraph)
  dashBulletTextOffsetRatio: 1.2, // em; item text starts this far right of a dash bullet
  listMarkerMaxChars: 4, // a fragment holding only a list marker ("•", "12.") is at most this long
  orderedMarkerPattern:
    /^(\(?(?:\d{1,3}|[a-z]|(?:i|ii|iii|iv|v|vi|vii|viii|ix|x|xi|xii))[.)])\s+(?=\S)/,
  listIndentToleranceRatio: 0.6, // em
  listIndentMaxTolerance: 8, // pt; slide decks with 24pt+ body text still indent sub-bullets by only ~13pt

  // ---- tables
  tableMinRows: 2,
  tableMinFilledShare: 0.6, // >= 60% of rows must have >= 2 cells
  tableContinuationGapRatio: 1.3, // wrapped cell text joins the row above if closer than this
  tableRowGapRatio: 2.2, // a larger gap (x line spacing) ends the table

  // ---- text cleanup
  dotLeaderPattern: /\s*(?:[.·•∙…]\s?){5,}\s*/g,
  dotLeaderReplacement: ' … ',
  blankLinePattern: /_{5,}/g,
  blankLineReplacement: '___',
  compoundPrefixes: [
    'self',
    'non',
    'well',
    'cross',
    'ex',
    'all',
    'half',
    'full',
    'high',
    'low',
    'long',
    'short',
    'so',
    'twenty',
    'thirty',
    'forty',
    'fifty',
    'sixty',
    'seventy',
    'eighty',
    'ninety',
    'co',
  ],

  // ---- safety
  maxPages: 2000, // TOO_LARGE above this (same bound as PPTX_TO_MARKDOWN.MAX_SLIDES)
  headerSearchBytes: 1024, // like pdf.js: '%PDF-' must appear within the first 1 KB, else WRONG_FORMAT

  // ---- early exits (a PDF that cannot succeed stops before every page is read)
  noTextLeadingPages: 10, // NO_TEXT once the first N pages have no text...
  // ...and neither do N pages sampled evenly from the rest (text-only reads, no font pass: a few ms each). Text that
  // only sits between the samples (under 1/N of the remaining pages, one block) is missed: such a file is a scan
  // anyway and the message asks for OCR.
  noTextSamplePages: 10,
  // OVER_BUDGET: options.tokenBudget, checked after every page with a lower bound (contract.ts)

  // ---- warnings
  warningExampleMaxChars: 60, // quoted example of removed header/footer text
  warningPageListMaxItems: 10,
});

type PdfConfig = typeof PDF_TO_MD_CONFIG;

/** The parts used of the injected pdf.js build (the LEGACY build 'pdfjs-dist/legacy/build/pdf.mjs'). */
export interface PdfjsModule {
  getDocument: typeof getDocument;
  OPS: typeof OPS;
  Util: typeof Util;
}

/**
 * pdfjs = injected legacy build (required: TypeError without it); tokenBudget = workspace tokens left (early
 * OVER_BUDGET); transferBytes = pdf.js may take (detach) the input buffer instead of a copy.
 */
interface PdfOptions extends ConverterRunOptions {
  pdfjs?: PdfjsModule;
  /** where pdf.js fetches its CMap files (character tables) from: absolute URL ending in '/'. pdf.js has no default
   *  address, so without it CJK text comes out empty (an all-CJK PDF fails as NO_TEXT, a mixed one silently loses
   *  that text) */
  cMapUrl?: string;
  transferBytes?: boolean;
}

/* =============================== layout model =============================== */

/** One text item of a page, in the page's canonical frame (dominant text direction left-to-right, top-down). */
interface Run {
  str: string;
  x: number;
  y: number;
  w: number;
  size: number;
  angle: number;
  idx: number;
  rtl: boolean;
  bold: boolean;
  symbolFont: boolean;
  /** a fraction or root written on one line by rebuildFractions() */
  rebuilt: boolean;
  /** the space its numerator and denominator take on the page */
  stack?: { top: number; bottom: number };
}

/** A thin horizontal line on the page: a fraction bar, the top of a root, an underline or a table border. */
interface Bar {
  x0: number;
  x1: number;
  y: number;
  isReadable: boolean;
}

/** The text above or below a bar; y and size are those of its main text, without super/subscripts. */
interface Part {
  runs: Run[];
  y: number;
  size: number;
}

/** A fraction or root on one line, and the runs it was made of. */
interface BuiltRun {
  bar: Bar;
  parts: Run[];
  isCaption: boolean; // a word above or below the bar
  isData: boolean; // years, times, prices or scores
  isSure: boolean;
}

interface PageBox {
  left: number;
  right: number;
  bottom: number;
  top: number;
}

/** What readPage() extracts from one page. */
interface ReadPage {
  pageNumber: number;
  box: PageBox;
  runs: Run[];
  hasEquations: boolean;
}

interface Line {
  runs: Run[];
  y: number;
  anchorSize: number;
  top: number;
  bottom: number;
}

/** A piece of a visual line between large horizontal gaps (a column piece or a table cell). */
interface Fragment {
  text: string;
  x0: number;
  x1: number;
  y: number;
  top: number;
  bottom: number;
  size: number;
  bold: boolean;
  idx: number;
  lineId: number;
  firstRun: Run;
  /** contains a rebuilt fraction or root */
  hasFraction: boolean;
  /** top and bottom, including the numerators and denominators of an equation without words */
  stackTop: number;
  stackBottom: number;
}

interface Bounds {
  x0: number;
  x1: number;
}

type Interval = [number, number];

/** The fragments of one visual line (running header / footer candidates, rows). */
interface LineGroup {
  fragments: Fragment[];
  text: string;
  top: number;
  bottom: number;
  size: number;
}

type MarginalRow = LineGroup & { key: string };

/** A line of one XY-cut leaf (column), in reading order. */
interface Row {
  fragments: Fragment[];
  text: string;
  x0: number;
  x1: number;
  y: number;
  top: number;
  bottom: number;
  size: number;
  bold: boolean;
  bounds: Bounds;
  leafId: number;
  pageNumber: number;
}

interface HeadingBlock {
  type: 'heading';
  level: number;
  text: string;
  lines: number;
  lastRow: Row;
}

interface ParagraphBlock {
  type: 'paragraph';
  text: string;
  lastRow: Row;
}

interface ListBlock {
  type: 'list';
  ordered: boolean;
  label: string;
  level: number;
  text: string;
  textX: number;
  toc?: boolean;
  lastRow: Row;
}

/** Blocks while rows are collected (each keeps `lastRow` for the continuation tests). */
type BuildBlock =
  | HeadingBlock
  | ParagraphBlock
  | ListBlock
  | { type: 'table'; rows: Row[]; lastRow: Row };

/** Blocks after finalizeBlock (tables became a grid or plain lines). */
type PageBlock =
  | HeadingBlock
  | ParagraphBlock
  | ListBlock
  | { type: 'table'; cells: string[][] }
  | { type: 'lines'; lines: string[] };

/** A page during layout: convertPages() fills lines -> fragments -> rows -> blocks, in that order. */
type LayoutPage = ReadPage & {
  lines: Line[];
  fragments: Fragment[];
  rows: Row[];
  blocks: PageBlock[];
};

interface HeadingLevels {
  levelOf: (size: number) => number | null;
  boldLevel: number;
}

/** Layout inputs known from the start (rowsOnPage: the rows of the page being laid out). */
interface BaseContext {
  cfg: PdfConfig;
  bodySize: number;
  rowsOnPage?: Row[];
}

/** convertPages() adds these in order, before any function that reads them runs. */
interface LayoutContext extends BaseContext {
  lineSpacing: number;
  headingLevels: HeadingLevels;
  vocabulary: Set<string>;
}

interface MarginalsRemoved {
  pages: number[];
  example: string | null;
}

/* ============================== public API ============================== */

/**
 * Converts a PDF to Markdown with page markers.
 * @param data PDF bytes (copied unless options.transferBytes: then pdf.js may detach the buffer)
 * @throws {ConversionError} EMPTY | WRONG_FORMAT | ENCRYPTED | CORRUPT | TOO_LARGE | TOO_COMPLEX | NO_TEXT | OVER_BUDGET
 *   | CONVERSION_FAILED
 */
export async function pdfToMarkdown(
  data: Uint8Array | ArrayBuffer,
  options: PdfOptions
): Promise<{ markdown: string; pageCount: number; warnings: string[] }> {
  const cfg = PDF_TO_MD_CONFIG;
  const { pdfjs, cMapUrl, onProgress, transferBytes = false } = options;
  if (!pdfjs?.getDocument) {
    throw new TypeError('pdfToMarkdown: options.pdfjs (the pdfjs-dist legacy build) is required');
  }
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (bytes.length === 0) throw new ConversionError(CODES.EMPTY, 'The file is empty.');
  if (!hasPdfHeader(bytes, cfg.headerSearchBytes)) {
    throw new ConversionError(CODES.WRONG_FORMAT, 'This file is not a PDF.');
  }
  const loadingTask = pdfjs.getDocument({
    ...cfg.loadOptions,
    cMapUrl,
    maxImageSize: cfg.maxImageSizeForFontPass,
    data: transferBytes ? bytes : new Uint8Array(bytes), // pdf.js may transfer (detach) it: copy unless handed over
  });
  let doc: PDFDocumentProxy;
  try {
    doc = await loadingTask.promise;
  } catch (err) {
    await loadingTask.destroy().catch(() => {});
    throw toPdfLoadError(err);
  }
  try {
    if (doc.numPages > cfg.maxPages) {
      throw new ConversionError(
        CODES.TOO_LARGE,
        `The PDF has ${doc.numPages} pages, more than the ${cfg.maxPages} supported.`
      );
    }
    const budget = createBudgetGuard(options);
    const pages: ReadPage[] = [];
    for (let n = 1; n <= doc.numPages; n++) {
      pages.push(await readPageAt(doc, n, pdfjs, cfg));
      onProgress?.({ phase: PHASES.READING, done: n, total: doc.numPages });
      budget.add(pageText(pages[n - 1]));
      if (n === cfg.noTextLeadingPages && n < doc.numPages && pages.every(isTextless)) {
        await assertTextLater(doc, n, cfg);
      }
    }
    onProgress?.({ phase: PHASES.LAYOUT });
    let result;
    try {
      result = convertPages(pages, cfg);
    } catch (err) {
      throw toConversionError(
        err,
        CODES.CONVERSION_FAILED,
        'The PDF could not be converted to Markdown'
      );
    }
    return {
      markdown: result.markdown,
      pageCount: doc.numPages,
      warnings: conversionWarnings(
        result.textlessPages,
        result.marginals,
        result.equationPages,
        doc.numPages,
        cfg
      ),
    };
  } finally {
    await loadingTask.destroy();
  }
}

/** Prototype name, kept exported for export-name parity with the prototype (same result as pdfToMarkdown). */
export const pdfToMarkdownDetailed = pdfToMarkdown;

async function readPageAt(
  doc: PDFDocumentProxy,
  pageNumber: number,
  pdfjs: PdfjsModule,
  cfg: PdfConfig
): Promise<ReadPage> {
  try {
    const page = await doc.getPage(pageNumber);
    const result = await readPage(page, pageNumber, pdfjs, cfg);
    page.cleanup();
    return result;
  } catch (err) {
    throw toConversionError(err, CODES.CORRUPT, `Page ${pageNumber} of the PDF could not be read`);
  }
}

const isTextless = (page: ReadPage) => page.runs.length === 0;
// budget measure: each distinct run text once (fake-bold double strikes are only deduplicated during layout)
const pageText = (page: ReadPage) => [...new Set(page.runs.map((run) => run.str))].join(' ');

/** The first `leadingPages` are textless: NO_TEXT unless a page sampled evenly from the rest has text. */
async function assertTextLater(
  doc: PDFDocumentProxy,
  leadingPages: number,
  cfg: PdfConfig
): Promise<void> {
  for (const pageNumber of samplePageNumbers(leadingPages, doc.numPages, cfg.noTextSamplePages)) {
    try {
      const page = await doc.getPage(pageNumber);
      const { items } = await page.getTextContent();
      page.cleanup();
      if (items.some((item) => (item as Partial<TextItem>).str?.trim())) return;
    } catch (err) {
      throw toConversionError(
        err,
        CODES.CORRUPT,
        `Page ${pageNumber} of the PDF could not be read`
      );
    }
  }
  throw new ConversionError(
    CODES.NO_TEXT,
    `This PDF has no text that can be read (none in its first ${leadingPages} pages or in pages sampled from the rest): it is probably scanned. Run text recognition (OCR) on it and upload it again.`
  );
}

/** `count` distinct page numbers spread evenly over (after, last]. */
export function samplePageNumbers(after: number, last: number, count: number): number[] {
  const step = (last - after) / count;
  return [
    ...new Set(Array.from({ length: count }, (_, k) => after + Math.ceil(step * (k + 1)))),
  ].filter((n) => n > after && n <= last);
}

function conversionWarnings(
  textless: number[],
  marginals: MarginalsRemoved,
  equationPages: number[],
  pageCount: number,
  cfg: PdfConfig
): string[] {
  const warnings: string[] = [];
  if (textless.length) {
    warnings.push(
      `${textless.length} of ${pageCount} page(s) have no extractable text (scanned images are not read): ${formatPageList(textless, cfg.warningPageListMaxItems)}.`
    );
  }
  const { pages, example } = marginals;
  if (pages.length) {
    const quoted = example
      ? `, for example "${truncateExample(example, cfg.warningExampleMaxChars)}"`
      : '';
    warnings.push(
      `Repeated headers/footers and page numbers were left out on ${pages.length} of ${pageCount} page(s)${quoted}.`
    );
  }
  if (equationPages.length) {
    warnings.push(
      `Complex equations may be misread. Compare your study material with the original on page(s) ${formatPageList(equationPages, cfg.warningPageListMaxItems)}.`
    );
  }
  return warnings;
}

const PDF_HEADER = [0x25, 0x50, 0x44, 0x46, 0x2d]; // '%PDF-'
function hasPdfHeader(bytes: Uint8Array, searchBytes: number): boolean {
  const end = Math.min(bytes.length - PDF_HEADER.length, searchBytes);
  for (let i = 0; i <= end; i++) if (PDF_HEADER.every((b, k) => bytes[i + k] === b)) return true;
  return false;
}

const formatPageList = (pages: number[], max: number) =>
  pages.length > max ? `${pages.slice(0, max).join(', ')}, ...` : pages.join(', ');

/* ============================== page reading ============================ */

async function readPage(
  page: PDFPageProxy,
  pageNumber: number,
  pdfjs: PdfjsModule,
  cfg: PdfConfig
): Promise<ReadPage> {
  const textContent = await page.getTextContent();
  const fontNames = await readFontNames(page, textContent.items);
  const rawRuns = toRuns(textContent.items, fontNames, cfg);
  const angle = dominantAngle(rawRuns, cfg);
  const textRuns = rawRuns
    .filter((r) => angleDistance(r.angle, angle) <= cfg.axisToleranceDeg)
    .map((r) => toCanonicalFrame(r, angle));
  const box = canonicalPageBox(page.view, angle);
  // bars are read in the page's own frame, so equations on sideways pages are left alone
  const bars = angle === 0 && textRuns.length ? await readBars(page, pdfjs, cfg) : [];
  const { runs, hasUnread } = rebuildFractions(textRuns, bars, cfg);
  const hasEquations = hasUnread || runs.some((r) => r.rebuilt || cfg.equationPattern.test(r.str));
  return { pageNumber, box, runs, hasEquations };
}

async function readFontNames(
  page: PDFPageProxy,
  items: (TextItem | TextMarkedContent)[]
): Promise<Map<string, string>> {
  const ids = new Set(
    items
      .filter((it): it is TextItem => 'str' in it && Boolean(it.str.trim()))
      .map((it) => it.fontName)
  );
  if (ids.size === 0) return new Map();
  await page.getOperatorList(); // resolves the page fonts into page.commonObjs
  const names = new Map<string, string>();
  for (const id of ids) {
    try {
      if (page.commonObjs.has(id)) names.set(id, String(page.commonObjs.get(id)?.name ?? ''));
    } catch {
      // font failed to load; treat as unknown
    }
  }
  return names;
}

function toRuns(
  items: (TextItem | TextMarkedContent)[],
  fontNames: Map<string, string>,
  cfg: PdfConfig
): Run[] {
  const runs: Run[] = [];
  items.forEach((item, idx) => {
    if (!('str' in item) || !item.str || !item.str.trim()) return; // whitespace items: gaps are re-derived
    const [a, b, c, d, e, f] = item.transform;
    const size = Math.hypot(c, d) || Math.hypot(a, b);
    if (!size || !Number.isFinite(e) || !Number.isFinite(f)) return;
    const fontName = fontNames.get(item.fontName) ?? '';
    const symbolFont = cfg.symbolFontPattern.test(fontName);
    // Wingdings/Symbol bullets usually come out as an unmapped code (e.g. U+0083, U+F0A7)
    const unmappedGlyph = /^[\u0000-\u001F\u007F-\u009F\uE000-\uF8FF]$/u.test(item.str.trim());
    runs.push({
      str:
        unmappedGlyph && (symbolFont || /[\uE000-\uF8FF]/u.test(item.str))
          ? cfg.symbolBulletReplacement
          : item.str,
      x: e,
      y: f,
      w: item.width || 0,
      size,
      angle: (Math.atan2(b, a) * 180) / Math.PI,
      idx,
      rtl: item.dir === 'rtl',
      bold: cfg.boldFontPattern.test(fontName),
      symbolFont,
      rebuilt: false,
    });
  });
  return runs;
}

async function readBars(
  page: PDFPageProxy,
  { OPS, Util }: PdfjsModule,
  cfg: PdfConfig
): Promise<Bar[]> {
  const { fnArray, argsArray } = await page.getOperatorList(); // already loaded by readFontNames
  const bars: Bar[] = [];
  const drawnRoots: number[][] = [];
  const saved: number[][] = [];
  let matrix = [1, 0, 0, 1, 0, 0];
  fnArray.forEach((fn, i) => {
    const args = argsArray[i];
    let shape: ArrayLike<number> | null = null;
    switch (fn) {
      case OPS.save:
        saved.push(matrix);
        break;
      case OPS.paintFormXObjectBegin:
        saved.push(matrix);
        if (args[0]) matrix = Util.transform(matrix, args[0]);
        break;
      case OPS.restore:
      case OPS.paintFormXObjectEnd:
        matrix = saved.pop() ?? matrix;
        break;
      case OPS.transform:
        matrix = Util.transform(matrix, args);
        break;
      case OPS.constructPath:
        if (args[0] !== OPS.endPath) shape = args[2]; // bounding box; endPath draws nothing (clipping)
        break;
      case OPS.paintSolidColorImageMask: // older LaTeX draws its bars as one-pixel images
        shape = [0, 0, 1, 1];
        break;
    }
    if (!shape) return;
    const box = [Infinity, Infinity, -Infinity, -Infinity];
    Util.axialAlignedBoundingBox(shape, matrix, box);
    const [x0, y0, x1, y1] = box;
    const height = y1 - y0;
    const pageWidth = page.view[2] - page.view[0];
    if (
      height > cfg.barMaxHeight &&
      x0 > page.view[0] &&
      x1 - x0 > cfg.drawnRootMinWidthRatio * pageWidth
    )
      drawnRoots.push(box);
    const minWidth = Math.max(cfg.barMinWidth, cfg.barMinWidthRatio * height);
    if (height <= cfg.barMaxHeight && x1 - x0 >= minWidth)
      bars.push({ x0, x1, y: (y0 + y1) / 2, isReadable: true });
  });
  const margin = cfg.drawnRootMargin;
  for (const bar of bars) {
    bar.isReadable = !drawnRoots.some(
      ([x0, y0, , y1]) =>
        x0 > bar.x0 - margin && x0 < bar.x1 && bar.y > y0 - margin && bar.y < y1 + margin
    );
  }
  return bars;
}

/**
 * Writes stacked fractions and roots on one line, so their parts are not read as separate lines. Anything unclear is
 * left as it is: a scrambled formula is easier to notice than a wrong one.
 * Input: "1" above a bar and "2" below it, between "K =" and "mv²"
 * Output: "(1/2)" between "K =" and "mv²"
 */
function rebuildFractions(textRuns: Run[], bars: Bar[], cfg: PdfConfig) {
  if (bars.length > cfg.maxBars) return { runs: textRuns, hasUnread: false };
  let runs = splitAfterRootSigns(textRuns, bars, cfg);
  const roots = findRoots(runs, bars, cfg);
  const built = new Map<Run, BuiltRun>();
  // shortest first: the fractions inside a fraction or root are finished before the outer one. Word draws a root
  // as long as the fraction in it, so between (nearly) equal bars the height decides: the lower one goes first.
  const order = (bar: Bar) => bar.x1 - bar.x0 + bar.y * cfg.barHeightWeight;
  const open = new Set([...bars].sort((a, b) => order(a) - order(b)));
  for (const bar of open) {
    if (!bar.isReadable) continue;
    const root = roots.get(bar);
    const below = findPart(runs, bar, 'below', root, cfg);
    if (!below || (root && !runs.includes(root))) continue;
    const { size } = below;
    let merged: Run;
    let parts: Run[];
    let isCaption = false;
    let isData = false;
    if (root) {
      if (isBesideOpenBar(bar, below.y, bar.y, size, open, roots, cfg)) continue;
      if (!isFilled(bar, [below], cfg) || isCellBorder(bar, bars, cfg)) continue;
      const text = joinPart(below.runs, cfg);
      if (cfg.wordPattern.test(text) && !cfg.operatorPattern.test(text)) continue; // √ used as a tick
      const content = /^\([^()]*\)$/.test(text) ? text : `(${text})`;
      parts = [root, ...below.runs];
      merged = {
        ...root,
        str: root.str.trimEnd() + content,
        w: bar.x1 - root.x,
        y: below.y,
        size: Math.max(size, root.size),
      };
    } else {
      const above = findPart(runs, bar, 'above', undefined, cfg);
      if (!above || isBesideOpenBar(bar, below.y, above.y, size, open, roots, cfg)) continue;
      if (!isFilled(bar, [above, below], cfg) || isCellBorder(bar, bars, cfg)) continue;
      const sizeRatio = above.size / size;
      if (Math.min(sizeRatio, 1 / sizeRatio) < cfg.superscriptSizeRatio) continue; // a name with a smaller caption
      const [upper, lower] = [above, below].map((part) => joinPart(part.runs, cfg));
      // column arithmetic ("+ 46" over a line) or two equations
      if (/^[+×÷]/.test(upper) || (upper.includes('=') && lower.includes('='))) continue;
      isCaption = cfg.wordPattern.test(upper) || cfg.wordPattern.test(lower);
      isData =
        cfg.dataPattern.test(`${upper} ${lower}`) || (/^\d+$/.test(upper) && /^\d+$/.test(lower));
      const wrap = (text: string) => (cfg.plainPartPattern.test(text) ? text : `(${text})`);
      parts = [...above.runs, ...below.runs];
      merged = {
        ...below.runs[0],
        str: `(${wrap(upper)}/${wrap(lower)})`,
        x: bar.x0,
        w: bar.x1 - bar.x0,
        y: bar.y - cfg.fractionAxisRatio * size,
        size,
      };
    }
    merged.idx = Math.min(...parts.map((r) => r.idx));
    merged.bold = parts.every((r) => r.bold);
    merged.rebuilt = true;
    const boxes = parts.map((r) => r.stack ?? runBox(r, cfg));
    merged.stack = {
      top: Math.max(...boxes.map((b) => b.top)),
      bottom: Math.min(...boxes.map((b) => b.bottom)),
    };
    open.delete(bar);
    runs = [...runs.filter((r) => !parts.includes(r)), merged];
    built.set(merged, { bar, parts, isCaption, isData, isSure: root !== undefined });
    if (root || confirmFraction(merged, runs, built, cfg)) {
      runs = lowerExponents(merged, runs, open, cfg);
    }
  }
  return undoUnclear(runs, built, open, cfg);
}

/**
 * Word writes "c = √a" as one run. The top line of the root starts right behind the sign, so it shows where to split.
 * Input: "c = √a" with a line over the "a"
 * Output: "c = √", "a"
 */
function splitAfterRootSigns(runs: Run[], bars: Bar[], cfg: PdfConfig): Run[] {
  return runs.flatMap((run) => {
    const pieces = run.str.split(/(?<=√)(?=\s*\S)/);
    if (pieces.length === 1) return [run];
    const [minDrop] = cfg.rootDropRange;
    const starts = bars
      .filter(
        (b) =>
          b.x0 > run.x &&
          b.x0 < run.x + run.w &&
          b.y > run.y + minDrop * run.size &&
          b.y < run.y + cfg.rootFirstBarMaxRatio * run.size
      )
      .map((b) => b.x0)
      .sort((a, b) => a - b);
    if (starts.length !== pieces.length - 1) return [run];
    const edges = [run.x, ...starts, run.x + run.w];
    return pieces.map((str, i) => ({ ...run, str, x: edges[i], w: edges[i + 1] - edges[i] }));
  });
}

/** Pairs the top line of each root with its √ sign. */
function findRoots(runs: Run[], bars: Bar[], cfg: PdfConfig): Map<Bar, Run> {
  const roots = new Map<Bar, Run>();
  const signs = runs.filter((r) => r.str.trimEnd().endsWith('√'));
  for (const sign of signs) {
    const height = (bar: Bar) => (bar.y - sign.y) / sign.size;
    const touching = bars
      .filter(
        (b) =>
          touchesRootSign(b, sign, cfg) &&
          !signs.some((other) => other.y > sign.y && touchesRootSign(b, other, cfg)) // the root above this one
      )
      .sort((a, b) => a.y - b.y);
    if (!touching.length || height(touching[0]) > cfg.rootFirstBarMaxRatio) continue;
    let top: Bar | null = touching[0];
    // the fraction bar of √(a/b) touches the sign too, below a top line of the same length; other bars with text above
    // or beside them are fractions of the line above. In LaTeX the sign hangs from the top line.
    for (const bar of touching.slice(1)) {
      if (bar.x1 < top.x1 - cfg.barOverhang) break;
      if (runs.some((r) => r !== sign && isBeside(r, bar, sign.size, cfg))) break;
      const isSameLength = bar.x1 < top.x1 + cfg.barOverhang;
      const isLatex = height(top) < cfg.rootHangRatio;
      if (!isSameLength && isLatex) break;
      if (!isSameLength && findPart(runs, bar, 'above', undefined, cfg)) {
        // with text above both bars, either can be the top line
        if (findPart(runs, top, 'above', undefined, cfg)) top = null;
        break;
      }
      top = bar;
    }
    if (top) roots.set(top, sign);
  }
  return roots;
}

const touchesRootSign = (bar: Bar, sign: Run, cfg: PdfConfig) =>
  sign.str.trimEnd().endsWith('√') &&
  Math.abs(textEnd(sign, cfg) - bar.x0) < cfg.rootMaxGap &&
  bar.y > sign.y &&
  bar.y < sign.y + cfg.rootMaxHeightRatio * sign.size;

/** Text next to a bar, on the line the bar belongs to. */
function isBeside(run: Run, bar: Bar, size: number, cfg: PdfConfig): boolean {
  const drop = (bar.y - run.y) / size;
  if (drop < -cfg.fractionSideRiseRatio || drop > cfg.fractionSideDropRatio) return false;
  const center = (run.x + textEnd(run, cfg)) / 2;
  if (center > bar.x0 && center < bar.x1) return false;
  const maxGap = cfg.fractionSideGapRatio * size;
  return Math.abs(bar.x0 - textEnd(run, cfg)) < maxGap || Math.abs(run.x - bar.x1) < maxGap;
}

/**
 * The text right above or below a bar: one line with its super/subscripts. Null when it doesn't fit the bar like the
 * part of a fraction, or like the content of the given root.
 */
function findPart(
  allRuns: Run[],
  bar: Bar,
  side: 'above' | 'below',
  root: Run | undefined,
  cfg: PdfConfig
): Part | null {
  const distance = (r: Run) => (side === 'above' ? r.y - bar.y : bar.y - r.y);
  const near = allRuns.filter(
    (r) =>
      r !== root &&
      distance(r) > 0 &&
      distance(r) < cfg.partSearchRatio * Math.max(r.size, root?.size ?? 0) &&
      r.x < bar.x1 - cfg.barMinOverlap &&
      minTextEnd(r, cfg) > bar.x0 + cfg.barMinOverlap
  );
  const minSize = root ? root.size * cfg.superscriptSizeRatio : 0;
  const [nearest] = near
    .filter((r) => r.rebuilt || r.size >= minSize)
    .sort((a, b) => distance(a) - distance(b));
  if (!nearest) return null;

  const isScript = (r: Run, text: Run) =>
    r.size < text.size * cfg.superscriptSizeRatio &&
    r.y - text.y < cfg.stackedScriptRatio * text.size &&
    text.y - r.y < cfg.subscriptMaxDropRatio * text.size &&
    !cfg.equationPattern.test(r.str) &&
    !isScriptOfOtherLine(r, text.y, allRuns, cfg);
  // a superscript or subscript can be closer to the bar than the text it belongs to
  const main = near.find((r) => isScript(nearest, r) && isTouching(nearest, r, cfg)) ?? nearest;
  const { y, size } = main;
  let [minDistance, maxDistance] = cfg.numeratorRiseRange;
  if (side === 'below') [minDistance, maxDistance] = cfg.denominatorDropRange;
  if (root) [minDistance, maxDistance] = cfg.rootDropRange;
  else if (main.rebuilt && /^[^(]*√/.test(main.str)) maxDistance = cfg.rootDropRange[1];
  if (distance(main) < minDistance * size || distance(main) > maxDistance * size) return null;

  const runs = near
    .filter((r) => isScript(r, main) || Math.abs(r.y - y) < cfg.baselineToleranceRatio * size)
    .sort((a, b) => a.x - b.x);
  if (near.some((r) => !runs.includes(r) && distance(r) < distance(main))) return null;
  if (!runs.some((r) => /[\p{L}\p{N}]/u.test(r.str))) return null; // a piece of a tall bracket
  for (const [i, r] of runs.entries()) {
    if (r.rtl) return null;
    if (r.x < bar.x0 - cfg.barOverhang) return null;
    if (minTextEnd(r, cfg) > bar.x1 + cfg.barOverhang) return null;
    if (i > 0 && r.x - textEnd(runs[i - 1], cfg) > cfg.stackedMaxGapRatio * size) return null;
  }
  return { runs, y, size };
}

/** Where the text of a run ends at least: pdf.js stretches a run that ends with a space up to the next text. */
function minTextEnd(run: Run, cfg: PdfConfig): number {
  const stretch = /\s$/.test(run.str) ? cfg.maxStretchedSpaceRatio * run.size : 0;
  return run.x + run.w - stretch;
}

/** Where the text of a run ends, estimated from its length when pdf.js stretched it. */
function textEnd(run: Run, cfg: PdfConfig): number {
  const width = [...run.str.trimEnd()].length * cfg.fallbackCharWidthRatio * run.size;
  return Math.min(run.x + run.w, Math.max(run.x + width, minTextEnd(run, cfg)));
}

/** One run ends where the other starts. */
function isTouching(a: Run, b: Run, cfg: PdfConfig): boolean {
  const maxGap = cfg.scriptTouchRatio * Math.max(a.size, b.size);
  return Math.abs(b.x - textEnd(a, cfg)) < maxGap || Math.abs(a.x - textEnd(b, cfg)) < maxGap;
}

/** A subscript of the line above can be as close as an exponent: it belongs to the text it touches. */
const isScriptOfOtherLine = (script: Run, y: number, runs: Run[], cfg: PdfConfig) =>
  runs.some(
    (r) =>
      script.size < r.size * cfg.superscriptSizeRatio &&
      Math.abs(r.y - y) > cfg.baselineToleranceRatio * r.size &&
      Math.abs(r.y - script.y) < Math.abs(y - script.y) &&
      r.y - script.y < cfg.subscriptMaxDropRatio * r.size &&
      /[\p{L}\p{N}]/u.test(r.str) &&
      isTouching(script, r, cfg)
  );

/** The bar of a fraction or root is as long as its widest part, with every part centred on it. */
function isFilled(bar: Bar, parts: Part[], cfg: PdfConfig): boolean {
  let widest = 0;
  for (const { runs, size } of parts) {
    const x0 = Math.min(...runs.map((r) => r.x));
    const x1 = Math.max(...runs.map((r) => textEnd(r, cfg)));
    const offset = Math.abs((x0 + x1) / 2 - (bar.x0 + bar.x1) / 2);
    if (offset > cfg.fractionCenterRatio * size) return false;
    widest = Math.max(widest, x1 - x0 + cfg.fractionMaxSlackRatio * size);
  }
  return widest >= bar.x1 - bar.x0;
}

/** Another bar right next to the parts: an inner fraction or root that couldn't be read, or a table border. */
function isBesideOpenBar(
  bar: Bar,
  lowerY: number,
  upperY: number,
  size: number,
  open: Set<Bar>,
  roots: Map<Bar, Run>,
  cfg: PdfConfig
): boolean {
  const width = bar.x1 - bar.x0;
  const upperLimit = upperY === bar.y ? bar.y : upperY + cfg.looseBarRiseRatio * size;
  return [...open].some((b) => {
    if (b === bar || b.x0 >= bar.x1 || b.x1 <= bar.x0) return false;
    if (b.y < lowerY - cfg.looseBarDropRatio * size || b.y > upperLimit) return false;
    if (b.x1 - b.x0 > width + cfg.barMinOverlap) return false; // the outer fraction or root
    const isOwnRoot = roots.has(b) && b.y > bar.y && b.x1 - b.x0 > width - cfg.barMinOverlap;
    return !isOwnRoot;
  });
}

/** The borders of neighbouring table cells touch; fractions next to each other don't. */
const isCellBorder = (bar: Bar, bars: Bar[], cfg: PdfConfig) =>
  bars.some(
    (b) =>
      b !== bar &&
      Math.abs(b.y - bar.y) < cfg.cellBorderMaxGap &&
      (Math.abs(b.x0 - bar.x1) <= cfg.cellBorderMaxGap ||
        Math.abs(b.x1 - bar.x0) <= cfg.cellBorderMaxGap)
  );

/**
 * A fraction has a formula or a line of text beside it, or is an exponent. Without that it can be an underlined
 * title, a subtotal or a table border. Moves a confirmed fraction to the baseline of its line.
 */
function confirmFraction(
  fraction: Run,
  runs: Run[],
  built: Map<Run, BuiltRun>,
  cfg: PdfConfig
): boolean {
  const own = built.get(fraction)!;
  const { bar } = own;
  const { size } = fraction;
  let side: Run | undefined;
  for (const r of runs) {
    if (r === fraction || built.get(r)?.isSure === false || (side && r.size <= side.size)) continue;
    if (!isBeside(r, bar, size, cfg)) continue;
    const isInline = size < r.size * cfg.superscriptSizeRatio; // "about ½ of", smaller than its line
    const words = r.str.trim().split(/\s+/);
    const word = r.x < bar.x0 ? words[words.length - 1] : words[0];
    const gap = r.x < bar.x0 ? bar.x0 - textEnd(r, cfg) : r.x - bar.x1;
    const isFactor =
      !cfg.labelPattern.test(r.str.trim()) && (!own.isData || gap < cfg.dataSideGapRatio * size);
    const isMath = own.isCaption
      ? cfg.relationPattern.test(word)
      : cfg.operatorPattern.test(word) || isFactor;
    if (isInline || isMath) side = r;
  }
  const base = runs.find((r) => {
    const rise = (bar.y - r.y) / r.size;
    const maxRise = /[)\]]$/.test(r.str.trimEnd())
      ? cfg.bracketExponentMaxRiseRatio
      : cfg.exponentMaxRiseRatio;
    return (
      !r.rebuilt &&
      !r.str.trimEnd().endsWith('√') &&
      size < r.size * cfg.superscriptSizeRatio &&
      rise > cfg.exponentRaiseRatio &&
      rise < maxRise &&
      Math.abs(bar.x0 - textEnd(r, cfg)) < cfg.scriptTouchRatio * r.size
    );
  });
  if (base && (!side || side.size < base.size * cfg.superscriptSizeRatio)) {
    fraction.y = base.y + cfg.exponentRaiseRatio * base.size;
  } else if (side && side.size >= size) {
    fraction.y = side.y;
    fraction.size = side.size;
  }
  own.isSure = Boolean(side || base);
  return own.isSure;
}

/**
 * The exponent of (1 + r/n)ⁿ is as high as the fraction, too far up to be read as part of the line: moves it down to
 * where a normal exponent is.
 */
function lowerExponents(fraction: Run, runs: Run[], open: Set<Bar>, cfg: PdfConfig): Run[] {
  const result = [...runs];
  const byX = [...runs].sort((a, b) => a.x - b.x);
  for (const bracket of byX) {
    const { y, size } = bracket;
    if (bracket.rebuilt || !/[)\]]$/.test(bracket.str.trimEnd())) continue;
    if (bracket.x < fraction.x + fraction.w - cfg.barOverhang) continue;
    if (Math.abs(bracket.y - fraction.y) > cfg.baselineToleranceRatio * size) continue;
    let end = textEnd(bracket, cfg);
    let exponentY: number | undefined;
    for (const r of byX) {
      const rise = (r.y - y) / size;
      if (r.size >= size * cfg.superscriptSizeRatio) continue;
      if (rise < cfg.exponentRaiseRatio || rise > cfg.bracketExponentMaxRiseRatio) continue;
      if (Math.abs(r.x - end) > cfg.scriptTouchRatio * size) continue;
      if (isScriptOfOtherLine(r, y, runs, cfg)) continue;
      const isInOpenFraction = [...open].some(
        (b) =>
          b.x0 > bracket.x && b.x0 < textEnd(r, cfg) && b.x1 > r.x && Math.abs(b.y - r.y) < size
      );
      if (isInOpenFraction) continue;
      if (Math.abs(r.y - (exponentY ?? r.y)) > cfg.baselineToleranceRatio * size) continue;
      const isHanging = runs.some(
        (b) =>
          /[)\]|]$/.test(b.str.trimEnd()) &&
          b.y > r.y &&
          (b.y - r.y) / b.size < cfg.hangingSubscriptRatio * rise &&
          isTouching(r, b, cfg)
      );
      if (isHanging) continue;
      exponentY ??= r.y;
      result[runs.indexOf(r)] = { ...r, y: y + cfg.exponentRaiseRatio * size };
      end = textEnd(r, cfg);
    }
  }
  return result;
}

/** Puts back the original runs of unconfirmed fractions, and of equations of which only a part could be read. */
function undoUnclear(
  runs: Run[],
  built: Map<Run, BuiltRun>,
  open: Set<Bar>,
  cfg: PdfConfig
): { runs: Run[]; hasUnread: boolean } {
  // a fraction can be confirmed by the one next to it: (1/2)(q/r)
  let unsure = runs.filter((r) => built.get(r)?.isSure === false);
  let count: number;
  do {
    count = unsure.length;
    unsure = unsure.filter((r) => !confirmFraction(r, runs, built, cfg));
  } while (unsure.length < count);

  const [minRise, maxRise] = cfg.numeratorRiseRange;
  const [minDrop, maxDrop] = cfg.denominatorDropRange;
  const unsureBars = unsure.map((r) => built.get(r)!.bar);
  const unreadBars = [...open, ...unsureBars].filter((bar) => {
    if (isCellBorder(bar, [...open], cfg)) return false;
    const near = runs.filter((r) => r.x + r.w / 2 > bar.x0 && r.x + r.w / 2 < bar.x1);
    const rise = (r: Run) => (r.y - bar.y) / r.size;
    return (
      near.some((r) => rise(r) > minRise && rise(r) < maxRise) &&
      near.some((r) => -rise(r) > minDrop && -rise(r) < maxDrop)
    );
  });
  const hasUnread = unreadBars.some((bar) =>
    runs.some((r) => /^=|=$/.test(r.str.trim()) && isBeside(r, bar, r.size, cfg))
  );
  const unreadRoots = [...open].filter((b) => runs.some((r) => touchesRootSign(b, r, cfg)));
  const originals = (r: Run): Run[] => built.get(r)?.parts.flatMap(originals) ?? [r];
  const clearRuns = runs.flatMap((r) => {
    const own = built.get(r);
    if (!own) return [r];
    const distance = (b: Bar) => Math.abs(b.y - own.bar.y) / r.size;
    const covers = (b: Bar) => b.x0 <= own.bar.x0 && b.x1 >= own.bar.x1;
    const isPartOfUnread =
      unreadBars.some((b) => distance(b) < (covers(b) ? maxDrop : cfg.baselineToleranceRatio)) ||
      unreadRoots.some((b) => covers(b) && distance(b) < cfg.rootDropRange[1]);
    return own.isSure && !isPartOfUnread ? [r] : originals(r);
  });
  return { runs: clearRuns, hasUnread };
}

const joinPart = (runs: Run[], cfg: PdfConfig) =>
  cleanFragmentText(joinRuns(dedupeRuns(runs, cfg), cfg), cfg);

function dominantAngle(runs: Run[], cfg: PdfConfig): number {
  const votes = new Map<number, number>();
  for (const r of runs) {
    const snapped = snapAngle(r.angle);
    if (angleDistance(r.angle, snapped) > cfg.axisToleranceDeg) continue;
    votes.set(snapped, (votes.get(snapped) ?? 0) + r.str.length);
  }
  let best = 0;
  let bestVotes = -1;
  for (const [angle, v] of votes) {
    if (v > bestVotes) [best, bestVotes] = [angle, v];
  }
  return best;
}

const snapAngle = (deg: number) => (((Math.round(deg / 90) * 90) % 360) + 360) % 360;
const angleDistance = (a: number, b: number) => Math.abs(((((a - b) % 360) + 540) % 360) - 180);

/** Rotates coordinates so that the dominant text direction reads left-to-right, top-down. */
function toCanonicalFrame<T extends { x: number; y: number }>(run: T, angleDeg: number): T {
  if (angleDeg === 0) return run;
  const t = (angleDeg * Math.PI) / 180;
  const [cos, sin] = [Math.cos(t), Math.sin(t)];
  return { ...run, x: run.x * cos + run.y * sin, y: -run.x * sin + run.y * cos };
}

function canonicalPageBox(view: number[], angleDeg: number): PageBox {
  const [x0, y0, x1, y1] = view;
  const corners = [
    [x0, y0],
    [x0, y1],
    [x1, y0],
    [x1, y1],
  ].map(([x, y]) => toCanonicalFrame({ x, y }, angleDeg));
  const xs = corners.map((p) => p.x);
  const ys = corners.map((p) => p.y);
  return {
    left: Math.min(...xs),
    right: Math.max(...xs),
    bottom: Math.min(...ys),
    top: Math.max(...ys),
  };
}

/* ========================== document conversion ========================= */

function convertPages(readPages: ReadPage[], cfg: PdfConfig) {
  // the passes below fill the layout fields in order (lines -> fragments -> rows -> blocks)
  const pages = readPages as LayoutPage[];
  const bodySize = estimateBodySize(pages, cfg);
  const base: BaseContext = { cfg, bodySize };
  for (const p of pages) {
    p.lines = buildLines(p.runs, cfg);
    p.fragments = p.lines.flatMap((line, lineId) => splitLineIntoFragments(line, lineId, cfg));
  }
  const marginals = removeRunningHeadersAndFooters(pages, base);
  for (const p of pages) p.rows = orderIntoRows(p.fragments, p, base);
  const ctx: LayoutContext = {
    ...base,
    lineSpacing: estimateLineSpacing(pages, bodySize, cfg),
    headingLevels: assignHeadingLevels(pages, base),
    vocabulary: buildVocabulary(pages),
  };
  for (const p of pages) p.blocks = buildBlocks(p.rows, { ...ctx, rowsOnPage: p.rows });
  joinHyphenationAcrossPages(pages, ctx);
  normalizeHeadingLevels(pages, cfg);
  const markdown = pages.map((p) => renderPage(p)).join('\n\n') + '\n';
  const textlessPages = pages.filter(isTextless).map((p) => p.pageNumber);
  const equationPages = pages.filter((p) => p.hasEquations).map((p) => p.pageNumber);
  return { markdown, textlessPages, marginals, equationPages };
}

function estimateBodySize(pages: ReadPage[], cfg: PdfConfig): number {
  const hist = new Map<number, number>();
  for (const p of pages) for (const r of p.runs) addCount(hist, roundHalf(r.size), r.str.length);
  return argMax(hist) ?? cfg.defaultBodySize;
}

/* -------------------------------- lines -------------------------------- */

/**
 * Groups runs into visual lines by baseline (page-wide, so columns with offset baselines must not chain
 * through each other's boxes); smaller super/subscript runs join the larger text they overlap.
 * Returns lines with runs sorted by x.
 */
function buildLines(runs: Run[], cfg: PdfConfig): Line[] {
  const sorted = [...runs].sort((a, b) => b.y - a.y || a.x - b.x);
  const lines: Line[] = [];
  for (const run of sorted) {
    let target: Line | null = null;
    let bestDy = Infinity;
    for (let i = lines.length - 1; i >= 0 && i >= lines.length - cfg.lineSearchWindow; i--) {
      const dy = Math.abs(run.y - lines[i].y);
      if (dy < bestDy && fitsLine(run, lines[i], cfg)) {
        target = lines[i];
        bestDy = dy;
      }
    }
    if (!target) lines.push({ runs: [run], ...lineAnchor(run, cfg) });
    else {
      target.runs.push(run);
      if (run.size > target.anchorSize) Object.assign(target, lineAnchor(run, cfg));
    }
  }
  for (const line of lines)
    line.runs = dedupeRuns(
      line.runs.sort((a, b) => a.x - b.x),
      cfg
    );
  return lines.sort((a, b) => b.top - a.top);
}

const runBox = (run: Run, cfg: PdfConfig) => ({
  top: run.y + run.size * cfg.ascentRatio,
  bottom: run.y - run.size * cfg.descentRatio,
});
const lineAnchor = (run: Run, cfg: PdfConfig) => ({
  y: run.y,
  anchorSize: run.size,
  ...runBox(run, cfg),
});

/** Same baseline (within tolerance), or a clearly smaller super/subscript overlapping the line's main text. */
function fitsLine(run: Run, line: Line, cfg: PdfConfig): boolean {
  const small = Math.min(run.size, line.anchorSize);
  const big = Math.max(run.size, line.anchorSize);
  if (Math.abs(run.y - line.y) <= cfg.baselineToleranceRatio * small) return true;
  if (small >= big * cfg.superscriptSizeRatio) return false;
  const box = runBox(run, cfg);
  const overlap = Math.min(box.top, line.top) - Math.max(box.bottom, line.bottom);
  return overlap / (small * (cfg.ascentRatio + cfg.descentRatio)) >= cfg.lineOverlapRatio;
}

/** Removes fake-bold double strikes (same text re-drawn at a tiny offset) and marks them bold. */
function dedupeRuns(runs: Run[], cfg: PdfConfig): Run[] {
  const out: Run[] = [];
  for (const run of runs) {
    const twin = out.find(
      (o) =>
        o.str === run.str &&
        Math.abs(o.x - run.x) < run.size * cfg.duplicateRunRatio &&
        Math.abs(o.y - run.y) < run.size * cfg.duplicateRunRatio
    );
    if (twin) twin.bold = true;
    else out.push(run);
  }
  return out;
}

/** Splits a visual line at large horizontal gaps into fragments (column pieces / table cells). */
function splitLineIntoFragments(line: Line, lineId: number, cfg: PdfConfig): Fragment[] {
  const groups: Run[][] = [];
  let current: Run[] = [];
  for (const run of line.runs) {
    const prev = current[current.length - 1];
    const ratio =
      prev && Math.abs(run.idx - prev.idx) > cfg.streamJumpItems
        ? cfg.streamJumpGapRatio
        : cfg.fragmentGapRatio;
    if (prev && run.x - (prev.x + prev.w) > ratio * Math.max(prev.size, run.size)) {
      groups.push(current);
      current = [];
    }
    current.push(run);
  }
  if (current.length) groups.push(current);
  return groups.map((runs) => makeFragment(runs, lineId, cfg));
}

function makeFragment(runs: Run[], lineId: number, cfg: PdfConfig): Fragment {
  let anchor = runs[0];
  let boldChars = 0;
  let rtlChars = 0;
  for (const r of runs) {
    if (r.str.length * r.size > anchor.str.length * anchor.size) anchor = r;
    if (r.bold) boldChars += r.str.length;
    if (r.rtl) rtlChars += r.str.length;
  }
  const chars = sumChars(runs);
  const ordered = rtlChars > chars / 2 ? [...runs].reverse() : runs;
  const text = cleanFragmentText(joinRuns(ordered, cfg), cfg);
  const boxes = [runBox(anchor, cfg)];
  if (!cfg.wordPattern.test(text)) boxes.push(...runs.flatMap((r) => r.stack ?? []));
  // a run-in heading ("**Masked LM** Assuming ...") ends with regular text: not a bold line
  const lastWordRun = [...ordered].reverse().find((r) => /\p{L}/u.test(r.str));
  return {
    text,
    x0: Math.min(...runs.map((r) => r.x)),
    x1: Math.max(...runs.map((r) => r.x + r.w)),
    y: anchor.y,
    top: anchor.y + anchor.size * cfg.ascentRatio,
    bottom: anchor.y - anchor.size * cfg.descentRatio,
    size: dominantSize(runs),
    bold: chars > 0 && boldChars / chars >= cfg.boldShare && (!lastWordRun || lastWordRun.bold),
    idx: Math.min(...runs.map((r) => r.idx)),
    lineId,
    firstRun: ordered[0],
    hasFraction: runs.some((r) => r.rebuilt),
    stackTop: Math.max(...boxes.map((b) => b.top)),
    stackBottom: Math.min(...boxes.map((b) => b.bottom)),
  };
}

function joinRuns(runs: Run[], cfg: PdfConfig): string {
  let text = '';
  let prev: Run | null = null;
  let prevKind: ScriptKind | null = null;
  let script = ''; // the script being collected: "2n+1" can arrive as several runs
  let beforeScript = '';
  // the text a script belongs to: the last regular run, or the largest one when the script comes first (¹⁴C)
  let base = runs[0];
  for (const run of runs) if (run.size > base.size) base = run;

  for (const run of runs) {
    const found = scriptKind(run, base, cfg);
    let str = found ? compactScript(run.str) : run.str;
    let space = '';
    if (prev) {
      const gap = run.rtl ? prev.x - (run.x + run.w) : run.x - (prev.x + prev.w);
      const minGap = found ? cfg.scriptGapRatio : cfg.spaceGapRatio;
      const needsSpace =
        !/\s$/.test(text) &&
        !/^\s/.test(str) &&
        gap > minGap * Math.min(prev.size, run.size) &&
        !(
          cfg.noSpaceBeforePattern.test(str) &&
          gap < cfg.punctuationGapRatio * Math.max(prev.size, run.size)
        );
      const isLink = run.rebuilt && text.endsWith(']') && str.startsWith('('); // [A](1/2)
      if (needsSpace || isLink) space = ' ';
      // "2 1/4" is a mixed number, 3(20/4) and 2.5(1/4) are products
      const [, upper, lower] = /^\((\d+)\/(\d+)\)$/.exec(str) ?? [];
      if (run.rebuilt && !space && /(?<![\d.,])\d+$/.test(text) && Number(upper) < Number(lower)) {
        str = ` ${upper}/${lower}`;
      }
    }
    const isDetached = space !== '' || /^$|\s$/.test(text);
    const isLabel =
      isDetached &&
      !run.rebuilt &&
      (found === 'sub' ||
        run.size < cfg.detachedScriptMinSizeRatio * base.size ||
        str.length > cfg.detachedSuperscriptMaxChars);
    if (found && !isLabel) {
      if (found !== prevKind || space) {
        beforeScript = text + space;
        script = '';
      }
      script += str;
      const isDot = /^[·⋅]+$/.test(script); // a bullet or a radical (HO·), "2·3" is an exponent
      text = beforeScript + (isDot ? script : scriptMarkdown(script, found, beforeScript));
      prevKind = found;
    } else {
      text += space + str;
      prevKind = null;
      base = run;
    }
    prev = run;
  }
  return text;
}

/** "n − 1" -> "n−1" */
const compactScript = (text: string) => text.trim().replace(/\s*([+\-\u2212×=,])\s*/g, '$1');

/** Super/subscript = smaller than the text it belongs to, and raised or lowered. */
function scriptKind(run: Run, base: Run, cfg: PdfConfig): ScriptKind | null {
  const sizeRatio = run.size / base.size;
  if (sizeRatio >= cfg.superscriptSizeRatio || sizeRatio < cfg.scriptMinSizeRatio) return null;
  if (!run.rebuilt && !cfg.scriptPattern.test(compactScript(run.str))) return null;
  const raise = (run.y - base.y) / base.size;
  if (raise > cfg.superscriptRaiseRatio) return 'sup';
  return raise < -cfg.subscriptDropRatio ? 'sub' : null;
}

/** PDF-specific text repairs inside one fragment (generic unicode/whitespace is left to the normalizer). */
function cleanFragmentText(text: string, cfg: PdfConfig): string {
  return collapseLetterSpacing(text, cfg)
    .replace(cfg.dotLeaderPattern, cfg.dotLeaderReplacement)
    .replace(cfg.blankLinePattern, cfg.blankLineReplacement)
    .replace(/[\uE000-\uF8FF]/g, (ch, offset) => (offset === 0 ? ch : '')) // symbol-font glyphs (kept only as bullets)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '') // unmapped glyphs come out as control chars
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/** "C H A P T E R" -> "CHAPTER" (tracked capitals); never touches spaced lowercase/Greek/CJK letters. */
function collapseLetterSpacing(text: string, cfg: PdfConfig): string {
  const n = cfg.letterSpacedMinLetters - 1;
  const pattern = new RegExp(
    `(?<![\\p{L}\\p{N}])[A-ZÀ-ÖØ-Þ](?: [A-ZÀ-ÖØ-Þ]){${n},}(?![\\p{L}\\p{N}])`,
    'gu'
  );
  return text.replace(pattern, (m) => m.replace(/ /g, ''));
}

/* ------------------------ running headers / footers --------------------- */

/**
 * Removes running headers/footers and page numbers.
 * @returns pages that lost text, the most repeated removed line that has letters (for the warning)
 */
function removeRunningHeadersAndFooters(pages: LayoutPage[], ctx: BaseContext): MarginalsRemoved {
  const { cfg, bodySize } = ctx;
  const candidatesByPage = pages.map((p) => marginalRows(p, cfg));
  const pagesByKey = new Map<string, Set<number>>();
  candidatesByPage.forEach((rows, i) => {
    for (const key of new Set(rows.map((r) => r.key))) addToSet(pagesByKey, key, i);
  });
  const minPages = Math.max(cfg.repeatMinPages, Math.ceil(cfg.repeatPageRatio * pages.length));
  const pageNumberFragments = consistentPageNumberFragments(pages, candidatesByPage, minPages, cfg);
  const removedPages: number[] = [];
  const removedTexts = new Map<string, { text: string; count: number }>();
  pages.forEach((p, i) => {
    const drop = new Set(pageNumberFragments[i]);
    for (const row of candidatesByPage[i]) {
      const repeated = (pagesByKey.get(row.key)?.size ?? 0) >= minPages;
      const smallEnough = row.size <= bodySize * cfg.marginalMaxSizeRatio;
      if (smallEnough && (repeated || cfg.pageNumberPattern.test(row.key))) {
        row.fragments.forEach((f) => drop.add(f));
        if (/\p{L}/u.test(row.text) && !cfg.pageNumberPattern.test(row.key)) {
          const seen = removedTexts.get(row.key) ?? { text: row.text, count: 0 };
          removedTexts.set(row.key, { ...seen, count: seen.count + 1 });
        }
      }
    }
    if (drop.size) removedPages.push(p.pageNumber);
    p.fragments = p.fragments.filter((f) => !drop.has(f));
  });
  const example = [...removedTexts.values()].sort((a, b) => b.count - a.count)[0]?.text ?? null;
  return { pages: removedPages, example };
}

/**
 * Page numbers that share a marginal row with other text (first or last fragment of the row). Only removed
 * when (number - page index) is the same offset on enough pages, so numeric table cells survive.
 */
function consistentPageNumberFragments(
  pages: LayoutPage[],
  candidatesByPage: MarginalRow[][],
  minPages: number,
  cfg: PdfConfig
): Fragment[][] {
  const found: { i: number; f: Fragment; offset: number }[] = [];
  candidatesByPage.forEach((rows, i) => {
    for (const row of rows) {
      if (row.fragments.length < 2) continue; // single-fragment rows are handled by the row rules
      for (const f of new Set([row.fragments[0], row.fragments[row.fragments.length - 1]])) {
        const m = cfg.pageNumberFragmentPattern.exec(f.text);
        if (m) found.push({ i, f, offset: Number(m[1]) - pages[i].pageNumber });
      }
    }
  });
  const pagesByOffset = new Map<number, Set<number>>();
  for (const n of found) addToSet(pagesByOffset, n.offset, n.i);
  const result: Fragment[][] = pages.map(() => []);
  const best = [...pagesByOffset].sort((a, b) => b[1].size - a[1].size)[0];
  if (!best || best[1].size < minPages) return result;
  for (const n of found) if (n.offset === best[0]) result[n.i].push(n.f);
  return result;
}

/** Outermost rows of the top and bottom bands, with digit-insensitive keys. */
function marginalRows(page: LayoutPage, cfg: PdfConfig): MarginalRow[] {
  const band = (page.box.top - page.box.bottom) * cfg.marginBandRatio;
  const rows = groupFragmentsByLine(page.fragments);
  const top = rows.filter((r) => r.top >= page.box.top - band).slice(0, cfg.marginMaxRows);
  const bottom = rows.filter((r) => r.bottom <= page.box.bottom + band).slice(-cfg.marginMaxRows);
  return [...new Set([...top, ...bottom])].map((r) => ({ ...r, key: marginalKey(r.text) }));
}

function groupFragmentsByLine(fragments: Fragment[]): LineGroup[] {
  const byLine = new Map<number, Fragment[]>();
  for (const f of fragments) addToList(byLine, f.lineId, f);
  return [...byLine.values()]
    .map((fs) => ({
      fragments: fs,
      text: fs.map((f) => f.text).join(' '),
      top: Math.max(...fs.map((f) => f.top)),
      bottom: Math.min(...fs.map((f) => f.bottom)),
      size: Math.max(...fs.map((f) => f.size)),
    }))
    .sort((a, b) => b.top - a.top);
}

const marginalKey = (text: string) =>
  text
    .normalize('NFKC') // ¹² -> 12
    .toLowerCase()
    .replace(/\d+/g, '#')
    .replace(/\b[ivx]{1,6}\b(?=\s*$)/g, '#') // roman page numbers at the end
    .replace(/\s+/g, ' ')
    .trim();

/* ----------------------------- reading order ---------------------------- */

/** One XY-cut leaf: the fragments of a column (or section) and its horizontal bounds. */
interface Leaf {
  fragments: Fragment[];
  bounds: Bounds;
}

/** Orders fragments (XY-cut with column validation) and groups them into rows with column bounds. */
function orderIntoRows(fragments: Fragment[], page: ReadPage, ctx: BaseContext): Row[] {
  if (fragments.length === 0) return [];
  const bounds = extent(fragments);
  const leaves = xyCut(fragments, bounds, ctx, 0);
  const rows: Row[] = [];
  leaves.forEach(({ fragments: fs, bounds: b }, leafId) => {
    for (const row of groupFragmentsByLine(fs)) {
      const ordered = [...row.fragments].sort((a, c) => a.x0 - c.x0);
      rows.push({
        fragments: ordered,
        text: ordered.map((f) => f.text).join(' '),
        x0: ordered[0].x0,
        x1: ordered[ordered.length - 1].x1,
        y: ordered[0].y,
        top: row.top,
        bottom: row.bottom,
        size: dominantFragmentSize(ordered),
        bold: ordered.every((f) => f.bold),
        bounds: b,
        leafId,
        pageNumber: page.pageNumber,
      });
    }
  });
  return rows;
}

function xyCut(fragments: Fragment[], bounds: Bounds, ctx: BaseContext, depth: number): Leaf[] {
  if (fragments.length <= 1 || depth > ctx.cfg.maxXyCutDepth) return [{ fragments, bounds }];
  const vertical = findColumnSplit(fragments, ctx);
  const horizontal = findWidestHorizontalGap(fragments);
  const minSectionGap = ctx.cfg.minSectionGapRatio * ctx.bodySize;
  const recurse = (parts: Fragment[][], partBounds: Bounds[]) =>
    parts.flatMap((part, i) => xyCut(part, partBounds[i], ctx, depth + 1));
  if (vertical && horizontal && horizontal.gap >= minSectionGap) {
    // a table sitting above/below the columns must not be torn apart by the column gutter
    const tableAcrossGutter = [horizontal.above, horizontal.below].some(
      (part) =>
        !isValidColumnSplit(...sides(part, vertical.gutter), ctx) &&
        looksTabular(part, vertical.gutter)
    );
    if (tableAcrossGutter) return recurse([horizontal.above, horizontal.below], [bounds, bounds]);
  }
  if (vertical) {
    return recurse(
      [vertical.left, vertical.right],
      [extent(vertical.left), extent(vertical.right)]
    );
  }
  if (horizontal) return recurse([horizontal.above, horizontal.below], [bounds, bounds]);
  return [{ fragments, bounds }];
}

function findColumnSplit(fragments: Fragment[], ctx: BaseContext) {
  const minGutter = ctx.cfg.minGutterRatio * ctx.bodySize;
  const gaps = coverageGaps(fragments.map((f): Interval => [f.x0, f.x1])).filter(
    (g) => g[1] - g[0] >= minGutter
  );
  gaps.sort((a, b) => b[1] - b[0] - (a[1] - a[0]));
  for (const gutter of gaps) {
    const [left, right] = sides(fragments, gutter);
    if (isValidColumnSplit(left, right, ctx)) return { gutter, left, right };
  }
  return null;
}

const sides = (fragments: Fragment[], gutter: Interval): [Fragment[], Fragment[]] => [
  fragments.filter((f) => f.x1 <= gutter[0] + 0.01),
  fragments.filter((f) => f.x0 >= gutter[1] - 0.01),
];

/**
 * Columns need enough lines per side and either prose on both sides or a column-wise content stream.
 * With fractions, prose means sentences and the columns must stand side by side.
 * A nearly empty column (e.g. the last lines of a paper) is accepted next to a prose column of similar width.
 */
function isValidColumnSplit(left: Fragment[], right: Fragment[], ctx: BaseContext): boolean {
  const { cfg } = ctx;
  if (!left.length || !right.length) return false;
  const hasFraction = [...left, ...right].some((f) => f.hasFraction);
  // columns of text stand side by side; labels with centred equations under them don't
  const isSideBySide = left.some((l) =>
    right.some(
      (r) =>
        Math.min(l.top, r.top) - Math.max(l.bottom, r.bottom) >
        cfg.columnMinOverlapRatio * Math.min(l.size, r.size)
    )
  );
  if (hasFraction && !isSideBySide) return false;
  if (left.length >= cfg.minColumnFragments && right.length >= cfg.minColumnFragments) {
    // short equations next to labels or reasons fill their column like prose does
    const isText = (side: Fragment[]) => isProse(side, cfg) && (!hasFraction || isWordy(side, cfg));
    return (isText(left) && isText(right)) || isStreamColumnWise(left, right, cfg);
  }
  const [big, small] = left.length >= right.length ? [left, right] : [right, left];
  const widthOf = (fs: Fragment[]) => extent(fs).x1 - extent(fs).x0;
  return (
    big.length >= cfg.minColumnFragments &&
    isProse(big, cfg) &&
    widthOf(small) >= cfg.minColumnWidthShare * widthOf(big) &&
    isStreamColumnWise(left, right, cfg)
  );
}

/** At least two rows with fragments on both sides of the gutter (a table spanning the columns). */
function looksTabular(fragments: Fragment[], gutter: Interval): boolean {
  const rows = new Map<number, number>();
  for (const f of fragments) {
    let side = 3;
    if (f.x1 <= gutter[0] + 0.01) side = 1;
    else if (f.x0 >= gutter[1] - 0.01) side = 2;
    rows.set(f.lineId, (rows.get(f.lineId) ?? 0) | side);
  }
  return [...rows.values()].filter((mask) => mask === 3).length >= 2;
}

/** At least half of the lines look like sentences, not like labels or equations. */
function isWordy(fragments: Fragment[], cfg: PdfConfig): boolean {
  const words = (f: Fragment) => f.text.match(/\p{L}{2,}/gu)?.length ?? 0;
  return fragments.filter((f) => words(f) >= cfg.wordyMinWords).length * 2 >= fragments.length;
}

function isProse(fragments: Fragment[], cfg: PdfConfig): boolean {
  const { x0, x1 } = extent(fragments);
  const width = x1 - x0;
  const full = fragments.filter((f) => f.x1 - f.x0 >= cfg.proseFillRatio * width).length;
  return full / fragments.length >= cfg.proseMinShare;
}

function isStreamColumnWise(left: Fragment[], right: Fragment[], cfg: PdfConfig): boolean {
  const labelled = [...left.map((f) => [f.idx, 0]), ...right.map((f) => [f.idx, 1])].sort(
    (a, b) => a[0] - b[0]
  );
  let switches = 0;
  for (let i = 1; i < labelled.length; i++) if (labelled[i][1] !== labelled[i - 1][1]) switches++;
  return (
    switches <=
    Math.max(
      cfg.streamMinSwitches,
      Math.floor(cfg.streamSwitchRatio * Math.min(left.length, right.length))
    )
  );
}

function findWidestHorizontalGap(fragments: Fragment[]) {
  // y grows upwards: project [bottom, top]
  const gaps = coverageGaps(fragments.map((f): Interval => [f.stackBottom, f.stackTop]));
  if (gaps.length === 0) return null;
  let widest = gaps[0];
  for (const g of gaps) if (g[1] - g[0] > widest[1] - widest[0]) widest = g;
  const [lo, hi] = widest;
  return {
    gap: hi - lo,
    above: fragments.filter((f) => f.stackBottom >= hi - 0.01),
    below: fragments.filter((f) => f.stackTop <= lo + 0.01),
  };
}

/** Empty intervals between the union of [start, end] intervals (inside their overall range). */
function coverageGaps(intervals: Interval[]): Interval[] {
  const sorted = intervals.filter(([s, e]) => e > s).sort((a, b) => a[0] - b[0]);
  const gaps: Interval[] = [];
  let reach = -Infinity;
  for (const [s, e] of sorted) {
    if (reach !== -Infinity && s > reach) gaps.push([reach, s]);
    reach = Math.max(reach, e);
  }
  return gaps;
}

/* ------------------------------- statistics ----------------------------- */

/**
 * Typical baseline distance of body text. Learned from "true wraps" (the upper line is full, so the
 * pair is inside one paragraph); falls back to a low percentile of all body-text distances.
 */
function estimateLineSpacing(pages: LayoutPage[], bodySize: number, cfg: PdfConfig): number {
  const wraps: number[] = [];
  const all: number[] = [];
  for (const p of pages) {
    const ctx: BaseContext = { cfg, bodySize, rowsOnPage: p.rows };
    for (let i = 1; i < p.rows.length; i++) {
      const [a, b] = [p.rows[i - 1], p.rows[i]];
      if (a.bounds !== b.bounds || a.fragments.length > 1 || b.fragments.length > 1) continue;
      if (
        Math.abs(a.size - bodySize) > bodySize * cfg.lineSpacingSizeTolerance ||
        Math.abs(b.size - bodySize) > bodySize * cfg.lineSpacingSizeTolerance
      ) {
        continue;
      }
      const dy = a.y - b.y;
      if (dy < bodySize * cfg.lineSpacingMinRatio || dy > bodySize * cfg.lineSpacingMaxRatio) {
        continue;
      }
      all.push(dy);
      if (!previousLineEndedEarly(a, b, ctx)) wraps.push(dy);
    }
  }
  if (wraps.length >= cfg.lineSpacingMinSamples) return median(wraps);
  if (all.length >= cfg.lineSpacingMinSamples) {
    return percentile(all, cfg.lineSpacingFallbackPercentile);
  }
  return bodySize * cfg.defaultLineSpacingRatio;
}

const lineSpacingFor = (size: number, ctx: LayoutContext) =>
  size * (ctx.lineSpacing / ctx.bodySize);

function assignHeadingLevels(pages: LayoutPage[], ctx: BaseContext): HeadingLevels {
  const sizes: number[] = [];
  for (const p of pages)
    for (const row of p.rows) if (isHeadingBySize(row, ctx)) sizes.push(row.size);
  const clusters = clusterSizes(sizes, ctx.cfg.sizeClusterTolerance); // descending
  // raw typographic ranks (1 = largest); turned into contiguous levels by normalizeHeadingLevels()
  const levelOf = (size: number) => {
    const i = clusters.findIndex((c) => Math.abs(c - size) <= ctx.cfg.sizeClusterTolerance);
    return i < 0 ? null : i + 1;
  };
  const boldLevel = clusters.length + 1;
  return { levelOf, boldLevel };
}

/**
 * Outline normalization in reading order: a heading's level is its depth in a stack of open headings ordered
 * by rank, so levels never skip (h1 -> h4 becomes h1 -> h2). Deeper section numbers ("2.1" vs "2") rank lower
 * within the same typographic style.
 */
function normalizeHeadingLevels(pages: LayoutPage[], cfg: PdfConfig): void {
  const bodyStart = Math.max(
    cfg.frontMatterMinPages,
    Math.ceil(cfg.frontMatterShare * pages.length)
  );
  const lastPageOfStyle = new Map<number, number>();
  pages.forEach((p, i) => {
    for (const b of p.blocks) if (b.type === 'heading') lastPageOfStyle.set(b.level, i);
  });
  // every style on the stack is a heading level recorded above
  const isFrontMatterStyle = (style: number) => lastPageOfStyle.get(style)! < bodyStart;
  const stack: { style: number; rank: number; level: number }[] = [];
  pages.forEach((p, i) => {
    for (const block of p.blocks) {
      if (block.type !== 'heading') continue;
      const style = block.level;
      const rank = style + numberingDepth(block.text, cfg) * cfg.numberingDepthStep;
      if (i >= bodyStart) {
        for (let k = stack.length - 1; k >= 1; k--) {
          if (isFrontMatterStyle(stack[k].style)) stack.splice(k, 1);
        }
      }
      while (stack.length && stack[stack.length - 1].rank >= rank) stack.pop();
      const level = Math.min(
        (stack.length ? stack[stack.length - 1].level : 0) + 1,
        cfg.maxHeadingLevel
      );
      stack.push({ style, rank, level });
      block.level = level;
    }
  });
}

const numberingDepth = (text: string, cfg: PdfConfig) => {
  const m = cfg.sectionNumberPattern.exec(text);
  return m ? m[0].replace(/\.$/, '').split('.').length - 1 : 0;
};

function clusterSizes(sizes: number[], tolerance: number): number[] {
  const sorted = [...new Set(sizes.map(roundHalf))].sort((a, b) => b - a);
  const clusters: number[] = [];
  for (const s of sorted) {
    if (!clusters.length || clusters[clusters.length - 1] - s > tolerance) clusters.push(s);
  }
  return clusters;
}

function buildVocabulary(pages: LayoutPage[]): Set<string> {
  const vocab = new Set<string>();
  for (const p of pages) {
    for (const row of p.rows) {
      for (const w of row.text.toLowerCase().match(/[\p{L}]+(?:-[\p{L}]+)*/gu) ?? []) vocab.add(w);
    }
  }
  return vocab;
}

/* -------------------------------- blocks -------------------------------- */

function isHeadingBySize(row: Row, ctx: BaseContext): boolean {
  const { cfg, bodySize } = ctx;
  return (
    (row.fragments.length === 1 ||
      (row.fragments.length === 2 && cfg.headingNumberPattern.test(row.fragments[0].text))) &&
    row.fragments.every((f) => f.size >= bodySize * cfg.headingSizeRatio) &&
    row.size >= bodySize * cfg.headingSizeRatio &&
    row.text.length <= cfg.headingMaxChars &&
    countLetters(row.text) >= 2
  );
}

/**
 * Turns ordered rows into blocks: heading | paragraph | list | table.
 * Each block keeps `lastRow` so the next row can be tested for continuation.
 */
function buildBlocks(rows: Row[], ctx: LayoutContext): PageBlock[] {
  const blocks: BuildBlock[] = [];
  const listStack: number[] = []; // marker x positions of open list levels
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const prevRow = rows[i - 1];
    const nextRow = rows[i + 1];
    const current = blocks[blocks.length - 1];
    if (prevRow && prevRow.bounds !== row.bounds) listStack.length = 0; // list indentation is per column
    const startsBlock =
      !prevRow || !current || isBlockBoundary(prevRow, row, nextRow, current, ctx);

    if (isTocEntry(row, ctx)) {
      const level = listLevel(listStack, row.x0, ctx);
      blocks.push({
        type: 'list',
        ordered: false,
        label: '-',
        level,
        text: row.text,
        textX: row.x0,
        toc: true,
        lastRow: row,
      });
      continue;
    }

    const headingLevel = headingLevelFor(row, prevRow, nextRow, startsBlock, current, ctx);
    if (headingLevel) {
      const continues =
        current?.type === 'heading' &&
        current.level === headingLevel &&
        !startsBlock &&
        current.lines < ctx.cfg.headingMaxLines;
      if (continues) {
        current.text = joinLines(current.text, row.text, ctx);
        current.lines++;
        current.lastRow = row;
      } else if (isHeadingLabel(current, row, headingLevel, ctx)) {
        const label = current.text;
        const joiner = /[.:]$/.test(label) ? ' ' : ctx.cfg.headingLabelJoiner;
        blocks[blocks.length - 1] = {
          type: 'heading',
          level: headingLevel,
          text: `${label}${joiner}${row.text}`,
          lines: 1,
          lastRow: row,
        };
      } else {
        blocks.push({
          type: 'heading',
          level: headingLevel,
          text: row.text,
          lines: 1,
          lastRow: row,
        });
      }
      listStack.length = 0;
      continue;
    }

    if (isTableRow(row, current, prevRow, ctx)) {
      // a current block means an earlier row, so prevRow exists here
      if (current?.type === 'table' && !startsBlockForTable(prevRow!, row, ctx)) {
        current.rows.push(row);
        current.lastRow = row;
      } else {
        blocks.push({ type: 'table', rows: [row], lastRow: row });
      }
      listStack.length = 0;
      continue;
    }

    const marker = listMarker(row, startsBlock, current, ctx);
    if (marker) {
      const level = listLevel(listStack, row.x0, ctx);
      blocks.push({
        type: 'list',
        ordered: marker.ordered,
        label: marker.label,
        level,
        text: marker.text,
        textX: marker.textX,
        lastRow: row,
      });
      continue;
    }

    if (
      current?.type === 'list' &&
      !current.toc &&
      !startsBlock &&
      row.x0 >= current.textX - em(row, ctx) * ctx.cfg.listIndentToleranceRatio
    ) {
      current.text = joinLines(current.text, row.text, ctx);
      current.lastRow = row;
      continue;
    }
    if (current?.type === 'paragraph' && !startsBlock) {
      current.text = joinLines(current.text, row.text, ctx);
      current.lastRow = row;
      continue;
    }
    listStack.length = 0;
    blocks.push({ type: 'paragraph', text: row.text, lastRow: row });
  }
  return blocks.map(finalizeBlock(ctx)).filter((block): block is PageBlock => block !== null);
}

const em = (row: Row, ctx: BaseContext) => row.size || ctx.bodySize;

/** True when `row` cannot continue the block that ends with `prev`. */
function isBlockBoundary(
  prev: Row,
  row: Row,
  next: Row | undefined,
  current: BuildBlock,
  ctx: LayoutContext
): boolean {
  const { cfg } = ctx;
  if (current.type === 'heading' || current.type === 'table') {
    return !(current.type === 'heading' && isSameHeadingStyle(prev, row, ctx));
  }
  const sizeChange = Math.max(cfg.blockSizeChangeMin, prev.size * cfg.blockSizeChangeRatio);
  if (Math.abs(row.size - prev.size) > sizeChange) return true;
  if (
    row.bold !== prev.bold &&
    (row.text.length < cfg.boldHeadingMaxChars || prev.text.length < cfg.boldHeadingMaxChars)
  ) {
    // bold standalone lines are evaluated as headings separately
    if (row.bold || prev.bold) return true;
  }
  const sameColumn = prev.bounds === row.bounds || prev.leafId === row.leafId;
  if (sameColumn) {
    const dy = prev.y - row.y;
    if (dy < 0 || dy > lineSpacingFor(prev.size, ctx) * cfg.paragraphGapRatio) return true;
  }
  if (endsWithHyphen(prev.text)) return false;
  const margin = row.bounds.x0;
  const tol = em(row, ctx) * cfg.marginToleranceRatio;
  const prevAtMargin = prev.x0 - margin <= tol;
  const rowIndented = row.x0 - margin >= em(row, ctx) * cfg.indentMinRatio;
  const nextBackAtMargin = !next || next.bounds !== row.bounds || next.x0 - margin <= tol;
  if (current.type === 'paragraph' && prevAtMargin && rowIndented && nextBackAtMargin) return true;
  if (
    current.type === 'paragraph' &&
    prev.x0 - margin > tol &&
    row.x0 < prev.x0 - tol &&
    !nextBackAtMargin
  ) {
    return true;
  }
  return previousLineEndedEarly(prev, row, ctx);
}

/** Classic "would the next word have fit?" test (works for justified and ragged-right text). */
function previousLineEndedEarly(prev: Row, row: Row, ctx: BaseContext): boolean {
  // smallest unit the typesetter could have moved up: the first word (or its part up to a hyphen);
  // in Chinese/Japanese any single character can wrap
  const firstWord = CJK_START.test(row.text)
    ? row.text[0]
    : (/^[^\s-]*-?/.exec(row.text)?.[0] ?? '');
  const rowWidth = row.x1 - row.x0;
  const charWidth = row.text.length
    ? rowWidth / row.text.length
    : em(row, ctx) * ctx.cfg.fallbackCharWidthRatio;
  const needed = (firstWord.length + 1) * charWidth * ctx.cfg.wouldFitSlack;
  return rightEdgeNear(prev, ctx) - prev.x1 > needed;
}

/** Right margin of the column around `row`: widest line among neighbours starting at the same x. */
function rightEdgeNear(row: Row, ctx: BaseContext): number {
  const rows = ctx.rowsOnPage ?? [];
  const i = rows.indexOf(row);
  if (i < 0) return row.bounds.x1;
  const tol = em(row, ctx) * ctx.cfg.rightEdgeToleranceRatio;
  let edge = row.x1;
  for (
    let j = Math.max(0, i - ctx.cfg.rightEdgeWindow);
    j <= Math.min(rows.length - 1, i + ctx.cfg.rightEdgeWindow);
    j++
  ) {
    const r = rows[j];
    if (r.bounds === row.bounds && Math.abs(r.x0 - row.x0) <= tol && r.fragments.length === 1) {
      edge = Math.max(edge, r.x1);
    }
  }
  return Math.min(edge, row.bounds.x1);
}

function isSameHeadingStyle(prev: Row, row: Row, ctx: BaseContext): boolean {
  return (
    Math.abs(prev.size - row.size) <= ctx.cfg.sizeClusterTolerance &&
    prev.bold === row.bold &&
    prev.y - row.y <= row.size * ctx.cfg.headingLineGapRatio &&
    prev.y - row.y > 0
  );
}

function headingLevelFor(
  row: Row,
  prev: Row | undefined,
  next: Row | undefined,
  startsBlock: boolean,
  current: BuildBlock | undefined,
  ctx: LayoutContext
): number | null {
  const { cfg } = ctx;
  const first = row.fragments[0];
  if (listMarkerFromText(row.text, cfg) || isBulletChar(row.text[0], first.firstRun, cfg)) {
    return null; // list items
  }
  if (continuesListItem(row, current, startsBlock, ctx)) return null; // wrapped line of large slide bullets
  if (isHeadingBySize(row, ctx)) return ctx.headingLevels.levelOf(row.size);
  // "1<wide gap>Purpose": a bold section number may sit in its own fragment
  const numbered = row.fragments.length === 2 && cfg.headingNumberPattern.test(first.text);
  if (
    !row.bold ||
    !startsBlock ||
    (row.fragments.length > 1 && !numbered) ||
    row.size < ctx.bodySize * cfg.boldHeadingMinSizeRatio
  ) {
    return null;
  }
  const standaloneAfter =
    !next ||
    next.bold !== row.bold ||
    next.y > row.y ||
    row.y - next.y > lineSpacingFor(row.size, ctx) * cfg.boldHeadingGapRatio ||
    previousLineEndedEarly(row, next, ctx);
  const looksLikeTitle =
    row.text.length <= cfg.boldHeadingMaxChars &&
    !/[.,;]$/.test(row.text) &&
    countLetters(row.text) >= 2;
  return standaloneAfter && looksLikeTitle ? ctx.headingLevels.boldLevel : null;
}

const isTocEntry = (row: Row, ctx: BaseContext) =>
  ctx.cfg.tocEntryPattern.test(row.text) && countLetters(row.text) >= 2;

/** Wrapped line of an open list item (same size, aligned with the item text): never a heading. */
function continuesListItem(
  row: Row,
  current: BuildBlock | undefined,
  startsBlock: boolean,
  ctx: BaseContext
): boolean {
  if (current?.type !== 'list' || current.toc || startsBlock) return false;
  return (
    Math.abs(row.size - current.lastRow.size) <= ctx.cfg.sizeClusterTolerance &&
    row.x0 >= current.textX - em(row, ctx) * ctx.cfg.listIndentToleranceRatio
  );
}

/** "CHAPTER 3" printed just above the title: a one-line paragraph, or a one-line heading not bigger than the title. */
function isHeadingLabel(
  block: BuildBlock | undefined,
  row: Row,
  headingLevel: number,
  ctx: BaseContext
): block is HeadingBlock | ParagraphBlock {
  if (block?.type !== 'paragraph' && block?.type !== 'heading') return false;
  const label = block.lastRow;
  if (block.text !== label.text || !ctx.cfg.headingLabelPattern.test(label.text)) return false;
  if (block.type === 'heading' && block.level < headingLevel) return false;
  return (
    label.bounds === row.bounds &&
    label.y > row.y &&
    label.y - row.y <= row.size * ctx.cfg.headingLabelMaxGapRatio
  );
}

/** Multi-fragment rows are table rows; a single fragment inside a table column continues the table. */
function isTableRow(
  row: Row,
  current: BuildBlock | undefined,
  prev: Row | undefined,
  ctx: LayoutContext
): boolean {
  if (isBulletChar(row.text[0], row.fragments[0].firstRun, ctx.cfg)) return false; // "• Final      45%" is a list item
  if (row.fragments.length > 1) return !isListMarkerOnly(row.fragments[0], ctx);
  // a current block means an earlier row, so prev exists from here on
  if (current?.type !== 'table' || startsBlockForTable(prev!, row, ctx)) return false;
  const columns = coverageColumns(current.rows.flatMap((r) => r.fragments));
  const inside = columns.some(([s, e]) => row.x0 >= s - em(row, ctx) && row.x1 <= e + em(row, ctx));
  return (
    columns.length >= 2 &&
    inside &&
    prev!.y - row.y <= lineSpacingFor(row.size, ctx) * ctx.cfg.tableContinuationGapRatio
  );
}

function startsBlockForTable(prev: Row, row: Row, ctx: LayoutContext): boolean {
  const dy = prev.y - row.y;
  return dy < 0 || dy > lineSpacingFor(prev.size, ctx) * ctx.cfg.tableRowGapRatio;
}

function isListMarkerOnly(fragment: Fragment, ctx: BaseContext): boolean {
  return (
    fragment.text.length <= ctx.cfg.listMarkerMaxChars &&
    (isBulletChar(fragment.text, fragment.firstRun, ctx.cfg) ||
      /^\(?\d{1,3}[.)]$/.test(fragment.text))
  );
}

function listMarker(
  row: Row,
  startsBlock: boolean,
  current: BuildBlock | undefined,
  ctx: BaseContext
): { ordered: boolean; label: string; text: string; textX: number } | null {
  const { cfg } = ctx;
  const text = row.text;
  const first = row.fragments[0].firstRun;
  const bulletChar = text[0];
  if (isBulletChar(bulletChar, first, cfg) && text.length > 1) {
    const rest = text.slice(1).trimStart();
    return {
      ordered: false,
      label: '-',
      text: rest,
      textX: row.x0 + (row.x1 - row.x0) * ((text.length - rest.length) / text.length),
    };
  }
  const continuingList = current?.type === 'list';
  if (!startsBlock && !continuingList) return null;
  if (cfg.dashBulletChars.includes(bulletChar) && /^.\s+\S/u.test(text)) {
    const rest = text.slice(1).trimStart();
    const textX = row.x0 + em(row, ctx) * cfg.dashBulletTextOffsetRatio;
    return { ordered: false, label: '-', text: rest, textX };
  }
  const m = listMarkerFromText(text, cfg);
  if (!m) return null;
  const rest = text.slice(m[0].length);
  const numeric = /^\(?(\d{1,3})([.)])$/.exec(m[1]);
  return {
    ordered: Boolean(numeric),
    label: numeric ? `${numeric[1]}${numeric[2]}` : m[1],
    text: rest,
    textX: row.x0 + (row.x1 - row.x0) * (m[0].length / text.length),
  };
}

const listMarkerFromText = (text: string, cfg: PdfConfig) => cfg.orderedMarkerPattern.exec(text);

function isBulletChar(ch: string | undefined, firstRun: Run | undefined, cfg: PdfConfig): boolean {
  if (!ch) return false;
  if (cfg.bulletChars.includes(ch)) return true;
  if (/[\uE000-\uF8FF]/.test(ch)) return true; // private-use glyph from a symbol font
  return Boolean(firstRun?.symbolFont && firstRun.str.trim().length === 1);
}

/** Nesting level from the marker x position (stack of open marker positions). */
function listLevel(stack: number[], x: number, ctx: BaseContext): number {
  const tol = Math.min(
    ctx.bodySize * ctx.cfg.listIndentToleranceRatio,
    ctx.cfg.listIndentMaxTolerance
  );
  while (stack.length && x < stack[stack.length - 1] - tol) stack.pop();
  if (!stack.length || x > stack[stack.length - 1] + tol) stack.push(x);
  else stack[stack.length - 1] = Math.min(stack[stack.length - 1], x);
  return stack.length - 1;
}

/* ------------------------------- text joins ----------------------------- */

const endsWithHyphen = (text: string) => /[\p{L}][-\u00AD\u2010]$/u.test(text);

/** Joins two wrapped lines, removing typesetting hyphens but keeping real compounds. */
function joinLines(a: string, b: string, ctx: LayoutContext): string {
  if (!a) return b;
  if (!b) return a;
  const hyphenated = /([\p{L}]+)([-\u00AD\u2010])$/u.exec(a);
  if (hyphenated) {
    const [, head, hyphen] = hyphenated;
    const tail = /^[\p{L}]+/u.exec(b)?.[0];
    if (hyphen === '\u00AD') return a.slice(0, -1) + b;
    if (tail && /^\p{Ll}/u.test(tail) && !keepsHyphen(head, tail, ctx)) return a.slice(0, -1) + b;
    return a + b;
  }
  if (/[–—/]$/.test(a) && !/\s[–—/]$/.test(a)) return a + b;
  if (CJK_END.test(a) && CJK_START.test(b)) return a + b; // no spaces between wrapped CJK lines
  return `${a} ${b}`;
}

function keepsHyphen(head: string, tail: string, ctx: LayoutContext): boolean {
  const h = head.toLowerCase();
  const t = tail.toLowerCase();
  if (ctx.vocabulary.has(`${h}-${t}`)) return true;
  if (ctx.vocabulary.has(h + t)) return false;
  return ctx.cfg.compoundPrefixes.includes(h);
}

/** Moves the tail of a word hyphenated across a page break to the earlier page. */
function joinHyphenationAcrossPages(pages: LayoutPage[], ctx: LayoutContext): void {
  for (let i = 0; i + 1 < pages.length; i++) {
    const last = pages[i].blocks[pages[i].blocks.length - 1];
    const first = pages[i + 1].blocks[0];
    if (
      !last ||
      !first ||
      first.type !== 'paragraph' ||
      (last.type !== 'paragraph' && last.type !== 'list')
    ) {
      continue;
    }
    const m = /([\p{L}]+)-$/u.exec(last.text);
    const tail = /^(\p{Ll}[\p{L}]*)([^\s]*)\s*/u.exec(first.text);
    if (!m || !tail || keepsHyphen(m[1], tail[1], ctx)) continue;
    last.text = last.text.slice(0, -1) + tail[1] + tail[2];
    first.text = first.text.slice(tail[0].length);
    if (!first.text) pages[i + 1].blocks.shift();
  }
}

/* ------------------------------- finalize ------------------------------- */

const finalizeBlock =
  (ctx: LayoutContext) =>
  (block: BuildBlock): PageBlock | null => {
    if (block.type === 'table') return finalizeTable(block, ctx);
    const text = block.text.replace(/\s+/g, ' ').trim();
    return text ? { ...block, text } : null;
  };

/** Converts multi-fragment rows into a GFM grid when unambiguous; otherwise plain lines. */
function finalizeTable(block: { rows: Row[] }, ctx: LayoutContext): PageBlock {
  const columns = coverageColumns(block.rows.flatMap((r) => r.fragments));
  const rows: { cells: string[]; y: number }[] = [];
  for (const row of block.rows) {
    const cells = columns.map(() => '');
    for (const f of row.fragments) {
      const c = columns.findIndex(([s, e]) => (f.x0 + f.x1) / 2 >= s && (f.x0 + f.x1) / 2 <= e);
      cells[c] = cells[c] ? `${cells[c]} ${f.text}` : f.text;
    }
    const prev = rows[rows.length - 1];
    const isContinuation =
      prev &&
      !cells[0] &&
      row.y > prev.y - lineSpacingFor(row.size, ctx) * ctx.cfg.tableContinuationGapRatio;
    if (isContinuation) {
      cells.forEach((c, i) => {
        if (c) prev.cells[i] = prev.cells[i] ? `${prev.cells[i]} ${c}` : c;
      });
      prev.y = row.y;
    } else {
      rows.push({ cells, y: row.y });
    }
  }
  const grid = rows.map((g) => g.cells);
  const filled = grid.filter((cells) => cells.filter(Boolean).length >= 2).length;
  const isGrid =
    columns.length >= 2 &&
    grid.length >= ctx.cfg.tableMinRows &&
    filled / grid.length >= ctx.cfg.tableMinFilledShare;
  if (isGrid) return { type: 'table', cells: grid };
  return { type: 'lines', lines: grid.map((cells) => cells.filter(Boolean).join(' ')) };
}

function coverageColumns(fragments: Fragment[]): Interval[] {
  const spans = fragments.map((f): Interval => [f.x0, f.x1]).sort((a, b) => a[0] - b[0]);
  const columns: Interval[] = [];
  for (const [s, e] of spans) {
    const last = columns[columns.length - 1];
    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
    else columns.push([s, e]);
  }
  return columns;
}

/* -------------------------------- render -------------------------------- */

function renderPage(page: LayoutPage): string {
  const body = renderBlocks(page.blocks);
  const marker = formatPageMarker(page.pageNumber);
  return body ? `${marker}\n\n${body}` : marker;
}

function renderBlocks(blocks: PageBlock[]): string {
  const out: string[] = [];
  let listBuffer: ListBlock[] = [];
  const flushList = () => {
    if (listBuffer.length) out.push(renderList(listBuffer));
    listBuffer = [];
  };
  for (const block of blocks) {
    if (block.type === 'list') {
      listBuffer.push(block);
      continue;
    }
    flushList();
    if (block.type === 'heading') {
      out.push(`${'#'.repeat(block.level)} ${escapeHeadingText(block.text)}`);
    } else if (block.type === 'paragraph') out.push(escapeBlockStart(block.text));
    else if (block.type === 'table') out.push(renderTable(block.cells));
    else if (block.type === 'lines') out.push(...block.lines.map(escapeBlockStart));
  }
  flushList();
  return out.join('\n\n');
}

/** Tight list; child indentation follows the parent's marker width (CommonMark rule). */
function renderList(items: ListBlock[]): string {
  const childIndent: number[] = []; // childIndent[level] = indentation for items nested under that level
  const lines: string[] = [];
  for (const item of items) {
    const level = Math.min(item.level, childIndent.length);
    const indent = level === 0 ? 0 : childIndent[level - 1];
    const marker = item.ordered ? item.label : '-';
    const text = item.ordered || item.label === '-' ? item.text : `${item.label} ${item.text}`;
    childIndent[level] = indent + marker.length + 1;
    childIndent.length = level + 1;
    lines.push(`${' '.repeat(indent)}${marker} ${escapeBlockStart(text)}`);
  }
  return lines.join('\n');
}

function renderTable(rows: string[][]): string {
  const width = Math.max(...rows.map((r) => r.length));
  const line = (cells: string[]) =>
    `| ${Array.from({ length: width }, (_, i) => escapeCell(cells[i] ?? '')).join(' | ')} |`;
  return [
    line(rows[0]),
    `|${Array(width).fill('---').join('|')}|`,
    ...rows.slice(1).map(line),
  ].join('\n');
}

const escapeCell = (text: string) =>
  escapeInline(text).replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();

/** Keeps text from turning into raw HTML / entity references (same rule as the PPTX converter). */
const escapeInline = (text: string) =>
  text.replace(/<(?=[A-Za-z/!?])/g, '\\<').replace(/&(?=#?[A-Za-z0-9]+;)/g, '\\&');

/** Inline escapes plus what would change block structure at the start of a block. */
function escapeBlockStart(text: string): string {
  return escapeInline(text)
    .replace(/^(#{1,6})(?=\s|$)/, '\\$1')
    .replace(/^([-+*])(?=\s)/, '\\$1')
    .replace(/^(\d{1,9})([.)])(?=\s|$)/, '$1\\$2')
    .replace(/^>/, '\\>')
    .replace(/^(`{3,}|~{3,})/, '\\$1')
    .replace(/^([-*_])(\s*\1){2,}\s*$/, '\\$&')
    .replace(/^(=+|-+)$/, '\\$1');
}

const escapeHeadingText = (text: string) =>
  escapeInline(text).replace(/\s#+$/, (m) => m.replace(/#/g, '\\#'));

/* -------------------------------- helpers ------------------------------- */

/** pdf.js load failures -> typed ConversionError (pdf.js reports by exception name). */
function toPdfLoadError(err: unknown): ConversionError {
  const name = (err as { name?: unknown } | null)?.name ?? '';
  if (name === 'PasswordException') {
    return new ConversionError(
      CODES.ENCRYPTED,
      'This PDF is password-protected. Remove the password and upload it again.',
      { cause: err }
    );
  }
  if (name === 'InvalidPDFException') {
    // the '%PDF-' header was found (checked before loading), so the file is a damaged or incomplete PDF
    return new ConversionError(CODES.CORRUPT, 'This PDF is damaged or incomplete.', { cause: err });
  }
  return toConversionError(err, CODES.CORRUPT, 'The PDF could not be read');
}

function extent(fragments: Fragment[]): Bounds {
  return {
    x0: Math.min(...fragments.map((f) => f.x0)),
    x1: Math.max(...fragments.map((f) => f.x1)),
  };
}

/** Most common rounded size (by characters) of a fragment's runs (never empty). */
function dominantSize(runs: Run[]): number {
  const hist = new Map<number, number>();
  for (const r of runs) addCount(hist, roundHalf(r.size), r.str.length);
  return argMax(hist)!;
}

/** Most common size (by characters) of a row's fragments (never empty). */
function dominantFragmentSize(fragments: Fragment[]): number {
  const hist = new Map<number, number>();
  for (const f of fragments) addCount(hist, f.size, f.text.length);
  return argMax(hist)!;
}

function addCount<K>(map: Map<K, number>, key: K, amount: number): void {
  map.set(key, (map.get(key) ?? 0) + amount);
}

function addToSet<K, V>(map: Map<K, Set<V>>, key: K, value: V): void {
  if (!map.has(key)) map.set(key, new Set());
  map.get(key)!.add(value);
}

function addToList<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  if (!map.has(key)) map.set(key, []);
  map.get(key)!.push(value);
}

function argMax<K>(map: Map<K, number>): K | null {
  let best: K | null = null;
  let bestValue = -Infinity;
  for (const [k, v] of map) if (v > bestValue) [best, bestValue] = [k, v];
  return best;
}

function percentile(values: number[], q: number): number {
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))];
}

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

const roundHalf = (n: number) => Math.round(n * 2) / 2;
const CJK_START =
  /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u3000-\u303F\uFF00-\uFFEF]/u;
// alternation, not [\p{..}]$: Chromium 153 / Firefox 155 miss an astral match right before `$` (CJK Ext B+ Han)
const CJK_END =
  /(?:\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|[\u3000-\u303F\uFF00-\uFFEF])$/u;
function sumChars(runs: Run[]): number {
  let chars = 0;
  for (const r of runs) chars += r.str.length;
  return chars;
}
const countLetters = (text: string) => (text.match(/\p{L}/gu) ?? []).length;
