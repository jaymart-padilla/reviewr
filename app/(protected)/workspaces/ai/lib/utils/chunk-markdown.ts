/**
 * Splits normalized Markdown into passages for embedding and search, preserving source locations.
 *
 * Normalized Markdown + filename + chunk limits
 * → separate pages, when page markers exist
 * → reduce links/images to their visible text
 * → identify headings, paragraphs, lists, tables, and code
 * → split oversized content at suitable boundaries
 * → assemble chunks and add limited overlapping text
 * → merge small neighboring pages when allowed
 * → attach section labels, embedding titles, and token estimates
 * → return chunk records
 *
 * - chunkMarkdown / chunkPage: split content around headings, blocks, sentences, and words.
 * - packAtoms / overlapStart: combine neighboring pieces and repeat limited preceding context.
 * - tableAtoms / codeAtoms / rebase: preserve useful Markdown structure when splitting.
 * - mergeSmallPages: combine small neighboring pages when size and section boundaries allow.
 * - buildChunkRecords / formatSection / formatEmbeddingTitle: prepare source labels and embedding context.
 * - linksToText: retain link text and image descriptions without their destinations in chunk records.
 *
 * Sizes use local token estimates by default, or string length when `sizeUnit` is 'chars'.
 * Used by document indexing (splitting documents into chunks and storing their text and embeddings for search); embedding requests and database writes happen elsewhere.
 * Server-only by application policy; the parsing and splitting logic uses no DOM or Node built-ins.
 */
import 'server-only';
import {
  applyEdits,
  endOf,
  parseMarkdown,
  splitPages,
  startOf,
  walk,
  type MarkdownNode,
  type MarkdownRoot,
  type MarkdownVisitor,
  type TextEdit,
} from '@/app/(protected)/workspaces/lib/markdown/markdown-core.mjs';
import {
  estimateTokens,
  isLowSurrogate,
  TOKEN_ESTIMATE,
  tokenPrefixSums,
  tokenSum,
  type TokenWeights,
} from '@/app/(protected)/workspaces/lib/markdown/token-estimate.mjs';
import { CHUNK_SIZING, type ChunkConfig } from '@/app/(protected)/workspaces/ai/model-limits';

type SizeUnit = 'tokens' | 'chars';
type LinkPolicy = 'keep' | 'text';

/** chunkMarkdown's tunables (CHUNK_DEFAULTS). */
interface ChunkTunables {
  sizeUnit: SizeUnit;
  tokenEstimate: TokenWeights;
  mergeAcrossHeadings: boolean;
  dropHeadingOnlyChunks: boolean;
  mergePagesBelow: number;
  sectionBarrierMaxPageShare: number;
  linkPolicy: LinkPolicy;
  repeatTableHeader: boolean;
  tableHeaderMaxShare: number;
  headingTextMaxLength: number;
  abbreviations: readonly string[];
}

/** chunkSize / chunkOverlap are required; every tunable falls back to CHUNK_DEFAULTS. */
export type ChunkMarkdownOptions = Partial<Omit<ChunkTunables, 'tokenEstimate'>> & {
  chunkSize: number;
  chunkOverlap: number;
  tokenEstimate?: Partial<TokenWeights>;
};

interface ResolvedChunkConfig extends ChunkTunables {
  chunkSize: number;
  chunkOverlap: number;
  abbreviationSet: Set<string>;
  /** chunkSize minus the overlap: what packing may fill. */
  budget: number;
}

export interface MarkdownChunk {
  content: string;
  pageNumber: number | null;
  /** Last page of the chunk (= pageNumber unless small pages were merged). */
  pageEnd: number | null;
  headingPath: string[];
  lastHeadingPath: string[];
}

/** One document_chunks row's content and metadata, before embedding. */
export interface ChunkRecord {
  content: string;
  pageNumber: number | null;
  pageEnd: number | null;
  section: string;
  embeddingTitle: string;
  tokenEstimate: number;
  headingPath: string[];
}

/** The chunk config fields the records depend on (deriveChunkConfig output; mergeFloorTokens 0 = no page merging). */
export type RecordChunkConfig = Pick<ChunkConfig, 'chunkTokens' | 'overlapTokens' | 'titleTokens'> &
  Partial<Pick<ChunkConfig, 'mergeFloorTokens'>>;

export type ChunkContext = typeof CHUNK_CONTEXT;
export type ChunkRecordPolicy = typeof CHUNK_RECORD_POLICY;

/** A contiguous source range [start, end) with the strength of the boundary before it. */
interface Atom {
  start: number;
  end: number;
  strength: number;
  /** Context repeated before / after the slice (a table header, a code fence). */
  prefix: string;
  suffix: string;
  prefixSize: number;
  suffixSize: number;
  /** Heading path at the atom (texts, outermost first). */
  path: string[] | null;
}

type AtomRange = [number, number];

/** A chunk of one page (materialize). */
interface PageChunk extends Omit<MarkdownChunk, 'pageEnd'> {
  headingOnly: boolean;
}

/** A page chunk while chunkMarkdown merges pages (the flags are dropped before it returns). */
interface WorkingChunk extends PageChunk {
  pageEnd: number | null;
  /** Depth of the heading the page starts with (first chunk of a page only). */
  startDepth: number | null;
  firstOfPage: boolean;
  lastOfPage: boolean;
  size?: number;
}

