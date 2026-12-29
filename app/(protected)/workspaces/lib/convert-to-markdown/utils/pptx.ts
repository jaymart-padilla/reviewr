/**
 * Converts PPTX presentations directly into Markdown, with one <!-- page:N --> marker per slide.
 *
 * - openPackage / readPresentation: validates the archive and locates slides in presentation order.
 * - slideBlocks / orderItems: puts titles first and orders content by position, including comparison columns.
 * - textBodyBlocks / resolveBullet: writes paragraphs and nested lists using slide, layout, and master styles.
 * - tableBlocks / chartBlocks / smartArtBlocks: converts tables, charts' stored data, and diagram hierarchies
 *   into Markdown tables or lists; oversized charts retain available titles and series names.
 * - notesBlocks / renderPage: appends speaker notes and renders each slide.
 * - convertDeck / deckWarnings: enforces slide/token limits and reports hidden slides, unreadable slides,
 *   and omitted header/footer text.
 *
 * Hidden slides and notes are included by default. Images, date/slide-number placeholders, and template
 * decoration are omitted. Uses shared OOXML helpers without browser DOM or Node filesystem APIs.
 */

// Dependencies: ooxml.ts (container checks + size-capped part reader on jszip, shared with DOCX, and the tiny
// namespace-aware XML parser), DINGBAT_FONTS below (Symbol/Wingdings PUA -> Unicode).
// No DOMParser, Buffer or fs. Every failure is a ConversionError (contract.ts).
import type JSZip from 'jszip';
import {
  formatPageMarker,
  splitPages,
} from '@/app/(protected)/workspaces/lib/markdown/markdown-core.mjs';
import {
  CONVERSION_ERROR_CODES as CODES,
  CONVERSION_PHASES as PHASES,
  ConversionError,
  createBudgetGuard,
  toConversionError,
  truncateExample,
  type ConverterRunOptions,
} from '@/app/(protected)/workspaces/lib/convert-to-markdown/contract';
import { ommlToLatex } from '@/app/(protected)/workspaces/lib/convert-to-markdown/utils/docx-prepass';
import {
  child,
  childElements,
  findAll,
  openOoxmlPackage,
  parseXml,
  path,
  relsPathOf,
  type XmlElement,
  type XmlParent,
} from '@/app/(protected)/workspaces/lib/convert-to-markdown/utils/ooxml';
import {
  scriptMarkdown,
  type ScriptKind,
} from '@/app/(protected)/workspaces/lib/convert-to-markdown/utils/script-text';

/* =============================== tunables =============================== */

export const PPTX_TO_MARKDOWN = Object.freeze({
  /** Slide height when presentation.xml has no p:sldSz (PowerPoint's 4:3 default, in EMU). */
  DEFAULT_SLIDE_HEIGHT_EMU: 6858000,
  /** Hidden slides are converted (user decision 2026-10-13: no silent content loss; a test deck hides core
   *  material) and listed in a warning. false = a marker-only page (no text) for each hidden slide. */
  INCLUDE_HIDDEN_SLIDES: true as boolean,
  /** dropped placeholder types whose text is reported in a warning (date/slide number are noise) */
  WARN_DROPPED_PLACEHOLDER_TYPES: Object.freeze(['ftr', 'hdr']),
  WARNING_EXAMPLE_MAX_CHARS: 60,
  WARNING_LIST_MAX_ITEMS: 10,

  TITLE_HEADING_LEVEL: 2, // title placeholders
  CENTER_TITLE_HEADING_LEVEL: 1, // ctrTitle (title-slide layout) = deck title

  INCLUDE_NOTES: true as boolean,
  NOTES_LABEL: 'Notes:',

  /** 'position' = rows (top, with tolerance) then left-to-right; 'document' = spTree (z-) order */
  READING_ORDER: 'position' as 'position' | 'document',
  /** shapes whose tops differ by <= this fraction of the slide height are treated as one row */
  ROW_TOLERANCE_RATIO: 0.05,
  /** 'Comparison'-style slides: a row of short headers directly above a row of the same number of taller,
   *  x-aligned bodies is read column by column (header, body, header, body) instead of row by row */
  STACK_HEADER_COLUMNS: true as boolean,
  /** a header is "short" when its height is at most this fraction of the body below it */
  HEADER_MAX_HEIGHT_RATIO: 0.5,
  /** a header and its body overlap horizontally by at least this fraction of the narrower one */
  HEADER_MIN_OVERLAP_RATIO: 0.5,

  CHART_LABEL: 'Chart:',
  CHART_CATEGORY_HEADER: 'Category',
  MAX_CHART_TABLE_CELLS: 60,
  CHART_MAX_DECIMALS: 4,

  /** joins the paragraphs of one table cell (GFM cells are single-line, raw HTML <br> is not allowed) */
  TABLE_CELL_PARAGRAPH_SEPARATOR: '; ',

  BULLET_MARKER: '-',
  ORDERED_DELIMITER: '.',

  /** placeholder types never emitted on slides */
  DROPPED_PLACEHOLDER_TYPES: Object.freeze(['dt', 'ftr', 'sldNum', 'hdr', 'sldImg']),
  /** placeholder types read from notes slides */
  NOTES_PLACEHOLDER_TYPES: Object.freeze(['body']),

  /** subtrees never read by the converter; skipped while parsing (speed/memory only, element names as written) */
  PARSE_SKIP_ELEMENTS: Object.freeze([
    'a:custGeom',
    'p:timing',
    'p:transition',
    'a:extLst',
    'p:extLst',
    'a:effectLst',
    'p:style',
    'a:scene3d',
    'a:sp3d',
  ]),

  /** safety limit for huge decks (per-part / total inflated XML caps live in OOXML_PACKAGE.LIMITS.pptx) */
  MAX_SLIDES: 2000,
});

/** Tunables (PPTX_TO_MARKDOWN, upper case) + the runtime inputs every converter receives. */
type PptxOptions = Partial<typeof PPTX_TO_MARKDOWN> & ConverterRunOptions;
type PptxConfig = typeof PPTX_TO_MARKDOWN & ConverterRunOptions;

const REL_TYPE = Object.freeze({
  OFFICE_DOCUMENT: '/officeDocument',
  SLIDE_LAYOUT: '/slideLayout',
  SLIDE_MASTER: '/slideMaster',
  NOTES_SLIDE: '/notesSlide',
});

const GRAPHIC_URI = Object.freeze({
  TABLE: '/drawingml/2006/table',
  CHART: '/drawingml/2006/chart',
  DIAGRAM: '/drawingml/2006/diagram',
});

const TITLE_TYPES = new Set(['title', 'ctrTitle']);
const DEFAULT_PLACEHOLDER_TYPE = 'obj'; // ECMA-376 p:ph/@type default
const MAX_PARAGRAPH_LEVEL = 8;

/* =============================== model =============================== */

/** One relationship of a part: target = absolute part path (or the URL of an external target). */
interface PartRelationship {
  type: string;
  target: string;
  external: boolean;
}

/** Parsed, cached access to the parts of the opened deck (see openPackage). */
interface PptxPackage {
  zip: JSZip;
  xml(partPath: string): Promise<XmlElement | null>;
  relTarget(partPath: string, rId: string | undefined): Promise<string | null>;
  firstRelOfType(partPath: string, typeSuffix: string): Promise<string | null>;
}

interface Deck {
  slideHeight: number;
  defaultTextStyle: XmlElement | null;
  slidePaths: (string | null)[];
}

/** What the deck warnings collect while converting. */
interface DeckReport {
  hidden: number[];
  unreadable: number[];
  droppedText: Map<string, { text: string; slideNumbers: Set<number> }>;
}

interface Placeholder {
  type: string;
  idx: string | null;
}

type PlaceholderShape = Placeholder & { sp: XmlElement };

interface SlideContext {
  pkg: PptxPackage;
  opts: PptxConfig;
  deck: Deck;
  partPath: string;
  layoutPlaceholders: PlaceholderShape[];
  masterPlaceholders: PlaceholderShape[];
  txStyles: { title: XmlElement | null; body: XmlElement | null; other: XmlElement | null };
  rowTolerance: number;
  report: DeckReport;
  slideNumber: number;
}

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

