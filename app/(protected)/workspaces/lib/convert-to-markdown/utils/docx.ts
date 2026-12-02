/**
 * DOCX -> compact GFM markdown. Runs in browsers (main thread or Worker) and in Node.
 * Converts DOCX bytes into Markdown through Mammoth, with package checks and Word-specific preparation.
 *
 * - locateParts / prepareMammoth: reads required parts with size/depth checks, prepares content,
 *   and builds a reduced archive without images.
 * - buildStyleMap / transformDocument: maps Word styles to headings, quotes, and code formatting.
 * - docxToHtml / docxToMarkdown: converts the prepared archive to HTML, then Markdown,
 *   and reports omitted page headers/footers.
 *
 * Uses shared helpers for XML preparation and Markdown rendering; shared normalization runs afterward.
 */
import mammoth from 'mammoth';
import JSZip from 'jszip';
import {
  CONVERSION_ERROR_CODES as CODES,
  CONVERSION_PHASES as PHASES,
  ConversionError,
  createBudgetGuard,
  toConversionError,
  truncateExample,
  type ConverterRunOptions,
} from '@/app/(protected)/workspaces/lib/convert-to-markdown/contract';
import { htmlToMarkdown } from '@/app/(protected)/workspaces/lib/convert-to-markdown/utils/docx-html-to-markdown';
import {
  diagramDataRelIds,
  effectiveOutlineLevel,
  prepassWordXml,
  readStyles,
  smartArtItems,
  type DiagramItem,
  type WordStyle,
} from '@/app/(protected)/workspaces/lib/convert-to-markdown/utils/docx-prepass';
import {
  OOXML_PACKAGE,
  decodeEntities,
  exceedsXmlDepth,
  openOoxmlPackage,
  parseXml,
  relsPathOf,
  type PartReader,
  type XmlElement,
  type XmlNode,
} from '@/app/(protected)/workspaces/lib/convert-to-markdown/utils/ooxml';

export const DOCX_CONSTANTS = Object.freeze({
  // Checked in order; the first matching mapping wins (mammoth semantics), defaults come after these.
  BASE_STYLE_MAP: Object.freeze([
    // generated navigation lists duplicate the headings (or are useless without page numbers)
    "p[style-name='TOC Heading'] => !",
    "p[style-name^='toc '] => !",
    "p[style-name='table of figures'] => !",
    "p[style-name='table of authorities'] => !",
    "p[style-name='index heading'] => !",
    "p[style-name^='index '] => !",
    "p[style-name='Title'] => h1:fresh",
    "p[style-name='Subtitle'] => p:fresh", // not a section heading: never invent headings
    "p[style-name='Quote'] => blockquote > p:fresh",
    "p[style-name='Intense Quote'] => blockquote > p:fresh",
    "p[style-name='Block Text'] => blockquote > p:fresh",
    "p[style-name^='Code'] => pre:separator('\\n')",
    "p[style-name='Source Code'] => pre:separator('\\n')",
    "p[style-name='HTML Preformatted'] => pre:separator('\\n')",
    "p[style-name='Macro Text'] => pre:separator('\\n')",
    "p[style-name='reviewr code block'] => pre:separator('\\n')",
    "r[style-name='Verbatim Char'] => code",
    "r[style-name='HTML Code'] => code",
    "r[style-name='HTML Typewriter'] => code",
    "r[style-name='reviewr code'] => code",
    "p[style-name='heading 7'] => h6:fresh",
    "p[style-name='heading 8'] => h6:fresh",
    "p[style-name='heading 9'] => h6:fresh",
    // mammoth's defaults stop at list level 5
    'p:unordered-list(6) => ul|ol > li > ul|ol > li > ul|ol > li > ul|ol > li > ul|ol > li > ul > li:fresh',
    'p:ordered-list(6) => ul|ol > li > ul|ol > li > ul|ol > li > ul|ol > li > ul|ol > li > ol > li:fresh',
  ]),
  // Paragraph styles whose outline level must not turn them into headings (already handled above).
  NO_OUTLINE_HEADING: /^(?:toc |toc heading$|index |title$|subtitle$|table of )/i,
  MAX_HEADING_LEVEL: 6,
  MONOSPACE_FONTS:
    /^(?:courier(?: new)?|consolas|menlo|monaco|lucida console|lucida sans typewriter|source code pro|fira (?:code|mono)|jetbrains mono|dejavu sans mono|liberation mono|cascadia (?:code|mono)|roboto mono|inconsolata|ubuntu mono|sf mono|andale mono|noto (?:sans )?mono|ibm plex mono|oCR A Extended)$/i,
  // If most paragraphs are monospace, the font is a document-wide design choice, not code.
  MAX_MONOSPACE_PARAGRAPH_SHARE: 0.5,
  CODE_PARAGRAPH_STYLE: 'reviewr code block',
  CODE_RUN_STYLE: 'reviewr code',
  OFFICE_DOCUMENT_REL: /\/officeDocument$/,
  // Parts mammoth 1.13.0 reads besides the main document (docx-reader.js findPartPaths: relationship type, else word/<name>.xml).
  MAMMOTH_PART_NAMES: Object.freeze(['comments', 'endnotes', 'footnotes', 'numbering', 'styles']),
  // WordprocessingML parts that also get the pre-pass (mammoth reads their text).
  PREPASS_PART_NAMES: Object.freeze(['footnotes', 'endnotes']),
  // Page headers/footers: mammoth never reads them; their text is reported in a warning (user decision 2026-10-13).
  HEADER_FOOTER_REL: /\/(?:header|footer)$/,
  WARNING_EXAMPLE_MAX_CHARS: 60,
});