interface HeadingState {
  /** Heading path carried across pages. */
  path: { depth: number; text: string }[];
  /** Depth of the document's top-level headings (Infinity until a heading is seen). */
  topDepth: number;
}

interface PageContext {
  src: string;
  config: ResolvedChunkConfig;
  budget: number;
  span: (a: number, b: number) => number;
  measure: (text: string) => number;
}

type TextLevel = 'sentence' | 'line' | 'clause' | 'word';
type SourceRange = { start: number; end: number };
type Slice = SourceRange & { strength: number };

/** walk() from any node: markdown-core types the entry as the root, the walk itself starts anywhere. */
const walkFrom = walk as (node: MarkdownNode, visitor: MarkdownVisitor) => void;

/** Bump when chunk boundaries or content change for the same markdown (stored per row; a resumed job compares it). */
export const CHUNKER_VERSION = 'a1-3';

/** What the stored chunk rows get (buildChunkRecords); chunkMarkdown's own defaults keep the source as is. */
export const CHUNK_RECORD_POLICY: Readonly<{ linkPolicy: LinkPolicy }> = Object.freeze({
  linkPolicy: 'text',
});

/** Section label (citations) and embedding title (retrieval context) bounds. */
export const CHUNK_CONTEXT = Object.freeze({
  pathSeparator: ' > ',
  /** Innermost headings kept in the section label. */
  sectionMaxDepth: 2,
  sectionMaxChars: 120,
  /** A chunk that runs over several sibling sections cites the range 'First – Last' under their common parent. */
  sectionRangeSeparator: ' \u{2013} ',
  /** Section of a chunk without any heading above it; {k} = 1-based chunk position, {n} = chunks in the document. */
  fallbackSectionTemplate: 'Part {k} of {n}',
  titleFileNameMaxChars: 80,
  /** 'Lecture 3.pdf' -> 'Lecture 3' in the embedding title (the extension carries no meaning). */
  stripFileExtension: true,
  /** Headings the chunk content already starts with (e.g. a slide title) are not repeated in the title. */
  titleOmitsLeadingHeadings: true,
  ellipsis: '\u{2026}',
});

// chunkSize / chunkOverlap have NO defaults: they come from deriveChunkConfig(model limits) (ai/model-limits.ts).
export const CHUNK_DEFAULTS: Readonly<ChunkTunables> = Object.freeze({
  sizeUnit: 'tokens', // 'tokens' (estimateTokens, see token-estimate.mjs) | 'chars'
  tokenEstimate: TOKEN_ESTIMATE,
  mergeAcrossHeadings: true, // small sibling sections may share a chunk (fewer embedding calls)
  dropHeadingOnlyChunks: true, // only when the next chunk carries their headings in its headingPath (else kept)
  mergePagesBelow: 0, // merge consecutive pages while the chunk is below this size (0 = never; records: mergeFloorTokens)
  // Headings of the document's top level stop a page merge unless more than this share of pages starts with one
  // (then they are page/slide titles, not sections).
  sectionBarrierMaxPageShare: 0.25,
  linkPolicy: 'keep', // 'keep' | 'text' (links and images reduced to their text, reference definitions dropped)
  repeatTableHeader: true,
  tableHeaderMaxShare: 0.4, // never repeat a header larger than this share of the budget
  headingTextMaxLength: 80,
  abbreviations: [
    'e.g',
    'i.e',
    'al',
    'cf',
    'vs',
    'viz',
    'approx',
    'ca',
    'resp',
    'dr',
    'mr',
    'mrs',
    'ms',
    'prof',
    'st',
    'jr',
    'sr',
    'fig',
    'figs',
    'eq',
    'eqs',
    'no',
    'nos',
    'vol',
    'pp',
    'p',
    'ch',
    'sec',
    'jan',
    'feb',
    'mar',
    'apr',
    'jun',
    'jul',
    'aug',
    'sep',
    'sept',
    'oct',
    'nov',
    'dec',
    'inc',
    'ltd',
    'co',
  ],
});

/** Boundary strengths (higher = better place to split). */
export const STRENGTH = Object.freeze({
  hard: 0,
  word: 1,
  clause: 2,
  line: 3,
  sentence: 4,
  row: 5, // table row, code line
  nested: 6, // block inside a list item
  item: 7, // list item, block inside a blockquote
  block: 10, // top-level block
  heading: (depth: number) => 20 - depth, // h1 = 19 ... h6 = 14
});
const SECTION = STRENGTH.heading(6);
const TEXT_LEVELS: readonly TextLevel[] = ['sentence', 'line', 'clause', 'word'];
const PROTECTED_INLINE = new Set<string>([
  'inlineCode',
  'link',
  'linkReference',
  'image',
  'imageReference',
  'html',
  'emphasis',
  'strong',
  'delete',
  'footnoteReference',
]);
// indentation, '>' and list markers only: a chunk starting after such a prefix is re-based
const CONTAINER_ONLY = /^[ \t>]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+[ \t>]*)*$/;

// ---------------------------------------------------------------- public API

/**
 * Rows for document_chunks + the embedding call (link text only; small pages merged at chunkConfig.mergeFloorTokens).
 * markdown = normalized, validated markdown.
 */