type BoxTransform = (box: Box | null) => Box | null;

type Item =
  | { kind: 'shape'; el: XmlElement; ph: Placeholder | null; order: number; box: Box | null }
  | { kind: 'group'; el: XmlElement; children: Item[]; order: number; box: Box | null }
  | { kind: 'frame'; el: XmlElement; ph: Placeholder | null; order: number; box: Box | null };

type PositionedItem = Item & { box: Box };

interface ListItem {
  level: number;
  lines: string[];
  ordered: boolean;
  scheme?: string;
  startAt?: number;
}

type Bullet = { ordered: true; scheme: string; startAt: number } | { ordered: false };

type Block =
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'paragraph'; lines: string[] }
  | { kind: 'list'; items: ListItem[] }
  | { kind: 'table'; rows: string[][] };

/* =============================== entry point =============================== */

/**
 * @param data .pptx bytes
 * @param options tunables (upper case) + runtime inputs: tokenBudget = workspace tokens left (early OVER_BUDGET),
 *   onProgress
 * @throws {ConversionError} EMPTY | WRONG_FORMAT | LEGACY_FORMAT | ENCRYPTED | CORRUPT | TOO_LARGE | TOO_COMPLEX | NO_TEXT
 *   | OVER_BUDGET | CONVERSION_FAILED
 */
export async function pptxToMarkdown(
  data: Uint8Array | ArrayBuffer,
  options: PptxOptions = {}
): Promise<{ markdown: string; pageCount: number; warnings: string[] }> {
  const opts: PptxConfig = { ...PPTX_TO_MARKDOWN, ...options };
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  const pkg = await openPackage(bytes, opts);
  try {
    return await convertDeck(pkg, opts);
  } catch (error) {
    throw toConversionError(
      error,
      CODES.CONVERSION_FAILED,
      'The presentation could not be converted to Markdown'
    );
  }
}

/** One page per slide, always: the markers are exactly 1..pageCount. */
async function convertDeck(pkg: PptxPackage, opts: PptxConfig) {
  const deck = await readPresentation(pkg);
  const total = deck.slidePaths.length;
  if (total === 0) throw new ConversionError(CODES.NO_TEXT, 'The presentation has no slides.');
  if (total > opts.MAX_SLIDES) {
    throw new ConversionError(
      CODES.TOO_LARGE,
      `The presentation has ${total} slides, more than the ${opts.MAX_SLIDES} supported.`
    );
  }
  const budget = createBudgetGuard(opts);
  const report: DeckReport = { hidden: [], unreadable: [], droppedText: new Map() };
  const pages: string[] = [];
  let converted = 0;

  for (let index = 0; index < total; index++) {
    const slidePath = deck.slidePaths[index];
    const slideRoot = slidePath ? await pkg.xml(slidePath) : null;
    const sld = slideRoot && child(slideRoot, 'p:sld');
    const hidden = sld !== null && isHiddenSlide(sld);
    if (!sld) report.unreadable.push(index + 1);
    if (hidden) report.hidden.push(index + 1);
    const convert = Boolean(sld) && (!hidden || opts.INCLUDE_HIDDEN_SLIDES);
    if (convert) converted++;
    const pageNumber = index + 1;
    // convert implies a readable slide part (sld), which implies its path
    const page = convert
      ? await convertSlide(pkg, deck, slidePath!, sld!, pageNumber, opts, report)
      : formatPageMarker(pageNumber);
    budget.add(
      splitPages(page)
        .map((p) => p.content)
        .join('\n')
    ); // content only, like the validator's estimate
    pages.push(page);
    opts.onProgress?.({ phase: PHASES.READING, done: index + 1, total });
  }

  if (converted === 0) {
    const why =
      report.unreadable.length === total ? 'could be read' : 'is visible (all are hidden)';
    throw new ConversionError(
      CODES.NO_TEXT,
      `The presentation has ${total} slide(s), but none ${why}.`
    );
  }
  return {
    markdown: pages.join('\n\n') + '\n',
    pageCount: total,
    warnings: deckWarnings(report, opts),
  };
}

async function convertSlide(
  pkg: PptxPackage,
  deck: Deck,
  slidePath: string,
  sld: XmlElement,
  pageNumber: number,
  opts: PptxConfig,
  report: DeckReport
): Promise<string> {
  const ctx: SlideContext = {
    ...(await slideContext(pkg, deck, slidePath, opts)),
    report,
    slideNumber: pageNumber,
  };
  const blocks = await slideBlocks(sld, ctx);
  const notes = opts.INCLUDE_NOTES ? await notesBlocks(ctx) : [];
  return renderPage(pageNumber, blocks, notes, opts);
}

function deckWarnings(report: DeckReport, opts: PptxConfig): string[] {
  const list = (numbers: number[]) =>
    numbers.length > opts.WARNING_LIST_MAX_ITEMS
      ? `${numbers.slice(0, opts.WARNING_LIST_MAX_ITEMS).join(', ')}, ...`
      : numbers.join(', ');
  const warnings: string[] = [];
  if (report.hidden.length) {
    warnings.push(
      opts.INCLUDE_HIDDEN_SLIDES
        ? `Hidden slides were included: ${list(report.hidden)}.`
        : `Hidden slides were left out: ${list(report.hidden)}.`
    );
  }
  if (report.unreadable.length) {
    warnings.push(`Some slides could not be read and are empty: ${list(report.unreadable)}.`);
  }
  const dropped = [...report.droppedText.values()].sort(
    (a, b) => b.slideNumbers.size - a.slideNumbers.size
  );
  if (dropped.length) {
    const example = truncateExample(dropped[0].text, opts.WARNING_EXAMPLE_MAX_CHARS);
    const slides = new Set(dropped.flatMap((d) => [...d.slideNumbers])).size;
    warnings.push(
      `Footer/header text was left out on ${slides} slide(s), for example "${example}".`
    );
  }
  return warnings;
}

/** A dropped footer/header placeholder with letters is reported (date and slide-number placeholders are not). */
function noteDroppedPlaceholder(el: XmlElement, ph: Placeholder, ctx: SlideContext): void {
  if (!ctx.opts.WARN_DROPPED_PLACEHOLDER_TYPES.includes(ph.type)) return;
  const text = findAll(el, 'a:t').map(textOf).join('').replace(/\s+/g, ' ').trim();
  if (!/\p{L}/u.test(text)) return;
  const entry = ctx.report.droppedText.get(text) ?? { text, slideNumbers: new Set<number>() };
  entry.slideNumbers.add(ctx.slideNumber);
  ctx.report.droppedText.set(text, entry);
}

/* =============================== package access =============================== */

async function openPackage(bytes: Uint8Array, opts: PptxConfig): Promise<PptxPackage> {
  const { zip, reader } = await openOoxmlPackage(bytes, 'pptx');
  const xmlCache = new Map<string, Promise<XmlElement | null>>();
  const relsCache = new Map<string, Promise<Map<string, PartRelationship>>>();
  const skip = new Set(opts.PARSE_SKIP_ELEMENTS);

  async function xml(partPath: string): Promise<XmlElement | null> {
    if (!xmlCache.has(partPath)) {
      xmlCache.set(
        partPath,
        reader.text(partPath).then((t) => (t === null ? null : parseXml(t, { skip })))
      );
    }
    return xmlCache.get(partPath)!;
  }

  async function rels(partPath: string): Promise<Map<string, PartRelationship>> {
    if (!relsCache.has(partPath)) {
      relsCache.set(
        partPath,
        (async () => {
          const map = new Map<string, PartRelationship>();
          const root = await xml(relsPathOf(partPath));
          const list = root && child(root, 'rel:Relationships');
          if (!list) return map;
          for (const r of childElements(list, 'rel:Relationship')) {
            const external = r.attrs.TargetMode === 'External';
            const target = external
              ? r.attrs.Target
              : resolvePartPath(partPath, r.attrs.Target || '');
            map.set(r.attrs.Id, { type: r.attrs.Type || '', target, external });
          }
          return map;
        })()
      );
    }
    return relsCache.get(partPath)!;
  }

  async function relTarget(partPath: string, rId: string | undefined): Promise<string | null> {
    const rel = rId ? (await rels(partPath)).get(rId) : undefined;
    return rel && !rel.external ? rel.target : null;
  }

  async function firstRelOfType(partPath: string, typeSuffix: string): Promise<string | null> {
    for (const rel of (await rels(partPath)).values()) {
      if (!rel.external && rel.type.endsWith(typeSuffix)) return rel.target;
    }
    return null;
  }

  return { zip, xml, relTarget, firstRelOfType };
}