const D = DOCX_CONSTANTS;
const escapeStyleName = (name: string) => name.replace(/\\/g, '\\\\').replace(/'/g, "\\'");

/** One OPC relationship of a part. */
interface Relationship {
  id: string;
  type: string;
  target: string;
  external: boolean;
}

/** Where the parts mammoth and the converter read live (see locateParts). */
export interface DocxParts {
  document: string;
  dir: string;
  rels: Relationship[];
  notes: string[];
  styles: string | null;
  contentParts: string[];
  mammothParts: string[];
}

/** mammoth's document model, as far as the transform below reads it. */
interface MammothElement {
  type: string;
  value?: string;
  children?: MammothElement[];
  styleId?: string | null;
  styleName?: string | null;
  font?: string | null;
  numbering?: unknown;
}

type MammothElementTransform = (element: MammothElement) => MammothElement;

/** mammoth.transforms (documented API, left out of mammoth's typings). */
const mammothTransforms = (
  mammoth as unknown as {
    transforms: {
      getDescendantsOfType(element: MammothElement, type: string): MammothElement[];
      paragraph(transform: MammothElementTransform): MammothElementTransform;
      run(transform: MammothElementTransform): MammothElementTransform;
    };
  }
).transforms;

/* ------------------------------- package parts ------------------------------- */

const isElement = (node: XmlNode): node is XmlElement => typeof node !== 'string';

function readRelationships(xml: string | null): Relationship[] {
  if (!xml) return [];
  const root = parseXml(xml).children.find(isElement);
  if (!root) return [];
  return root.children
    .filter((c): c is XmlElement => isElement(c) && c.name.endsWith('Relationship'))
    .map((c) => ({
      id: c.attrs.Id || '',
      type: c.attrs.Type || '',
      target: c.attrs.Target || '',
      external: c.attrs.TargetMode === 'External',
    }));
}

function resolveTarget(baseDir: string, target: string): string {
  if (target.startsWith('/')) return target.slice(1);
  const parts = (baseDir ? `${baseDir}/${target}` : target).split('/');
  const out: string[] = [];
  for (const p of parts) {
    if (p === '..') out.pop();
    else if (p && p !== '.') out.push(p);
  }
  return out.join('/');
}

const isPartName = (name: string | null | undefined): name is string => Boolean(name);

/** Main document part, its relationships and every other part mammoth will read (same lookup rules as mammoth). */
export async function locateParts(reader: PartReader): Promise<DocxParts> {
  const root = readRelationships(await reader.text('_rels/.rels'));
  const main = root.find((r) => D.OFFICE_DOCUMENT_REL.test(r.type) && !r.external);
  const document =
    main && reader.has(resolveTarget('', main.target))
      ? resolveTarget('', main.target)
      : 'word/document.xml';
  const dir = document.includes('/') ? document.slice(0, document.lastIndexOf('/')) : '';
  const rels = readRelationships(await reader.text(relsPathOf(document))).filter(
    (r) => !r.external
  );
  const byName: Record<string, string | null> = {};
  for (const name of D.MAMMOTH_PART_NAMES) {
    const target = rels
      .filter((r) => r.type.endsWith(`/${name}`))
      .map((r) => resolveTarget(dir, r.target))
      .find(reader.has);
    byName[name] = target || (reader.has(`word/${name}.xml`) ? `word/${name}.xml` : null);
  }
  const contentParts = [document, ...D.MAMMOTH_PART_NAMES.map((n) => byName[n])].filter(isPartName);
  return {
    document,
    dir,
    rels,
    notes: D.PREPASS_PART_NAMES.map((n) => byName[n]).filter(isPartName),
    styles: byName.styles,
    contentParts,
    // everything mammoth may open: content types, package rels, the parts above and their rels
    mammothParts: [
      '[Content_Types].xml',
      '_rels/.rels',
      ...contentParts.flatMap((p) => [p, relsPathOf(p)]),
    ].filter(reader.has),
  };
}

/* --------------------------------- style map --------------------------------- */

export function buildStyleMap(styles: Map<string, WordStyle>): string[] {
  const derived: string[] = [];
  for (const style of styles.values()) {
    if (style.type !== 'paragraph' || D.NO_OUTLINE_HEADING.test(style.name)) continue;
    const level = effectiveOutlineLevel(styles, style.id);
    if (level === null || level < 0 || level > 8) continue;
    derived.push(
      `p[style-name='${escapeStyleName(style.name)}'] => h${Math.min(level + 1, D.MAX_HEADING_LEVEL)}:fresh`
    );
  }
  return [...D.BASE_STYLE_MAP, ...derived];
}

/* ---------------------------- mammoth document transform ---------------------------- */

const runText = (run: MammothElement) =>
  mammothTransforms
    .getDescendantsOfType(run, 'text')
    .map((t) => t.value)
    .join('');
const isMonospace = (run: MammothElement) =>
  Boolean(run.font && D.MONOSPACE_FONTS.test(run.font.trim()));
const isHeadingLike = (p: MammothElement) =>
  /^(?:heading|title|toc)/i.test(p.styleName || '') || /^(?:Heading|Title)/.test(p.styleId || '');

function isCodeParagraph(p: MammothElement): boolean {
  if (p.numbering || isHeadingLike(p)) return false;
  const runs = mammothTransforms.getDescendantsOfType(p, 'run').filter((r) => runText(r).trim());
  return runs.length > 0 && runs.every(isMonospace);
}

/** Monospace paragraphs -> code blocks, monospace runs -> inline code (unless the whole document is monospace). */
export function transformDocument(document: MammothElement): MammothElement {
  const paragraphs = mammothTransforms
    .getDescendantsOfType(document, 'paragraph')
    .filter((p) => runText(p).trim());
  const code = paragraphs.filter(isCodeParagraph).length;
  if (!code || code / paragraphs.length > D.MAX_MONOSPACE_PARAGRAPH_SHARE) return document;
  const withBlocks = mammothTransforms.paragraph((p) =>
    isCodeParagraph(p) ? { ...p, styleId: null, styleName: D.CODE_PARAGRAPH_STYLE } : p
  )(document);
  return mammothTransforms.run((r) =>
    isMonospace(r) && runText(r).trim() && !r.styleName ? { ...r, styleName: D.CODE_RUN_STYLE } : r
  )(withBlocks);
}

/* ------------------------------------ entry ------------------------------------ */

const TEXT_ELEMENT = /<(?:[A-Za-z_][\w.-]*:)?t(?:\s[^>]*)?>([^<]*)</g;
const ENTITY = /&#?\w+;/g;
/** Characters inside text elements (w:t, m:t, a:t; entities counted as written): a cheap pre-mammoth size estimate. */
export function estimateTextChars(xml: string): number {
  let n = 0;
  for (const m of xml.matchAll(TEXT_ELEMENT)) n += m[1].length;
  return n;
}

/**
 * Text of the runs mammoth will read, for the early budget check (run AFTER the pre-pass, which already removed
 * hidden text, tracked moves and TOC/placeholder controls): mc:Choice branches are skipped (mammoth reads the
 * mc:Fallback copy of a text box, so counting both doubled its text) and entities are blanked.
 */
export function readableRunText(xml: string): string {
  const parts: string[] = [];
  for (const segment of outsideChoiceBranches(xml)) {
    for (const m of segment.matchAll(TEXT_ELEMENT)) parts.push(m[1].replace(ENTITY, ' '));
  }
  return parts.join(' ');
}

/** `xml` minus every <prefix:Choice>...</prefix:Choice> range (linear: each search starts after the last range). */
function outsideChoiceBranches(xml: string): string[] {
  const open = /<([A-Za-z_][\w.-]*:)?Choice[\s>]/g;
  const segments: string[] = [];
  let pos = 0;
  for (let m = open.exec(xml); m; m = open.exec(xml)) {
    const close = xml.indexOf(`</${m[1] ?? ''}Choice>`, m.index);
    if (close < 0) break;
    segments.push(xml.slice(pos, m.index));
    pos = close;
    open.lastIndex = close;
  }
  segments.push(xml.slice(pos));
  return segments;
}

/** STORE zip holding only the given (already inflated, size-checked) parts: media never get read or copied. */
function buildMammothZip(texts: Map<string, string>): Promise<Uint8Array> {
  const out = new JSZip();
  for (const [name, text] of texts) out.file(name, text);
  return out.generateAsync({ type: 'uint8array', compression: 'STORE' });
}

const mammothInput = (bytes: Uint8Array) => ({
  arrayBuffer: bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength
  ) as ArrayBuffer, // browser build
  buffer: bytes, // Node build (lib/unzip.js only reads `buffer`)
});