export function buildChunkRecords(
  markdown: string,
  {
    fileName,
    chunkConfig,
  }: {
    fileName: string;
    chunkConfig: RecordChunkConfig;
  },
  context: ChunkContext = CHUNK_CONTEXT,
  policy: ChunkRecordPolicy = CHUNK_RECORD_POLICY
): ChunkRecord[] {
  const chunks = chunkMarkdown(markdown, {
    chunkSize: chunkConfig.chunkTokens,
    chunkOverlap: chunkConfig.overlapTokens,
    mergePagesBelow: chunkConfig.mergeFloorTokens ?? 0,
    linkPolicy: policy.linkPolicy,
  });
  const titleBudget = chunkConfig.titleTokens - CHUNK_SIZING.TITLE_FORMAT_OVERHEAD_TOKENS;
  const baseName = documentTitle(fileName, context);
  return chunks.map((chunk, i) => ({
    content: chunk.content,
    pageNumber: chunk.pageNumber,
    pageEnd: chunk.pageEnd,
    section: chunk.headingPath.length
      ? formatSection(chunk.headingPath, chunk.lastHeadingPath, context)
      : context.fallbackSectionTemplate
          .replace('{k}', String(i + 1))
          .replace('{n}', String(chunks.length)),
    embeddingTitle: formatEmbeddingTitle(baseName, titlePath(chunk, context), titleBudget, context),
    tokenEstimate: estimateTokens(chunk.content),
    headingPath: chunk.headingPath,
  }));
}