/** Resolve a relationship target (relative to the source part, or absolute '/...') to a zip path. */
function resolvePartPath(sourcePart: string, target: string): string {
  let decoded = target;
  try {
    decoded = decodeURIComponent(target);
  } catch {
    /* keep raw */
  }
  const base = decoded.startsWith('/') ? [] : sourcePart.split('/').slice(0, -1);
  for (const seg of decoded.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') base.pop();
    else base.push(seg);
  }
  return base.join('/');
}

/* =============================== presentation / context =============================== */

async function readPresentation(pkg: PptxPackage): Promise<Deck> {
  const mainPath =
    (await pkg.firstRelOfType('', REL_TYPE.OFFICE_DOCUMENT)) || 'ppt/presentation.xml';
  const root = await pkg.xml(mainPath);
  const pres = root && child(root, 'p:presentation');
  const sldSz = pres && child(pres, 'p:sldSz');
  const slideHeight = Number(sldSz?.attrs.cy) || PPTX_TO_MARKDOWN.DEFAULT_SLIDE_HEIGHT_EMU;
  const defaultTextStyle = pres && child(pres, 'p:defaultTextStyle');

  let slidePaths: (string | null)[] = [];
  const list = pres && child(pres, 'p:sldIdLst');
  if (list) {
    for (const sldId of childElements(list, 'p:sldId')) {
      slidePaths.push(await pkg.relTarget(mainPath, sldId.attrs['r:id']));
    }
  }
  if (!slidePaths.some(Boolean)) slidePaths = slidePathsByFileName(pkg.zip); // damaged presentation.xml
  if (!pres && slidePaths.length === 0) {
    throw new ConversionError(
      CODES.WRONG_FORMAT,
      'This zip file is not a PowerPoint presentation.'
    );
  }
  return { slideHeight, defaultTextStyle, slidePaths };
}

function slidePathsByFileName(zip: JSZip): string[] {
  const num = (p: string) => Number(p.match(/slide(\d+)\.xml$/)![1]);
  return Object.keys(zip.files)
    .filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
    .sort((a, b) => num(a) - num(b));
}

const isHiddenSlide = (sld: XmlElement) => sld.attrs.show === '0' || sld.attrs.show === 'false';

async function slideContext(
  pkg: PptxPackage,
  deck: Deck,
  slidePath: string,
  opts: PptxConfig
): Promise<Omit<SlideContext, 'report' | 'slideNumber'>> {
  const layoutPath = await pkg.firstRelOfType(slidePath, REL_TYPE.SLIDE_LAYOUT);
  const layoutRoot = layoutPath ? await pkg.xml(layoutPath) : null;
  const masterPath = layoutPath
    ? await pkg.firstRelOfType(layoutPath, REL_TYPE.SLIDE_MASTER)
    : null;
  const masterRoot = masterPath ? await pkg.xml(masterPath) : null;
  const master = masterRoot && child(masterRoot, 'p:sldMaster');
  const txStyles = master && child(master, 'p:txStyles');
  return {
    pkg,
    opts,
    deck,
    partPath: slidePath,
    layoutPlaceholders: placeholdersOf(layoutRoot && child(layoutRoot, 'p:sldLayout')),
    masterPlaceholders: placeholdersOf(master),
    txStyles: {
      title: txStyles && child(txStyles, 'p:titleStyle'),
      body: txStyles && child(txStyles, 'p:bodyStyle'),
      other: txStyles && child(txStyles, 'p:otherStyle'),
    },
    rowTolerance: deck.slideHeight * opts.ROW_TOLERANCE_RATIO,
  };
}

function placeholdersOf(rootEl: XmlElement | null): PlaceholderShape[] {
  const tree = rootEl && path(rootEl, 'p:cSld', 'p:spTree');
  if (!tree) return [];
  return findAll(tree, 'p:sp')
    .map((sp) => ({ ph: placeholderOf(sp), sp }))
    .filter((x): x is { ph: Placeholder; sp: XmlElement } => Boolean(x.ph))
    .map(({ ph, sp }) => ({ ...ph, sp }));
}

/** { type, idx } of a shape's p:ph (any nv*Pr flavour), or null */
function placeholderOf(el: XmlElement): Placeholder | null {
  const nv =
    child(el, 'p:nvSpPr') ||
    child(el, 'p:nvPicPr') ||
    child(el, 'p:nvGraphicFramePr') ||
    child(el, 'p:nvGrpSpPr');
  const ph = nv && path(nv, 'p:nvPr', 'p:ph');
  if (!ph) return null;
  return { type: ph.attrs.type || DEFAULT_PLACEHOLDER_TYPE, idx: ph.attrs.idx ?? null };
}

/** Slide placeholder -> matching layout placeholder (idx first, then type) -> master placeholder (by type family). */
function inheritedPlaceholders(ph: Placeholder, ctx: SlideContext) {
  const layout =
    (ph.idx !== null && ctx.layoutPlaceholders.find((p) => p.idx === ph.idx)) ||
    ctx.layoutPlaceholders.find((p) => p.type === ph.type) ||
    null;
  const family = placeholderFamily(layout ? layout.type : ph.type);
  const master = ctx.masterPlaceholders.find((p) => placeholderFamily(p.type) === family) || null;
  return { layout, master };
}

function placeholderFamily(type: string): string {
  if (TITLE_TYPES.has(type)) return 'title';
  if (type === 'dt' || type === 'ftr' || type === 'sldNum' || type === 'hdr') return type;
  return 'body'; // body, subTitle, obj, tbl, chart, dgm, media, clipArt, pic
}

/* =============================== slide -> blocks =============================== */

async function slideBlocks(sld: XmlElement, ctx: SlideContext): Promise<Block[]> {
  const tree = path(sld, 'p:cSld', 'p:spTree');
  if (!tree) return [];
  const items = collectItems(tree, ctx, identityTransform);
  const titleItem = items.find(
    (it): it is Extract<Item, { kind: 'shape' }> & { ph: Placeholder } =>
      it.kind === 'shape' && it.ph !== null && TITLE_TYPES.has(it.ph.type) && shapeHasText(it.el)
  );
  const ordered = orderItems(
    items.filter((it) => it !== titleItem),
    ctx
  );

  const blocks: Block[] = [];
  if (titleItem) blocks.push(titleBlock(titleItem, ctx));
  for (const item of ordered) blocks.push(...(await itemBlocks(item, ctx)));
  return blocks;
}

/** Flattens spTree children into positioned items; groups stay contiguous (children ordered inside). */
function collectItems(container: XmlElement, ctx: SlideContext, transform: BoxTransform): Item[] {
  const items: Item[] = [];
  let order = 0;
  for (const el of childElements(container)) {
    const resolved = el.name === 'mc:AlternateContent' ? chooseAlternateContent(el) : [el];
    for (const node of resolved) {
      const item = toItem(node, ctx, transform, order++);
      if (item) items.push(item);
    }
  }
  return items;
}