/** What docxToMarkdown returns: the converter contract (ConverterResult), a .docx has no page count. */
export interface DocxResult {
  markdown: string;
  pageCount: null;
  warnings: string[];
}

/**
 * tokenBudget = workspace tokens left: early reject (OVER_BUDGET) BEFORE mammoth runs, from a lower bound of the
 * text mammoth will read (contract.ts); the exact budget check still runs on the final markdown.
 * onProgress({ phase }) reports 'reading' (mammoth) and 'layout' (html -> markdown).
 * warnings: page headers/footers left out.
 * @throws {ConversionError} always typed (EMPTY | ENCRYPTED | LEGACY_FORMAT | WRONG_FORMAT | CORRUPT | TOO_LARGE |
 *   TOO_COMPLEX | OVER_BUDGET | CONVERSION_FAILED)
 */
export async function docxToMarkdown(
  data: Uint8Array | ArrayBuffer,
  limits: ConverterRunOptions = {}
): Promise<DocxResult> {
  limits.onProgress?.({ phase: PHASES.READING });
  const { html, diagrams, headerFooterText } = await docxToHtml(data, limits);
  limits.onProgress?.({ phase: PHASES.LAYOUT });
  try {
    const markdown = htmlToMarkdown(html, { diagrams });
    return {
      markdown,
      pageCount: null,
      warnings: headerFooterWarnings(headerFooterText),
    };
  } catch (error) {
    throw toConversionError(
      error,
      CODES.CONVERSION_FAILED,
      'The document could not be converted to Markdown'
    );
  }
}