const LEADING_HEADINGS = /^(?:#{1,6} [^\n]*(?:\n+|$))*/;
/** Heading line -> comparable plain text (markers, emphasis/code marks, escapes and spacing removed). */
const plainHeading = (text: string) =>
  text
    .replace(/^#{1,6}\s+|\s+#+\s*$/g, '')
    .replace(/[\\*_`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

/**
 * Heading path for the embedding title: without the innermost headings the content itself starts with (matched by
 * text: a merged chunk may start with several slide titles, of which only the first is on its path).
 */
function titlePath(chunk: MarkdownChunk, context: ChunkContext): string[] {
  if (!context.titleOmitsLeadingHeadings) return chunk.headingPath;
  // the pattern matches the empty string, so exec never returns null
  const leading = new Set(
    LEADING_HEADINGS.exec(chunk.content)![0]
      .split('\n')
      .filter((line) => line.startsWith('#'))
      .map(plainHeading)
  );
  let path = chunk.headingPath;
  while (path.length > 0 && leading.has(plainHeading(path[path.length - 1])))
    path = path.slice(0, -1);
  return path;
}

/**
 * 'A > B' from the innermost headings, within sectionMaxDepth / sectionMaxChars. When the chunk ends in another
 * section than it starts in, the label is the common parent path + 'First – Last' (never a section it is not in).
 */
export function formatSection(
  firstPath: readonly string[],
  lastPath: readonly string[] = firstPath,
  context: ChunkContext = CHUNK_CONTEXT
): string {
  let common = 0;
  while (
    common < firstPath.length &&
    common < lastPath.length &&
    firstPath[common] === lastPath[common]
  )
    common++;
  let span: string[];
  if (common === firstPath.length || common === lastPath.length) {
    span = firstPath.slice(0, common);
  } else {
    const range = `${firstPath[common]}${context.sectionRangeSeparator}${lastPath[common]}`;
    span = [...firstPath.slice(0, common), range];
  }
  let path = span.slice(-context.sectionMaxDepth);
  let label = path.join(context.pathSeparator);
  while (label.length > context.sectionMaxChars && path.length > 1) {
    path = path.slice(1); // drop the outermost heading first: the innermost one says the most
    label = path.join(context.pathSeparator);
  }
  return truncate(label, context.sectionMaxChars, context);
}

/** File name + heading path within `budget` estimated tokens; the file name alone when there is no path. */
export function formatEmbeddingTitle(
  baseName: string,
  headingPath: readonly string[],
  budget: number,
  context: ChunkContext = CHUNK_CONTEXT
): string {
  let path = headingPath;
  let title = [baseName, ...path].join(context.pathSeparator);
  while (estimateTokens(title) > budget && path.length > 1) {
    path = path.slice(1);
    title = [baseName, ...path].join(context.pathSeparator);
  }
  while (estimateTokens(title) > budget && title.length > context.ellipsis.length + 1) {
    title = truncate(title, title.length - 1, context);
  }
  return title;
}

function documentTitle(fileName: string, context: ChunkContext): string {
  const name = context.stripFileExtension ? fileName.replace(/\.[A-Za-z0-9]{1,5}$/, '') : fileName;
  return truncate(name.replace(/\s+/g, ' ').trim(), context.titleFileNameMaxChars, context);
}

function truncate(text: string, maxChars: number, context: ChunkContext): string {
  return text.length > maxChars
    ? `${text.slice(0, maxChars - context.ellipsis.length).trimEnd()}${context.ellipsis}`
    : text;
}

/** markdown = normalized markdown (page markers optional). */
export function chunkMarkdown(markdown: string, options: ChunkMarkdownOptions): MarkdownChunk[] {
  const config = resolveChunkConfig(options);
  const state: HeadingState = { path: [], topDepth: Infinity }; // heading path ([{ depth, text }]) carried across pages
  let chunks: WorkingChunk[] = [];
  const pageStartDepths: (number | null)[] = []; // per non-empty page with a number: depth of the heading it starts with, or null
  for (const page of splitPages(markdown)) {
    const src = config.linkPolicy === 'text' ? linksToText(page.content) : page.content;
    if (src.trim() === '') continue;
    const { chunks: own, startDepth } = chunkPage(src, page.pageNumber, state, config);
    if (page.pageNumber !== null) pageStartDepths.push(startDepth);
    own.forEach((chunk, k) =>
      chunks.push({
        ...chunk,
        pageEnd: page.pageNumber,
        startDepth: k === 0 ? startDepth : null,
        firstOfPage: k === 0,
        lastOfPage: k === own.length - 1,
      })
    );
  }
  if (config.mergePagesBelow > 0) {
    chunks = mergeSmallPages(
      chunks,
      config,
      sectionBarrierDepth(pageStartDepths, state.topDepth, config)
    );
  }
  // A heading-only chunk (title-only slide, heading at a page end) is dropped only when the next chunk
  // carries the same headings in its path; otherwise (end of document, next section at the same level,
  // a document that is only headings) it is kept so no text is lost.
  const carried = (chunk: WorkingChunk, next: WorkingChunk | undefined) =>
    next && chunk.headingPath.every((heading, i) => next.headingPath[i] === heading);
  return chunks
    .filter(
      (chunk, i) =>
        !(config.dropHeadingOnlyChunks && chunk.headingOnly && carried(chunk, chunks[i + 1]))
    )
    .map(({ content, pageNumber, headingPath, lastHeadingPath, pageEnd }) => ({
      content,
      pageNumber,
      headingPath,
      lastHeadingPath,
      pageEnd,
    })); // the working flags are dropped
}

// ---------------------------------------------------------------- page merging

const PAGE_JOIN = '\n\n';

/** Depth of the headings that start a top-level section, or null when no heading stops a page merge. */
function sectionBarrierDepth(
  pageStartDepths: readonly (number | null)[],
  topDepth: number,
  config: ResolvedChunkConfig
): number | null {
  if (!Number.isFinite(topDepth) || pageStartDepths.length === 0) return null;
  const starting = pageStartDepths.filter((depth) => depth === topDepth).length;
  return starting / pageStartDepths.length <= config.sectionBarrierMaxPageShare ? topDepth : null;
}

/** The last chunk of a page and the first chunk of a later page, the later page not starting a top-level section. */
const isPageBoundary = (last: WorkingChunk, next: WorkingChunk, barrierDepth: number | null) =>
  last.lastOfPage &&
  next.firstOfPage &&
  last.pageEnd !== null &&
  next.pageNumber !== null &&
  next.pageNumber > last.pageEnd &&
  !(barrierDepth !== null && next.startDepth === barrierDepth);

function mergeSmallPages(
  chunks: readonly WorkingChunk[],
  config: ResolvedChunkConfig,
  barrierDepth: number | null
): WorkingChunk[] {
  const measure =
    config.sizeUnit === 'chars'
      ? (text: string) => text.length
      : (text: string) => tokenSum(text, config.tokenEstimate);
  const merged: (WorkingChunk & { size: number })[] = [];
  for (const chunk of chunks) {
    const last = merged.at(-1);
    if (last && last.size < config.mergePagesBelow && isPageBoundary(last, chunk, barrierDepth)) {
      const content = `${last.content}${PAGE_JOIN}${chunk.content}`;
      const size = measure(content);
      if (size <= config.chunkSize) {
        Object.assign(last, {
          content,
          size,
          pageEnd: chunk.pageEnd,
          lastHeadingPath: chunk.lastHeadingPath,
          lastOfPage: chunk.lastOfPage,
          headingOnly: last.headingOnly && chunk.headingOnly,
        });
        continue;
      }
    }
    merged.push({ ...chunk, size: measure(chunk.content) });
  }
  return merged;
}

// ---------------------------------------------------------------- link policy

/** Inline links/images, full/collapsed references and definitions; shortcut references need a definition. */
const LINK_SYNTAX = /\]\(|\]\[|\]:/;
const LINK_NODES = new Set<string>([
  'link',
  'linkReference',
  'image',
  'imageReference',
  'definition',
]);
type ImageNode = Extract<MarkdownNode, { type: 'image' | 'imageReference' }>;
const isImage = (node: MarkdownNode): node is ImageNode =>
  node.type === 'image' || node.type === 'imageReference';

/** Links -> their text, images -> their alt text, reference definitions removed; everything else unchanged. */
export function linksToText(src: string): string {
  if (!LINK_SYNTAX.test(src)) return src;
  const edits: TextEdit[] = [];
  walk(parseMarkdown(src), (node) => {
    if (!LINK_NODES.has(node.type)) return undefined;
    edits.push({ start: startOf(node), end: endOf(node), text: linkText(node, src) });
    return 'skip';
  });
  return edits.length ? applyEdits(src, edits) : src;
}

/** A link's own source text with nested images reduced to their alt text (links cannot nest). */
function linkText(node: MarkdownNode, src: string): string {
  if (node.type === 'definition') return '';
  if (isImage(node)) return node.alt ?? '';
  const children = 'children' in node ? node.children : [];
  if (children.length === 0) return '';
  const parts: string[] = [];
  let cursor = startOf(children[0]);
  walkFrom(node, (child) => {
    if (child === node || !isImage(child)) return undefined;
    parts.push(src.slice(cursor, startOf(child)), child.alt ?? '');
    cursor = endOf(child);
    return 'skip';
  });
  parts.push(src.slice(cursor, endOf(children[children.length - 1])));
  return parts.join('');
}

const MIN_PACKING_BUDGET = 8;
/** Most of the budget a heading, or a run of glued headings, may take (a longer heading is chunked as text). */
const HEADING_MAX_BUDGET_SHARE = 0.5;
/** Characters before a '.' searched for the word it ends (abbreviation check). */
const ABBREVIATION_LOOKBACK_CHARS = 24;

export function resolveChunkConfig(options: ChunkMarkdownOptions): ResolvedChunkConfig {
  const merged = {
    ...CHUNK_DEFAULTS,
    ...options,
    tokenEstimate: { ...TOKEN_ESTIMATE, ...(options.tokenEstimate ?? {}) },
  };
  if (!Number.isFinite(merged.chunkSize) || !Number.isFinite(merged.chunkOverlap)) {
    throw new TypeError(
      'chunkSize and chunkOverlap are required (use deriveChunkConfig from ai/model-limits.ts)'
    );
  }
  const config: ResolvedChunkConfig = {
    ...merged,
    abbreviationSet: new Set(merged.abbreviations),
    budget: merged.chunkSize - Math.max(0, merged.chunkOverlap),
  };
  if (config.budget < MIN_PACKING_BUDGET)
    throw new Error('chunkSize is too small for chunkOverlap');
  return config;
}

// ---------------------------------------------------------------- page pipeline

/** startDepth = depth of a heading the page starts with. */
function chunkPage(
  src: string,
  pageNumber: number | null,
  state: HeadingState,
  config: ResolvedChunkConfig
): { chunks: PageChunk[]; startDepth: number | null } {
  const ctx = makeContext(src, config);
  const tree = parseMarkdown(src);
  const first = tree.children[0];
  const startDepth = first?.type === 'heading' ? first.depth : null;
  const atoms = pageAtoms(tree, ctx, state);
  const chunks: PageChunk[] = [];
  if (atoms.length === 0) return { chunks, startDepth };
  const ranges = packAtoms(atoms, ctx);
  ranges.forEach(([i, j], k) => {
    const overlapFrom = k > 0 ? overlapStart(atoms, i, ctx) : null;
    const chunk = materialize(atoms, i, j, overlapFrom, ctx, pageNumber);
    if (chunk) chunks.push(...enforceLimit(chunk, ctx));
  });
  return { chunks, startDepth };
}

function makeContext(src: string, config: ResolvedChunkConfig): PageContext {
  const estimate = config.sizeUnit === 'chars' ? null : config.tokenEstimate;
  const sums = estimate ? tokenPrefixSums(src, estimate) : null;
  return {
    src,
    config,
    budget: config.budget,
    span: sums ? (a, b) => sums[b] - sums[a] : (a, b) => b - a,
    measure: estimate ? (text) => tokenSum(text, estimate) : (text) => text.length,
  };
}

function makeAtom(
  ctx: PageContext,
  start: number,
  end: number,
  strength: number,
  prefix = '',
  suffix = ''
): Atom {
  return {
    start,
    end,
    strength,
    prefix,
    suffix,
    prefixSize: ctx.measure(prefix),
    suffixSize: ctx.measure(suffix),
    path: null,
  };
}

const rangeSize = (atoms: readonly Atom[], i: number, j: number, ctx: PageContext) =>
  ctx.span(atoms[i].start, atoms[j].end) + atoms[i].prefixSize + atoms[j].suffixSize;

// ---------------------------------------------------------------- atoms

function pageAtoms(tree: MarkdownRoot, ctx: PageContext, state: HeadingState): Atom[] {
  const atoms: Atom[] = [];
  let pending: Atom | null = null; // heading(s) waiting to be glued to the next atom
  const pathTexts = () => state.path.map((h) => h.text);
  const push = (atom: Atom) => {
    atom.path = pathTexts();
    if (pending) {
      const glued = {
        ...atom,
        start: pending.start,
        strength: Math.max(atom.strength, pending.strength),
      };
      const fits =
        atom.prefix === '' && ctx.span(glued.start, glued.end) + glued.suffixSize <= ctx.budget;
      atoms.push(fits ? glued : pending);
      pending = null;
      if (fits) return;
    }
    atoms.push(atom);
  };
  for (const node of tree.children) {
    if (node.type === 'heading') {
      state.topDepth = Math.min(state.topDepth, node.depth);
      state.path = [
        ...state.path.filter((h) => h.depth < node.depth),
        { depth: node.depth, text: headingText(node, ctx) },
      ];
      const strength = STRENGTH.heading(node.depth);
      if (ctx.span(startOf(node), endOf(node)) > ctx.budget * HEADING_MAX_BUDGET_SHARE) {
        // absurdly long heading: treat as text
        if (pending) atoms.push(pending);
        pending = null;
        blockAtoms(node, strength, ctx).forEach(push);
        continue;
      }
      if (
        pending &&
        ctx.span(pending.start, endOf(node)) <= ctx.budget * HEADING_MAX_BUDGET_SHARE
      ) {
        pending.end = endOf(node);
        pending.path = pathTexts();
      } else {
        if (pending) atoms.push(pending);
        pending = { ...makeAtom(ctx, startOf(node), endOf(node), strength), path: pathTexts() };
      }
      continue;
    }
    blockAtoms(node, STRENGTH.block, ctx).forEach(push);
  }
  if (pending) atoms.push(pending);
  return atoms;
}

function blockAtoms(node: MarkdownNode, strength: number, ctx: PageContext): Atom[] {
  const start = startOf(node);
  const end = endOf(node);
  if (ctx.span(start, end) <= ctx.budget) return [makeAtom(ctx, start, end, strength)];
  switch (node.type) {
    case 'list':
      return node.children.flatMap((item, k) =>
        blockAtoms(item, k === 0 ? strength : STRENGTH.item, ctx)
      );
    case 'listItem':
    case 'blockquote':
    case 'footnoteDefinition':
      return containerAtoms(node, strength, ctx);
    case 'table':
      return tableAtoms(node, strength, ctx);
    case 'code':
      return codeAtoms(node, strength, ctx);
    default:
      return textAtoms(start, end, strength, protectedRanges(node), ctx);
  }
}

type ContainerNode = Extract<
  MarkdownNode,
  { type: 'listItem' | 'blockquote' | 'footnoteDefinition' }
>;
type TableNode = Extract<MarkdownNode, { type: 'table' }>;
type CodeNode = Extract<MarkdownNode, { type: 'code' }>;

function containerAtoms(node: ContainerNode, strength: number, ctx: PageContext): Atom[] {
  if (!node.children.length) return textAtoms(startOf(node), endOf(node), strength, [], ctx);
  const childStrength = node.type === 'blockquote' ? STRENGTH.item : STRENGTH.nested;
  const atoms = node.children.flatMap((child, k) =>
    blockAtoms(child, k === 0 ? strength : childStrength, ctx)
  );
  // keep the container marker ('- ', '1. ', '> ') with the first child
  atoms[0] = makeAtom(
    ctx,
    startOf(node),
    atoms[0].end,
    atoms[0].strength,
    atoms[0].prefix,
    atoms[0].suffix
  );
  return atoms;
}

function tableAtoms(table: TableNode, strength: number, ctx: PageContext): Atom[] {
  const { src, config } = ctx;
  const start = startOf(table);
  const rows = table.children;
  const atLineStart = start === 0 || src[start - 1] === '\n';
  const headerLineEnd = src.indexOf('\n', endOf(rows[0]));
  const delimiterEnd = headerLineEnd === -1 ? -1 : src.indexOf('\n', headerLineEnd + 1);
  const header = delimiterEnd === -1 ? null : src.slice(start, delimiterEnd);
  const usable =
    config.repeatTableHeader &&
    atLineStart &&
    rows.length > 1 &&
    header !== null &&
    ctx.measure(header) <= ctx.budget * config.tableHeaderMaxShare;
  if (!usable) return textAtoms(start, endOf(table), strength, [], ctx, ['line', 'word']);
  const atoms: Atom[] = [];
  rows.slice(1).forEach((row, k) => {
    const rowStart = k === 0 ? start : startOf(row);
    const prefix = k === 0 ? '' : `${header}\n`;
    const atom = makeAtom(ctx, rowStart, endOf(row), k === 0 ? strength : STRENGTH.row, prefix);
    if (ctx.span(atom.start, atom.end) + atom.prefixSize <= ctx.budget) atoms.push(atom);
    else atoms.push(...textAtoms(rowStart, endOf(row), atom.strength, [], ctx, ['word'])); // giant row
  });
  return atoms;
}

function codeAtoms(code: CodeNode, strength: number, ctx: PageContext): Atom[] {
  const { src } = ctx;
  const start = startOf(code);
  const end = endOf(code);
  const raw = src.slice(start, end);
  const lines: SourceRange[] = [];
  for (let offset = start; offset <= end; ) {
    const newline = src.indexOf('\n', offset);
    const lineEnd = newline === -1 || newline > end ? end : newline;
    lines.push({ start: offset, end: lineEnd });
    offset = lineEnd + 1;
  }
  const fence = /^([`~]{3,})[^\n]*/.exec(raw);
  let first = 0;
  let last = lines.length - 1;
  let open = '';
  let close = '';
  if (fence) {
    open = `${fence[0].trim()}\n`;
    close = `\n${fence[1]}`;
    first = 1;
    const lastLine = src.slice(lines[last].start, lines[last].end).replace(/^[ \t>]*/, '');
    if (last > 0 && lastLine.startsWith(fence[1])) last -= 1;
  }
  const atoms: Atom[] = [];
  for (let k = first; k <= last; k++) {
    const atomStart = k === first ? start : lines[k].start;
    const atomEnd = k === last ? end : lines[k].end;
    const prefix = k === first ? '' : open;
    const suffix = k === last ? '' : close;
    const lineStrength = k === first ? strength : STRENGTH.row;
    const atom = makeAtom(ctx, atomStart, atomEnd, lineStrength, prefix, suffix);
    if (ctx.span(atomStart, atomEnd) + atom.prefixSize + atom.suffixSize <= ctx.budget) {
      atoms.push(atom);
      continue;
    }
    // a single line longer than the budget: hard slices, each still wrapped in the fence
    const room = ctx.budget - ctx.measure(open) - ctx.measure(close);
    hardSlices(atomStart, atomEnd, lineStrength, ctx, room).forEach((slice) =>
      atoms.push(
        makeAtom(
          ctx,
          slice.start,
          slice.end,
          slice.strength,
          slice.start === atomStart ? prefix : open,
          slice.end === atomEnd ? suffix : close
        )
      )
    );
  }
  return atoms.length ? atoms : textAtoms(start, end, strength, [], ctx);
}

/** Paragraph-like text: sentence > soft line > clause > word > hard. */
function textAtoms(
  start: number,
  end: number,
  strength: number,
  protect: readonly SourceRange[],
  ctx: PageContext,
  levels: readonly TextLevel[] = TEXT_LEVELS
): Atom[] {
  const atoms: Atom[] = [];
  const split = (s: number, e: number, level: number, str: number): void => {
    if (ctx.span(s, e) <= ctx.budget) {
      atoms.push(makeAtom(ctx, s, e, str));
      return;
    }
    if (level >= levels.length) {
      atoms.push(
        ...hardSlices(s, e, str, ctx, ctx.budget).map((a) =>
          makeAtom(ctx, a.start, a.end, a.strength)
        )
      );
      return;
    }
    const cuts = boundaries(levels[level], s, e, protect, ctx);
    if (cuts.length === 0) {
      split(s, e, level + 1, str);
      return;
    }
    const points = [s, ...cuts, e];
    for (let k = 0; k < points.length - 1; k++)
      split(points[k], points[k + 1], level + 1, k === 0 ? str : STRENGTH[levels[level]]);
  };
  split(start, end, 0, strength);
  return atoms;
}

const BOUNDARY_PATTERNS: Record<TextLevel, RegExp> = {
  // terminator(s), closing quotes/brackets, whitespace; CJK terminators need no whitespace
  sentence:
    /(?:[.!?\u{2026}]+["'\u{201D}\u{2019})\]\u{00BB}*_]*\s+|[\u{3002}\u{FF01}\u{FF1F}]+[\u{300D}\u{300F}\u{FF09}"\u{201D}\u{2019}]*\s*)(?=\S)/gu,
  line: /\n[ \t>]*(?=\S)/g,
  clause: /[,;:\u{3001}\u{FF0C}\u{FF1B}\u{FF1A}]\s*(?=\S)/gu,
  word: /\s+(?=\S)/g,
};

/** Positions p (s < p < e) where a new piece may start, outside protected inline ranges. */
function boundaries(
  level: TextLevel,
  s: number,
  e: number,
  protect: readonly SourceRange[],
  ctx: PageContext
): number[] {
  const { src, config } = ctx;
  const text = src.slice(s, e);
  const cuts: number[] = [];
  for (const match of text.matchAll(BOUNDARY_PATTERNS[level])) {
    const p = s + match.index + match[0].length;
    if (p <= s || p >= e) continue;
    if (protect.some((r) => r.start < p && p < r.end)) continue;
    if (
      level === 'sentence' &&
      !/[\u{3002}\u{FF01}\u{FF1F}]/u.test(match[0]) &&
      !isSentenceStart(src, s + match.index, p, config)
    )
      continue;
    cuts.push(p);
  }
  return cuts;
}

/** Latin-script sentence boundary checks: next char not lowercase, previous word not an abbreviation. */
function isSentenceStart(
  src: string,
  terminatorAt: number,
  p: number,
  config: ResolvedChunkConfig
): boolean {
  if (/\p{Ll}/u.test(src[p])) return false;
  if (src[terminatorAt] !== '.') return true; // '!', '?', '…'
  const word = /[\p{L}\p{N}.]*$/u
    .exec(src.slice(Math.max(0, terminatorAt - ABBREVIATION_LOOKBACK_CHARS), terminatorAt))![0]
    .toLowerCase(); // matches the empty string: never null
  if (word === '') return true;
  if (/^\p{L}$/u.test(word)) return false; // initial: "B. Alberts"
  return !config.abbreviationSet.has(word);
}

function hardSlices(
  s: number,
  e: number,
  strength: number,
  ctx: PageContext,
  room: number
): Slice[] {
  const slices: Slice[] = [];
  let a = s;
  while (a < e) {
    let b = a;
    while (b < e && ctx.span(a, b + 1) <= room) b++;
    if (b === a) b = a + 1;
    while (b < e && b > a + 1 && isGraphemeContinuation(ctx.src, b)) b--;
    slices.push({ start: a, end: b, strength: a === s ? strength : STRENGTH.hard });
    a = b;
  }
  return slices;
}

/** Cutting before index i would split a surrogate pair, a combining sequence or a ZWJ emoji. */
function isGraphemeContinuation(src: string, i: number): boolean {
  if (isLowSurrogate(src.charCodeAt(i))) return true;
  if (src.charCodeAt(i - 1) === 0x200d) return true;
  return /^[\p{M}\u{200D}\u{FE0E}\u{FE0F}\u{1F3FB}-\u{1F3FF}]/u.test(src.slice(i, i + 2));
}

function protectedRanges(node: MarkdownNode): SourceRange[] {
  const ranges: SourceRange[] = [];
  walkFrom(node, (child) => {
    if (child !== node && PROTECTED_INLINE.has(child.type)) {
      ranges.push({ start: startOf(child), end: endOf(child) });
      return 'skip';
    }
  });
  return ranges;
}

function headingText(node: MarkdownNode, ctx: PageContext): string {
  const parts: string[] = [];
  walkFrom(node, (child) => {
    if (child.type === 'text' || child.type === 'inlineCode') parts.push(child.value);
    if (child.type === 'image' || child.type === 'imageReference') return 'skip';
  });
  const text = parts.join('').replace(/\s+/g, ' ').trim();
  const max = ctx.config.headingTextMaxLength;
  return text.length > max
    ? `${text.slice(0, max - CHUNK_CONTEXT.ellipsis.length)}${CHUNK_CONTEXT.ellipsis}`
    : text;
}

// ---------------------------------------------------------------- packing

function packAtoms(atoms: readonly Atom[], ctx: PageContext): AtomRange[] {
  const { mergeAcrossHeadings } = ctx.config;
  const mergeGreedy = (parts: readonly AtomRange[]) => {
    const merged: AtomRange[] = [];
    for (const part of parts) {
      const last = merged.at(-1);
      const crossesHeading = atoms[part[0]].strength >= SECTION;
      if (
        last &&
        (mergeAcrossHeadings || !crossesHeading) &&
        rangeSize(atoms, last[0], part[1], ctx) <= ctx.budget
      )
        last[1] = part[1];
      else merged.push([part[0], part[1]]);
    }
    return merged;
  };
  const hasSectionStart = (i: number, j: number) =>
    atoms.slice(i + 1, j + 1).some((a) => a.strength >= SECTION);
  const pack = (i: number, j: number): AtomRange[] => {
    const fits = rangeSize(atoms, i, j, ctx) <= ctx.budget;
    if (i === j || (fits && (mergeAcrossHeadings || !hasSectionStart(i, j)))) return [[i, j]];
    let strongest = -1;
    for (let k = i + 1; k <= j; k++) strongest = Math.max(strongest, atoms[k].strength);
    const parts: AtomRange[] = [];
    let from = i;
    for (let k = i + 1; k <= j; k++) {
      if (atoms[k].strength === strongest) {
        parts.push(...pack(from, k - 1));
        from = k;
      }
    }
    parts.push(...pack(from, j));
    return mergeGreedy(parts);
  };
  return pack(0, atoms.length - 1);
}

// ---------------------------------------------------------------- overlap

/** Start offset of the overlap for the chunk beginning at atom i (null = no overlap). */
function overlapStart(atoms: readonly Atom[], i: number, ctx: PageContext): number | null {
  const max = ctx.config.chunkOverlap;
  const first = atoms[i];
  if (max <= 0 || first.strength >= SECTION || first.prefix !== '') return null; // new section / repeated context
  let best: number | null = null;
  for (let k = i - 1; k >= 0; k--) {
    const atom = atoms[k];
    if (atom.prefix !== '' || atom.suffix !== '') break; // table rows / code lines
    if (ctx.span(atom.start, first.start) <= max) {
      best = atom.start;
      if (atom.strength >= SECTION) break; // never reach into the previous section
      continue;
    }
    const sentence = trailingSentenceStart(atom, first.start, max, ctx);
    if (sentence !== null) best = sentence;
    break;
  }
  return best;
}

/** Earliest sentence start inside `atom` whose tail up to `limit` fits `max` and is balanced markdown. */
function trailingSentenceStart(
  atom: Atom,
  limit: number,
  max: number,
  ctx: PageContext
): number | null {
  const cuts = boundaries('sentence', atom.start, atom.end, [], ctx);
  for (const p of cuts) {
    if (ctx.span(p, limit) > max) continue;
    if (isBalancedInline(ctx.src.slice(p, limit))) return p;
  }
  return null;
}

const isBalancedInline = (text: string) =>
  count(text, '`') % 2 === 0 &&
  count(text, '[') === count(text, ']') &&
  count(text, '(') === count(text, ')') &&
  count(text, '**') % 2 === 0;
const count = (text: string, needle: string) => text.split(needle).length - 1;

// ---------------------------------------------------------------- materialize

function materialize(
  atoms: readonly Atom[],
  i: number,
  j: number,
  overlapFrom: number | null,
  ctx: PageContext,
  pageNumber: number | null
): PageChunk | null {
  const first = atoms[i];
  const last = atoms[j];
  const start = overlapFrom ?? first.start;
  const prefix = overlapFrom === null ? first.prefix : '';
  const content = `${prefix}${rebase(ctx.src, start, last.end)}${last.suffix}`.replace(/\s+$/, '');
  if (content.trim() === '') return null;
  const headingOnly = /^(?:#{1,6} [^\n]*\n*)+$/.test(content);
  return {
    content,
    pageNumber,
    headingPath: first.path ?? [],
    lastHeadingPath: last.path ?? [],
    headingOnly,
  };
}

/** Slice [start,end); a start right after container syntax ('  ', '> ', '- ') is re-based to stay valid. */
export function rebase(src: string, start: number, end: number): string {
  const lineStart = src.lastIndexOf('\n', start - 1) + 1;
  const linePrefix = src.slice(lineStart, start);
  if (!CONTAINER_ONLY.test(linePrefix)) return src.slice(start, end); // starts mid-sentence
  const text = src.slice(lineStart, end);
  const indent = /^ */.exec(text)![0].length; // matches the empty string: never null
  if (indent === 0) return text;
  const dedent = new RegExp(`^ {0,${indent}}`);
  return text
    .split('\n')
    .map((line) => line.replace(dedent, ''))
    .join('\n');
}

/** Guarantee: no chunk exceeds chunkSize (re-split by words/hard slices; should not trigger). */
function enforceLimit(chunk: PageChunk, ctx: PageContext): PageChunk[] {
  if (ctx.measure(chunk.content) <= ctx.config.chunkSize) return [chunk];
  const sub = makeContext(chunk.content, ctx.config);
  sub.budget = ctx.config.chunkSize;
  return textAtoms(0, chunk.content.length, 0, [], sub, ['line', 'word']).map((a) => ({
    ...chunk,
    content: chunk.content.slice(a.start, a.end).trim(),
  }));
}