function toItem(
  el: XmlElement,
  ctx: SlideContext,
  transform: BoxTransform,
  order: number
): Item | null {
  switch (el.name) {
    case 'p:sp': {
      const ph = placeholderOf(el);
      if (ph && ctx.opts.DROPPED_PLACEHOLDER_TYPES.includes(ph.type)) {
        noteDroppedPlaceholder(el, ph, ctx);
        return null;
      }
      return { kind: 'shape', el, ph, order, box: transform(shapeBox(el, ph, ctx)) };
    }
    case 'p:grpSp': {
      const xfrm = path(el, 'p:grpSpPr', 'a:xfrm');
      const childTransform = composeGroupTransform(transform, xfrm);
      const children = collectItems(el, ctx, childTransform);
      return { kind: 'group', el, children, order, box: transform(xfrmBox(xfrm)) };
    }
    case 'p:graphicFrame':
      return {
        kind: 'frame',
        el,
        ph: placeholderOf(el),
        order,
        box: transform(xfrmBox(child(el, 'p:xfrm'))),
      };
    default:
      return null; // p:pic, p:cxnSp, p:contentPart, extLst...
  }
}

/** Markup Compatibility: take the first Choice (we understand a14 math etc.); Fallback only if the Choice has no text. */
function chooseAlternateContent(ac: XmlElement): XmlElement[] {
  const choice = child(ac, 'mc:Choice');
  const fallback = child(ac, 'mc:Fallback');
  const pick =
    choice && findAll(choice, 'a:t').length + findAll(choice, 'm:t').length > 0
      ? choice
      : fallback || choice;
  return pick ? childElements(pick) : [];
}

/* ------------------------------ geometry / reading order ------------------------------ */

const identityTransform: BoxTransform = (box) => box;

function xfrmBox(xfrm: XmlElement | null): Box | null {
  const off = xfrm && child(xfrm, 'a:off');
  if (!off) return null;
  const ext = child(xfrm, 'a:ext');
  return {
    x: Number(off.attrs.x) || 0,
    y: Number(off.attrs.y) || 0,
    w: Number(ext?.attrs.cx) || 0,
    h: Number(ext?.attrs.cy) || 0,
  };
}

/** Own xfrm, else inherited from the layout / master placeholder. */
function shapeBox(sp: XmlElement, ph: Placeholder | null, ctx: SlideContext): Box | null {
  const own = xfrmBox(path(sp, 'p:spPr', 'a:xfrm'));
  if (own || !ph) return own;
  const { layout, master } = inheritedPlaceholders(ph, ctx);
  return (
    (layout && xfrmBox(path(layout.sp, 'p:spPr', 'a:xfrm'))) ||
    (master && xfrmBox(path(master.sp, 'p:spPr', 'a:xfrm'))) ||
    null
  );
}

/** Group children live in the group's child coordinate space (chOff/chExt) - map them to the parent space. */
function composeGroupTransform(parent: BoxTransform, xfrm: XmlElement | null): BoxTransform {
  const off = xfrm && child(xfrm, 'a:off');
  const ext = xfrm && child(xfrm, 'a:ext');
  const chOff = xfrm && child(xfrm, 'a:chOff');
  const chExt = xfrm && child(xfrm, 'a:chExt');
  if (!off || !ext || !chOff || !chExt) return parent;
  const sx = Number(chExt.attrs.cx) ? Number(ext.attrs.cx) / Number(chExt.attrs.cx) : 1;
  const sy = Number(chExt.attrs.cy) ? Number(ext.attrs.cy) / Number(chExt.attrs.cy) : 1;
  return (box) =>
    box &&
    parent({
      x: Number(off.attrs.x) + (box.x - Number(chOff.attrs.x)) * sx,
      y: Number(off.attrs.y) + (box.y - Number(chOff.attrs.y)) * sy,
      w: box.w * sx,
      h: box.h * sy,
    });
}

/** Drops items that render nothing (so empty decoration cannot distort rows), then orders the rest. */
function orderItems(items: Item[], ctx: SlideContext): Item[] {
  const content = items
    .map((it) => (it.kind === 'group' ? { ...it, children: orderItems(it.children, ctx) } : it))
    .filter((it) => itemHasContent(it));
  return ctx.opts.READING_ORDER === 'position' ? sortByPosition(content, ctx) : content;
}

function itemHasContent(item: Item): boolean {
  switch (item.kind) {
    case 'shape':
      return shapeHasText(item.el);
    case 'group':
      return item.children.length > 0; // children are already filtered
    default:
      return true; // frames: tables / charts / SmartArt decide later
  }
}

/** Rows by top edge (with tolerance), left-to-right inside a row; items without geometry keep document order at the end. */
function sortByPosition(items: Item[], ctx: SlideContext): Item[] {
  const positioned = items
    .filter((it): it is PositionedItem => Boolean(it.box))
    .sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x || a.order - b.order);
  const rows: { top: number; items: PositionedItem[] }[] = [];
  for (const it of positioned) {
    const row = rows[rows.length - 1];
    if (row && it.box.y - row.top <= ctx.rowTolerance) row.items.push(it);
    else rows.push({ top: it.box.y, items: [it] });
  }
  for (const row of rows) row.items.sort((a, b) => a.box.x - b.box.x || a.order - b.order);
  const unpositioned = items.filter((it) => !it.box);
  return [
    ...(ctx.opts.STACK_HEADER_COLUMNS
      ? stackHeaderColumns(rows, ctx)
      : rows.flatMap((r) => r.items)),
    ...unpositioned,
  ];
}

/** Row of k >= 2 short headers above a row of k taller bodies aligned one-to-one -> header, body, header, body. */
function stackHeaderColumns(
  rows: { top: number; items: PositionedItem[] }[],
  ctx: SlideContext
): PositionedItem[] {
  const out: PositionedItem[] = [];
  for (let i = 0; i < rows.length; i++) {
    const heads = rows[i].items;
    const bodies = rows[i + 1]?.items;
    if (
      bodies &&
      heads.length >= 2 &&
      heads.length === bodies.length &&
      heads.every((h, k) => isHeaderOf(h.box, bodies[k].box, ctx))
    ) {
      heads.forEach((h, k) => out.push(h, bodies[k]));
      i++;
    } else {
      out.push(...heads);
    }
  }
  return out;
}

function isHeaderOf(head: Box, body: Box, ctx: SlideContext): boolean {
  const overlap = Math.min(head.x + head.w, body.x + body.w) - Math.max(head.x, body.x);
  return (
    overlap >= ctx.opts.HEADER_MIN_OVERLAP_RATIO * Math.min(head.w, body.w) &&
    head.h <= body.h * ctx.opts.HEADER_MAX_HEIGHT_RATIO &&
    head.y + head.h <= body.y + ctx.rowTolerance // header sits above its body
  );
}

/* ------------------------------ items -> blocks ------------------------------ */

async function itemBlocks(item: Item, ctx: SlideContext): Promise<Block[]> {
  switch (item.kind) {
    case 'shape':
      return textBodyBlocks(child(item.el, 'p:txBody'), styleChain(item.ph, item.el, ctx));
    case 'group': {
      const out: Block[] = [];
      for (const c of item.children) out.push(...(await itemBlocks(c, ctx)));
      return out;
    }
    case 'frame':
      return frameBlocks(item.el, ctx);
    default:
      return [];
  }
}

function titleBlock(item: { el: XmlElement; ph: Placeholder }, ctx: SlideContext): Block {
  const level =
    item.ph.type === 'ctrTitle'
      ? ctx.opts.CENTER_TITLE_HEADING_LEVEL
      : ctx.opts.TITLE_HEADING_LEVEL;
  // the title shape has text (shapeHasText), so its p:txBody exists
  const text = childElements(child(item.el, 'p:txBody')!, 'a:p')
    .map((p) => paragraphLines(p).join(' '))
    .filter((t) => t.trim())
    .join(' ');
  return { kind: 'heading', level, text };
}

const shapeHasText = (sp: XmlElement) =>
  findAll(sp, 'a:t').some((t) => textOf(t).trim()) ||
  findAll(sp, 'm:t').some((t) => textOf(t).trim());

/* ------------------------------ text bodies, bullets ------------------------------ */

type StyleChain = (XmlElement | null)[];

/**
 * List-style sources for a shape, nearest first: shape lstStyle -> layout placeholder -> master placeholder
 * -> master txStyles (title/body/other) -> presentation defaultTextStyle.
 */