/** Steps 1-5: bytes -> mammoth HTML (exported for tests and comparisons). */
export async function docxToHtml(data: Uint8Array | ArrayBuffer, limits: ConverterRunOptions = {}) {
  const { input, options, diagrams, headerFooterText } = await prepareMammoth(data, limits);
  let result;
  try {
    result = await mammoth.convertToHtml(mammothInput(input), options);
  } catch (error) {
    throw toConversionError(error, CODES.CORRUPT, 'The .docx could not be read');
  }
  return { html: result.value, diagrams, headerFooterText };
}

function headerFooterWarnings(text: string | null): string[] {
  if (!text) return [];
  const example = truncateExample(text, D.WARNING_EXAMPLE_MAX_CHARS);
  return [`Page headers and footers are not included, for example "${example}".`];
}

/** Text of the first page header/footer that has letters (null if none or unreadable: it only feeds a warning). */
async function readHeaderFooterText(reader: PartReader, parts: DocxParts): Promise<string | null> {
  for (const rel of parts.rels.filter((r) => D.HEADER_FOOTER_REL.test(r.type))) {
    const name = resolveTarget(parts.dir, rel.target);
    if (!reader.has(name)) continue;
    try {
      const paragraphs = (await reader.text(name))!.split(/<\/(?:[A-Za-z_][\w.-]*:)?p>/);
      const text = paragraphs
        .map((p) => [...p.matchAll(TEXT_ELEMENT)].map((m) => m[1]).join(''))
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (/\p{L}/u.test(text)) return decodeEntities(text);
    } catch {
      // over a size cap or damaged: no warning
    }
  }
  return null;
}