function styleChain(ph: Placeholder | null, sp: XmlElement, ctx: SlideContext): StyleChain {
  const own = path(sp, 'p:txBody', 'a:lstStyle');
  if (!ph) return [own, ctx.txStyles.other, ctx.deck.defaultTextStyle];
  const { layout, master } = inheritedPlaceholders(ph, ctx);
  const family = placeholderFamily(ph.type);
  let masterStyle = ctx.txStyles.other;
  if (family === 'title') masterStyle = ctx.txStyles.title;
  else if (family === 'body') masterStyle = ctx.txStyles.body;
  return [
    own,
    layout && path(layout.sp, 'p:txBody', 'a:lstStyle'),
    master && path(master.sp, 'p:txBody', 'a:lstStyle'),
    masterStyle,
  ];
}

/** Resolve bullet kind for a paragraph: explicit pPr first, then the level's style in the chain. */
function resolveBullet(pPr: XmlElement | null, level: number, chain: StyleChain): Bullet | null {
  const levelTag = `a:lvl${level + 1}pPr`;
  for (const source of [pPr, ...chain.map((style) => style && child(style, levelTag))]) {
    if (!source) continue;
    if (child(source, 'a:buNone')) return null;
    const auto = child(source, 'a:buAutoNum');
    if (auto) {
      return {
        ordered: true,
        scheme: auto.attrs.type || 'arabicPeriod',
        startAt: Number(auto.attrs.startAt) || 1,
      };
    }
    if (child(source, 'a:buChar') || child(source, 'a:buBlip')) return { ordered: false };
  }
  return null;
}

function textBodyBlocks(txBody: XmlElement | null, chain: StyleChain): Block[] {
  if (!txBody) return [];
  const blocks: Block[] = [];
  let list: Extract<Block, { kind: 'list' }> | null = null;
  for (const p of childElements(txBody, 'a:p')) {
    const lines = paragraphLines(p);
    if (!lines.length) continue;
    const pPr = child(p, 'a:pPr');
    const level = Math.min(Number(pPr?.attrs.lvl) || 0, MAX_PARAGRAPH_LEVEL);
    const bullet = resolveBullet(pPr, level, chain);
    if (bullet) {
      if (!list) blocks.push((list = { kind: 'list', items: [] }));
      list.items.push({ level, lines, ...bullet });
    } else {
      list = null;
      blocks.push({ kind: 'paragraph', lines });
    }
  }
  return blocks;
}

/** Visible text of one a:p split on line breaks; empty/whitespace-only lines removed. */
function paragraphLines(p: XmlParent): string[] {
  // PowerPoint often splits one exponent into several runs: neighbours of the same kind are joined first
  const parts: { text: string; script: ScriptKind | null }[] = [];
  const add = (text: string, script: ScriptKind | null = null) => {
    const last = parts.at(-1);
    if (last?.script === script) last.text += text;
    else parts.push({ text, script });
  };
  const visit = (el: XmlParent) => {
    for (const c of childElements(el)) {
      switch (c.name) {
        case 'a:r':
          add(runText(c), runScript(c));
          break;
        case 'a:fld':
          add(textOf(child(c, 'a:t')));
          break;
        case 'a:br':
          add('\n');
          break;
        case 'a14:m':
          add(mathText(c));
          break;
        case 'mc:AlternateContent':
          for (const alt of chooseAlternateContent(c)) visit({ children: [alt] });
          break;
        default:
          break; // a:pPr, a:endParaRPr
      }
    }
  };
  visit(p);

  let text = '';
  for (const part of parts) {
    const { script } = part;
    // only the text itself is converted: spaces around it stay
    text += script
      ? part.text.replace(part.text.trim(), (t) => scriptMarkdown(t, script, text))
      : part.text;
  }
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
}

const textOf = (el: XmlElement | null) =>
  el ? el.children.map((c) => (typeof c === 'string' ? c : '')).join('') : '';

/** a:rPr@baseline: above 0 = superscript, below 0 = subscript. */
function runScript(r: XmlElement): ScriptKind | null {
  const baseline = parseFloat(child(r, 'a:rPr')?.attrs.baseline ?? '');
  if (baseline > 0) return 'sup';
  if (baseline < 0) return 'sub';
  return null;
}

/** Run text with legacy dingbat fonts (Symbol/Wingdings, incl. PUA U+F0xx) mapped to Unicode. */
function runText(r: XmlElement): string {
  const raw = textOf(child(r, 'a:t'));
  const rPr = child(r, 'a:rPr');
  const latin = rPr && child(rPr, 'a:latin')?.attrs.typeface;
  const sym = rPr && child(rPr, 'a:sym')?.attrs.typeface;
  const latinIsDingbat = isDingbatFont(latin);
  let puaFont: string | null = null;
  if (isDingbatFont(sym)) puaFont = sym;
  else if (latinIsDingbat) puaFont = latin;
  if (!puaFont) return raw;
  let out = '';
  for (const ch of raw) {
    const cp = ch.codePointAt(0)!;
    const isPua = cp >= 0xf020 && cp <= 0xf0ff;
    let mapped: string | null = null;
    if (isPua) mapped = mapDingbat(puaFont, cp);
    else if (latinIsDingbat && cp >= 0x20 && cp <= 0xff) mapped = mapDingbat(latin, cp);
    out += mapped ?? ch;
  }
  return out;
}

/** Equation as LaTeX, written like the DOCX converter does: $inline$ or $$on its own line$$. */
function mathText(m: XmlElement): string {
  const tex = ommlToLatex(m);
  if (!tex) return '';
  const delimiter = child(m, 'm:oMathPara') ? '$$' : '$';
  return `${delimiter}${tex}${delimiter}`;
}

/* ------------------------------ graphic frames ------------------------------ */

async function frameBlocks(frame: XmlElement, ctx: SlideContext): Promise<Block[]> {
  const data = path(frame, 'a:graphic', 'a:graphicData');
  const uri = data?.attrs.uri || '';
  if (uri.endsWith(GRAPHIC_URI.TABLE)) return tableBlocks(child(data, 'a:tbl'), ctx);
  if (uri.endsWith(GRAPHIC_URI.CHART)) {
    const target = await ctx.pkg.relTarget(ctx.partPath, child(data, 'c:chart')?.attrs['r:id']);
    return target ? chartBlocks(target, ctx) : [];
  }
  if (uri.endsWith(GRAPHIC_URI.DIAGRAM)) {
    const relIds = child(data, 'dgm:relIds');
    const target = await ctx.pkg.relTarget(ctx.partPath, relIds?.attrs['r:dm']);
    return target ? smartArtBlocks(target, ctx) : [];
  }
  return []; // OLE objects, chartex, media...
}

function tableBlocks(tbl: XmlElement | null, ctx: SlideContext): Block[] {
  if (!tbl) return [];
  const rows: string[][] = [];
  for (const tr of childElements(tbl, 'a:tr')) {
    const row: string[] = [];
    for (const tc of childElements(tr, 'a:tc')) {
      const merged = tc.attrs.hMerge === '1' || tc.attrs.vMerge === '1';
      row.push(merged ? '' : cellText(tc, ctx));
    }
    if (row.some((c) => c !== '')) rows.push(row);
  }
  return rows.length ? [{ kind: 'table', rows }] : [];
}

function cellText(tc: XmlElement, ctx: SlideContext): string {
  const txBody = child(tc, 'a:txBody');
  if (!txBody) return '';
  return childElements(txBody, 'a:p')
    .map((p) => paragraphLines(p).join(' '))
    .filter(Boolean)
    .join(ctx.opts.TABLE_CELL_PARAGRAPH_SEPARATOR);
}

async function chartBlocks(chartPath: string, ctx: SlideContext): Promise<Block[]> {
  const root = await ctx.pkg.xml(chartPath);
  const chart = root && path(root, 'c:chartSpace', 'c:chart');
  if (!chart) return [];
  const title = chartTitle(chart);
  const label = {
    kind: 'paragraph' as const,
    lines: [[ctx.opts.CHART_LABEL, title].filter(Boolean).join(' ')],
  };
  const series = findAll(child(chart, 'c:plotArea') || chart, 'c:ser').map((ser) =>
    chartSeries(ser, ctx)
  );
  const categories = series.find((s) => s.categories.length)?.categories ?? [];
  const rowCount = Math.max(categories.length, ...series.map((s) => s.values.length), 0);
  const cells = rowCount * (series.length + 1);
  if (!series.length || !rowCount || cells > ctx.opts.MAX_CHART_TABLE_CELLS) {
    const names = series.map((s) => s.name).filter(Boolean);
    if (names.length) label.lines[0] += ` (series: ${names.join(', ')})`;
    return title || names.length ? [label] : [];
  }
  const header = [
    ctx.opts.CHART_CATEGORY_HEADER,
    ...series.map((s, i) => s.name || `Series ${i + 1}`),
  ];
  const rows = [header];
  for (let i = 0; i < rowCount; i++) {
    rows.push([categories[i] ?? '', ...series.map((s) => s.values[i] ?? '')]);
  }
  return [label, { kind: 'table', rows }];
}

function chartTitle(chart: XmlElement): string {
  const title = child(chart, 'c:title');
  if (!title) return '';
  const rich = path(title, 'c:tx', 'c:rich');
  if (rich) {
    return childElements(rich, 'a:p')
      .map((p) => findAll(p, 'a:t').map(textOf).join(''))
      .filter(Boolean)
      .join(' ')
      .trim();
  }
  return findAll(title, 'c:v').map(textOf).join(' ').trim();
}

function chartSeries(ser: XmlElement, ctx: SlideContext) {
  const name = findAll(child(ser, 'c:tx') || { children: [] }, 'c:v')
    .map(textOf)
    .join(' ')
    .trim();
  const max = ctx.opts.MAX_CHART_TABLE_CELLS;
  const categories = cachedPoints(child(ser, 'c:cat') || child(ser, 'c:xVal'), max, (v) => v);
  const values = cachedPoints(child(ser, 'c:val') || child(ser, 'c:yVal'), max, (v) =>
    formatChartNumber(v, ctx)
  );
  return { name, categories, values };
}

/**
 * Cached points (c:pt idx -> c:v) of a str/num/multiLvl cache; for multi-level caches only the first level.
 * An idx at or past `max` only makes the result longer than `max` (the chart is then too big for a table):
 * a huge idx must not become a huge array.
 */
function cachedPoints(
  el: XmlElement | null,
  max: number,
  format: (value: string) => string
): string[] {
  if (!el) return [];
  const lvl = findAll(el, 'c:lvl')[0];
  const pts = findAll(lvl || el, 'c:pt');
  const out: string[] = [];
  for (const pt of pts) {
    const idx = Number(pt.attrs.idx) || 0;
    if (idx >= max) out.length = max + 1;
    else out[idx] = format(textOf(child(pt, 'c:v')));
  }
  return Array.from(out, (v) => v ?? '');
}

function formatChartNumber(v: string, ctx: SlideContext): string {
  const n = Number(v);
  if (v === '' || !Number.isFinite(n)) return v;
  const factor = 10 ** ctx.opts.CHART_MAX_DECIMALS;
  return String(Math.round(n * factor) / factor);
}

/** SmartArt data model: points + parOf connections (srcOrd order) -> nested list. */
async function smartArtBlocks(dataPath: string, ctx: SlideContext): Promise<Block[]> {
  const root = await ctx.pkg.xml(dataPath);
  const model = root && child(root, 'dgm:dataModel');
  if (!model) return [];
  const points = new Map<string, { type: string; lines: string[] }>();
  for (const pt of childElements(child(model, 'dgm:ptLst') || { children: [] }, 'dgm:pt')) {
    points.set(pt.attrs.modelId, { type: pt.attrs.type || 'node', lines: pointLines(pt) });
  }
  const childrenOf = new Map<string, { id: string; ord: number }[]>();
  for (const cxn of childElements(child(model, 'dgm:cxnLst') || { children: [] }, 'dgm:cxn')) {
    if ((cxn.attrs.type || 'parOf') !== 'parOf') continue;
    const list = childrenOf.get(cxn.attrs.srcId) || [];
    list.push({ id: cxn.attrs.destId, ord: Number(cxn.attrs.srcOrd) || 0 });
    childrenOf.set(cxn.attrs.srcId, list);
  }
  const items: ListItem[] = [];
  const visited = new Set<string>();
  const walk = (id: string, level: number) => {
    if (visited.has(id)) return;
    visited.add(id);
    for (const { id: childId } of (childrenOf.get(id) || []).sort((a, b) => a.ord - b.ord)) {
      const pt = points.get(childId);
      if (!pt || (pt.type !== 'node' && pt.type !== 'asst')) continue;
      if (pt.lines.length) items.push({ level, lines: pt.lines, ordered: false });
      walk(childId, pt.lines.length ? level + 1 : level);
    }
  };
  const docId = [...points].find(([, p]) => p.type === 'doc')?.[0];
  if (docId) walk(docId, 0);
  if (!items.length) {
    for (const p of points.values()) {
      if ((p.type === 'node' || p.type === 'asst') && p.lines.length) {
        items.push({ level: 0, lines: p.lines, ordered: false });
      }
    }
  }
  return items.length ? [{ kind: 'list', items }] : [];
}

function pointLines(pt: XmlElement): string[] {
  const t = child(pt, 'dgm:t');
  if (!t) return [];
  return childElements(t, 'a:p').flatMap((p) => paragraphLines(p));
}

/* =============================== speaker notes =============================== */

async function notesBlocks(ctx: SlideContext): Promise<Block[]> {
  const notesPath = await ctx.pkg.firstRelOfType(ctx.partPath, REL_TYPE.NOTES_SLIDE);
  const root = notesPath ? await ctx.pkg.xml(notesPath) : null;
  const tree = root && path(root, 'p:notes', 'p:cSld', 'p:spTree');
  if (!tree) return [];
  const blocks: Block[] = [];
  for (const sp of findAll(tree, 'p:sp')) {
    const ph = placeholderOf(sp);
    if (!ph || !ctx.opts.NOTES_PLACEHOLDER_TYPES.includes(ph.type)) continue;
    blocks.push(...textBodyBlocks(child(sp, 'p:txBody'), [path(sp, 'p:txBody', 'a:lstStyle')]));
  }
  return blocks;
}

/* =============================== markdown rendering =============================== */

function renderPage(pageNumber: number, blocks: Block[], notes: Block[], opts: PptxConfig): string {
  const parts = [formatPageMarker(pageNumber)];
  for (const b of blocks) parts.push(renderBlock(b, opts));
  if (notes.length) {
    const [first, ...rest] = notes;
    if (first.kind === 'paragraph') {
      parts.push(
        renderBlock(
          { ...first, lines: [`${opts.NOTES_LABEL} ${first.lines[0]}`, ...first.lines.slice(1)] },
          opts,
          { labelled: true }
        )
      );
    } else {
      parts.push(opts.NOTES_LABEL, renderBlock(first, opts));
    }
    for (const b of rest) parts.push(renderBlock(b, opts));
  }
  return parts.filter(Boolean).join('\n\n');
}

function renderBlock(block: Block, opts: PptxConfig, { labelled = false } = {}): string {
  switch (block.kind) {
    case 'heading':
      return block.text ? `${'#'.repeat(block.level)} ${escapeHeading(block.text)}` : '';
    case 'paragraph':
      return block.lines
        .map((l, i) => (labelled && i === 0 ? escapeInline(l) : escapeLine(l)))
        .join('\n');
    case 'list':
      return renderList(block.items, opts);
    case 'table':
      return renderTable(block.rows);
    default:
      return '';
  }
}

/**
 * Nested Markdown list. Indentation of a child = content column of its parent item
 * (marker width + 1), so mixed bullet/ordered nesting stays valid CommonMark.
 * Source levels are rebased (first item -> depth 0) and jumps are clamped to +1 depth.
 */