/** Steps 1-4: validated, pre-passed, size-checked parts as a mammoth input + the mammoth options. */
export async function prepareMammoth(
  data: Uint8Array | ArrayBuffer,
  limits: ConverterRunOptions = {}
) {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  const { reader } = await openOoxmlPackage(bytes, 'docx');
  try {
    return await prepareChecked(reader, limits);
  } catch (error) {
    throw toConversionError(error, CODES.CORRUPT, 'The .docx could not be read');
  }
}

async function prepareChecked(reader: PartReader, limits: ConverterRunOptions) {
  const parts = await locateParts(reader);
  if (!reader.has(parts.document)) {
    throw new ConversionError(CODES.WRONG_FORMAT, 'The file has no Word document part.');
  }

  // every listed part exists (mammothParts is filtered by reader.has), so each text is a string
  const texts = new Map<string, string>();
  for (const name of parts.mammothParts) texts.set(name, (await reader.text(name))!);
  for (const name of parts.contentParts) {
    if (exceedsXmlDepth(texts.get(name)!)) {
      throw new ConversionError(
        CODES.TOO_COMPLEX,
        `The document part ${name} is nested more than ${OOXML_PACKAGE.MAX_XML_DEPTH} levels deep.`
      );
    }
  }
  const styles = readStyles(parts.styles ? texts.get(parts.styles) : null);
  const diagrams: DiagramItem[][] = [];
  const budget = createBudgetGuard(limits);
  for (const name of [parts.document, ...parts.notes]) {
    const xml = texts.get(name)!;
    const context =
      name === parts.document ? { diagrams: await loadDiagrams(reader, parts, xml, diagrams) } : {};
    const fixed = prepassWordXml(xml, context);
    if (fixed !== xml) texts.set(name, fixed);
    budget.add(readableRunText(fixed)); // OVER_BUDGET here, before mammoth (the expensive step) runs
  }
  const options = {
    styleMap: buildStyleMap(styles),
    includeEmbeddedStyleMap: false, // an uploaded file must not steer the conversion
    externalFileAccess: false,
    convertImage: mammoth.images.imgElement(async () => ({ src: '' })), // never reads the image bytes
    transformDocument,
  };
  const headerFooterText = await readHeaderFooterText(reader, parts);
  return {
    input: await buildMammothZip(texts),
    options,
    diagrams,
    headerFooterText,
  };
}

/** SmartArt data parts referenced by the main document -> outline items; returns relId -> index into `out`. */
async function loadDiagrams(
  reader: PartReader,
  parts: DocxParts,
  documentXml: string,
  out: DiagramItem[][]
): Promise<Map<string, number>> {
  const index = new Map<string, number>();
  for (const relId of diagramDataRelIds(documentXml)) {
    const rel = parts.rels.find((r) => r.id === relId);
    const path = rel && resolveTarget(parts.dir, rel.target);
    if (!path || !reader.has(path) || index.has(relId)) continue;
    const xml = (await reader.text(path))!;
    if (exceedsXmlDepth(xml)) continue; // a damaged diagram is skipped, not fatal
    const items = smartArtItems(xml);
    if (!items.length) continue;
    index.set(relId, out.length);
    out.push(items);
  }
  return index;
}

export { mammothInput };