function renderList(items: ListItem[], opts: PptxConfig): string {
  const out: string[] = [];
  const stack: {
    level: number;
    indent: string;
    contentIndent: string;
    ordered: boolean;
    scheme: string | undefined;
    next: number;
    fresh: boolean;
  }[] = [];
  for (const item of items) {
    while (stack.length && stack[stack.length - 1].level > item.level) stack.pop();
    let top = stack[stack.length - 1];
    if (!top || top.level < item.level) {
      const indent = top ? top.contentIndent : '';
      top = {
        level: item.level,
        indent,
        contentIndent: indent,
        ordered: item.ordered,
        scheme: item.scheme,
        next: item.startAt ?? 1,
        fresh: true,
      };
      stack.push(top);
    } else if (top.ordered !== item.ordered || top.scheme !== item.scheme) {
      Object.assign(top, {
        ordered: item.ordered,
        scheme: item.scheme,
        next: item.startAt ?? 1,
      });
    }
    const marker = item.ordered ? `${top.next++}${opts.ORDERED_DELIMITER}` : opts.BULLET_MARKER;
    // An ordered sub-list may only interrupt its parent's paragraph when it starts at 1 (CommonMark 5.2)
    if (top.fresh && stack.length > 1 && item.ordered && marker !== `1${opts.ORDERED_DELIMITER}`) {
      out.push('');
    }
    top.fresh = false;
    top.contentIndent = top.indent + ' '.repeat(marker.length + 1);
    out.push(`${top.indent}${marker} ${escapeLine(item.lines[0])}`);
    for (const line of item.lines.slice(1)) out.push(`${top.contentIndent}${escapeLine(line)}`);
  }
  return out.join('\n');
}

function renderTable(rows: string[][]): string {
  const width = Math.max(...rows.map((r) => r.length));
  // escape pipes; an odd run of trailing backslashes would escape the delimiter pipe -> double the last one
  const cell = (c: string) =>
    escapeInline(c)
      .replace(/\|/g, '\\|')
      .replace(/\\+$/, (run) => (run.length % 2 ? `${run}\\` : run));
  const line = (r: string[]) =>
    `|${Array.from({ length: width }, (_, i) => cell(r[i] ?? '')).join('|')}|`;
  return [line(rows[0]), `|${Array(width).fill('-').join('|')}|`, ...rows.slice(1).map(line)].join(
    '\n'
  );
}

/* ------------------------------ minimal escaping ------------------------------ */

/** Inline: keep text from turning into raw HTML / entity references (viewer would drop or alter it). */
function escapeInline(text: string): string {
  return text.replace(/<(?=[A-Za-z/!?])/g, '\\<').replace(/&(?=#?[A-Za-z0-9]+;)/g, '\\&');
}

/** Block level: neutralise line starts that CommonMark/GFM would read as structure. */
function escapeLine(line: string): string {
  const s = escapeInline(line);
  if (/^#{1,6}(\s|$)/.test(s) || /^>/.test(s) || /^[-+*](\s|$)/.test(s)) return `\\${s}`;
  // thematic break, setext underline (any run of '=' or '-'), code fence
  if (/^(?:[-*_][ \t]*){3,}$/.test(s) || /^(=+|-+)[ \t]*$/.test(s) || /^(`{3,}|~{3,})/.test(s)) {
    return `\\${s}`;
  }
  if (s.includes('|') && /^\|?[ \t]*:?-+:?[ \t]*(\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/.test(s)) {
    return `\\${s}`;
  }
  const ordered = s.match(/^(\d{1,9})([.)])(\s|$)/);
  if (ordered) return `${ordered[1]}\\${s.slice(ordered[1].length)}`;
  return s;
}

/** Heading text: one line, inline escapes, and a trailing ' #...' must not be read as a closing sequence. */
function escapeHeading(text: string): string {
  return escapeInline(text.replace(/\s+/g, ' ').trim()).replace(/(\s)(#+)$/, '$1\\$2');
}

/* =============================== dingbat fonts =============================== */

// GENERATED (one-off script, not in the repo) from dingbat-to-unicode@1.0.1 (BSD-2-Clause, (c) Michael Williamson).
// Maps legacy "dingbat" font code points 0x20..0xFF (also stored as Private Use Area U+F020..U+F0FF)
// to Unicode. Index = code - 0x20; 0 = no mapping.
export const DINGBAT_FONTS = Object.freeze({
  FIRST_CODE: 0x20,
  LAST_CODE: 0xff,
  PUA_OFFSET: 0xf000,
  TABLES: Object.freeze<Record<string, readonly number[]>>({
    SYMBOL: [
      32, 33, 8704, 35, 8707, 37, 38, 8717, 40, 41, 42, 43, 44, 8722, 46, 47, 48, 49, 50, 51, 52,
      53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 8773, 913, 914, 935, 916, 917, 934, 915, 919, 921,
      977, 922, 923, 924, 925, 927, 928, 920, 929, 931, 932, 933, 962, 937, 926, 936, 918, 91, 8756,
      93, 8869, 95, 8254, 945, 946, 967, 948, 949, 966, 947, 951, 953, 981, 954, 955, 956, 957, 959,
      960, 952, 961, 963, 964, 965, 982, 969, 958, 968, 950, 123, 124, 125, 126, 0, 0, 0, 0, 0, 0,
      0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 8364, 978,
      8242, 8804, 8260, 8734, 402, 9827, 9830, 9829, 9824, 8596, 8592, 8593, 8594, 8595, 176, 177,
      8243, 8805, 215, 8733, 8706, 8226, 247, 8800, 8801, 8776, 8230, 9168, 9135, 8629, 8501, 8465,
      8476, 8472, 8855, 8853, 8709, 8745, 8746, 8835, 8839, 8836, 8834, 8838, 8712, 8713, 8736,
      8711, 174, 169, 8482, 8719, 8730, 8901, 172, 8743, 8744, 8660, 8656, 8657, 8658, 8659, 9674,
      12296, 174, 169, 8482, 8721, 9115, 9116, 9117, 9121, 9122, 9123, 9127, 9128, 9129, 9130,
      63743, 12297, 8747, 8992, 9134, 8993, 9118, 9119, 9120, 9124, 9125, 9126, 9131, 9132, 9133, 0,
    ],
    WINGDINGS: [
      32, 128393, 9986, 9985, 128083, 128365, 128366, 128367, 128383, 9990, 128386, 128387, 128234,
      128235, 128236, 128237, 128448, 128449, 128462, 128463, 128464, 128452, 8987, 128430, 128432,
      128434, 128435, 128436, 128427, 128428, 9991, 9997, 128398, 9996, 128399, 128077, 128078,
      9756, 9758, 9757, 9759, 128400, 9786, 128528, 9785, 128163, 128369, 127987, 127985, 9992,
      9788, 127778, 10052, 128326, 10014, 128328, 10016, 10017, 9770, 9775, 128329, 9784, 9800,
      9801, 9802, 9803, 9804, 9805, 9806, 9807, 9808, 9809, 9810, 9811, 128624, 128629, 9899,
      128318, 9724, 128911, 128912, 10065, 10066, 128927, 10731, 9670, 10070, 11049, 8999, 11193,
      8984, 127989, 127990, 128630, 128631, 9647, 127243, 10112, 10113, 10114, 10115, 10116, 10117,
      10118, 10119, 10120, 10121, 127244, 10122, 10123, 10124, 10125, 10126, 10127, 10128, 10129,
      10130, 10131, 128610, 128608, 128609, 128611, 128606, 128604, 128605, 128607, 8729, 8226,
      11037, 11096, 128902, 128904, 128906, 128907, 128319, 9642, 128910, 128961, 128965, 9733,
      128971, 128975, 128979, 128977, 11216, 8982, 11214, 11215, 11217, 10026, 10032, 128336,
      128337, 128338, 128339, 128340, 128341, 128342, 128343, 128344, 128345, 128346, 128347, 11184,
      11185, 11186, 11187, 11188, 11189, 11190, 11191, 128618, 128619, 128597, 128596, 128599,
      128598, 128592, 128593, 128594, 128595, 9003, 8998, 11160, 11162, 11161, 11163, 11144, 11146,
      11145, 11147, 129128, 129130, 129129, 129131, 129132, 129133, 129135, 129134, 129144, 129146,
      129145, 129147, 129148, 129149, 129151, 129150, 8678, 8680, 8679, 8681, 11012, 8691, 11009,
      11008, 11011, 11010, 129196, 129197, 128502, 10003, 128503, 128505, 0,
    ],
    'WINGDINGS 2': [
      32, 128394, 128395, 128396, 128397, 9988, 9984, 128382, 128381, 128453, 128454, 128455,
      128456, 128457, 128458, 128459, 128460, 128461, 128203, 128465, 128468, 128437, 128438,
      128439, 128440, 128429, 128431, 128433, 128402, 128403, 128408, 128409, 128410, 128411,
      128072, 128073, 128412, 128413, 128414, 128415, 128416, 128417, 128070, 128071, 128418,
      128419, 128401, 128500, 128504, 128501, 9745, 11197, 9746, 11198, 11199, 128711, 10680,
      128625, 128628, 128626, 128627, 8253, 128633, 128634, 128635, 128614, 128612, 128613, 128615,
      128602, 128600, 128601, 128603, 9450, 9312, 9313, 9314, 9315, 9316, 9317, 9318, 9319, 9320,
      9321, 9471, 10102, 10103, 10104, 10105, 10106, 10107, 10108, 10109, 10110, 10111, 0, 9737,
      127765, 9789, 9790, 11839, 10013, 128327, 128348, 128349, 128350, 128351, 128352, 128353,
      128354, 128355, 128356, 128357, 128358, 128359, 128616, 128617, 8901, 128900, 10625, 9679,
      9675, 128901, 128903, 128905, 8857, 10687, 128908, 128909, 9726, 9632, 9633, 128913, 128914,
      128915, 128916, 9635, 128917, 128918, 128919, 128920, 11049, 11045, 9671, 128922, 9672,
      128923, 128924, 128925, 128926, 11050, 11047, 9674, 128928, 9686, 9687, 11210, 11211, 11200,
      11201, 11039, 11202, 11043, 11042, 11203, 11204, 128929, 128930, 128931, 128932, 128933,
      128934, 128935, 128936, 128937, 128938, 128939, 128940, 128941, 128942, 128943, 128944,
      128945, 128946, 128947, 128948, 128949, 128950, 128951, 128952, 128953, 128954, 128955,
      128956, 128957, 128958, 128959, 128960, 128962, 128964, 128966, 128969, 128970, 10038, 128972,
      128974, 128976, 128978, 10041, 128963, 128967, 10031, 128973, 128980, 11212, 11213, 8251,
      8258, 0, 0, 0, 0, 0, 0,
    ],
    'WINGDINGS 3': [
      32, 11104, 11106, 11105, 11107, 11110, 11111, 11113, 11112, 11120, 11122, 11121, 11123, 11126,
      11128, 11131, 11133, 11108, 11109, 11114, 11116, 11115, 11117, 11085, 11168, 11169, 11170,
      11171, 11172, 11173, 11174, 11175, 11152, 11153, 11154, 11155, 11136, 11139, 11134, 11135,
      11140, 11142, 11141, 11143, 11151, 11149, 11150, 11148, 11118, 11119, 9099, 8996, 8963, 8997,
      9251, 9085, 8682, 11192, 129184, 129185, 129186, 129187, 129188, 129189, 129190, 129191,
      129192, 129193, 129194, 129195, 129104, 129106, 129105, 129107, 129108, 129109, 129111,
      129110, 129112, 129113, 9650, 9660, 9651, 9661, 9664, 9654, 9665, 9655, 9699, 9698, 9700,
      9701, 128896, 128898, 128897, 0, 128899, 11205, 11206, 11207, 11208, 11164, 11166, 11165,
      11167, 129040, 129042, 129041, 129043, 129044, 129046, 129045, 129047, 129048, 129050, 129049,
      129051, 129052, 129054, 129053, 129055, 129024, 129026, 129025, 129027, 129028, 129030,
      129029, 129031, 129032, 129034, 129033, 129035, 129056, 129058, 129060, 129062, 129064,
      129066, 129068, 129180, 129181, 129182, 129183, 129070, 129072, 129074, 129076, 129078,
      129080, 129082, 129081, 129083, 129176, 129178, 129177, 129179, 129084, 129086, 129085,
      129087, 129088, 129090, 129089, 129091, 129092, 129094, 129093, 129095, 11176, 11177, 11178,
      11179, 11180, 11181, 11182, 11183, 129120, 129122, 129121, 129123, 129124, 129125, 129127,
      129126, 129136, 129138, 129137, 129139, 129140, 129141, 129143, 129142, 129152, 129154,
      129153, 129155, 129156, 129157, 129159, 129158, 129168, 129170, 129169, 129171, 129172,
      129174, 129173, 129175, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    ],
    WEBDINGS: [
      32, 128375, 128376, 128370, 128374, 127942, 127894, 128391, 128488, 128489, 128496, 128497,
      127798, 127895, 128638, 128636, 128469, 128470, 128471, 9204, 9205, 9206, 9207, 9194, 9193,
      9198, 9197, 9208, 9209, 9210, 128474, 128499, 128736, 127959, 127960, 127961, 127962, 127964,
      127981, 127963, 127968, 127958, 127965, 128739, 128269, 127956, 128065, 128066, 127966,
      127957, 128740, 127967, 128755, 128364, 128363, 128360, 128264, 127892, 127893, 128492,
      128637, 128493, 128490, 128491, 11156, 10004, 128690, 11036, 128737, 128230, 128753, 11035,
      128657, 128712, 128745, 128752, 128968, 128372, 11044, 128741, 128660, 128472, 128473, 10067,
      128754, 128647, 128653, 9971, 10680, 8854, 128685, 128494, 9168, 128495, 128498, 0, 128697,
      128698, 128713, 128714, 128700, 128125, 127947, 9975, 127938, 127948, 127946, 127940, 127949,
      127950, 128664, 128480, 128738, 128176, 127991, 128179, 128106, 128481, 128482, 128483, 10031,
      128388, 128389, 128387, 128390, 128441, 128442, 128443, 128373, 128368, 128445, 128446,
      128203, 128466, 128467, 128366, 128218, 128478, 128479, 128451, 128450, 128444, 127917,
      127900, 127896, 127897, 127911, 128191, 127902, 128247, 127903, 127916, 128253, 128249,
      128254, 128251, 127898, 127899, 128250, 128187, 128421, 128422, 128423, 128377, 127918,
      128379, 128380, 128223, 128385, 128384, 128424, 128425, 128447, 128426, 128476, 128274,
      128275, 128477, 128229, 128228, 128371, 127779, 127780, 127781, 127782, 9729, 127784, 127783,
      127785, 127786, 127788, 127787, 127772, 127777, 128715, 128719, 127869, 127864, 128718,
      128717, 9413, 9855, 128710, 128392, 127891, 128484, 128485, 128486, 128487, 128746, 128063,
      128038, 128031, 128021, 128008, 128620, 128622, 128621, 128623, 128506, 127757, 127759,
      127758, 128330,
    ],
  }),
});

/** Unicode string for a dingbat font code (0x20..0xFF or U+F020..U+F0FF), or null if unknown. */
export function mapDingbat(fontName: string, codePoint: number): string | null {
  const table = DINGBAT_FONTS.TABLES[fontName.toUpperCase()];
  if (!table) return null;
  const code =
    codePoint >= DINGBAT_FONTS.PUA_OFFSET ? codePoint - DINGBAT_FONTS.PUA_OFFSET : codePoint;
  if (code < DINGBAT_FONTS.FIRST_CODE || code > DINGBAT_FONTS.LAST_CODE) return null;
  const mapped = table[code - DINGBAT_FONTS.FIRST_CODE];
  return mapped ? String.fromCodePoint(mapped) : null;
}

export const isDingbatFont = (fontName: string | null | undefined): fontName is string =>
  Boolean(fontName && DINGBAT_FONTS.TABLES[fontName.toUpperCase()]);
