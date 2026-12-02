/**
 * Configures Markdown rendering for individual document-viewer segments.
 * Props for react-markdown's <Markdown> in MarkdownDocumentView (one render per segment, see split-segments.ts):
 *
 * File type + settings → select plugins and components → render page dividers, text, and footnotes.
 *
 * - createViewerProps / buildRemarkPlugins: enable GFM, TXT line breaks, and viewer-specific plugins.
 * - remarkPageMarkers: turn page comments into labeled Page/Slide dividers with navigation targets.
 * - remarkRawHtmlAsText: keep raw HTML visible as literal text rather than interpreting it as markup.
 * - buildComponents: control links, show image descriptions without fetching images, and wrap tables.
 * - rehypeFootnoteLabels / segmentClobberPrefix: preserve note labels and keep segment footnote IDs unique.
 *
 * Client-safe configuration; downloading, segment splitting, and deferred mounting happen elsewhere.
 */
import { createElement } from 'react';
import type { Components, Options } from 'react-markdown';
import remarkBreaks from 'remark-breaks';
import remarkGfm from 'remark-gfm';
import type { Element, Nodes as HastNodes, Root as HastRoot } from 'hast';
import type { Root as MdastRoot } from 'mdast';
import { parsePageMarker } from '@/app/(protected)/workspaces/lib/markdown/markdown-core.mjs';
import type { ViewerSegment } from '@/app/(protected)/workspaces/lib/file-viewer/split-segments';
import type { DocumentType } from '@/app/(protected)/workspaces/constants';

/* ------------------------------ viewer props ------------------------------ */

export interface ViewerSettings {
  gfm: boolean;
  breaksForFileTypes: readonly DocumentType[];
  pageLabelByFileType: Readonly<Partial<Record<DocumentType, string>>>;
  pageMarkers: boolean;
  pageMarkerOptions: Readonly<PageMarkerOptions>;
  skipHtml: boolean;
  rawHtmlBlocksAsText: boolean;
  customComponents: boolean;
  showImageAlt: boolean;
  imageAltPrefix: string;
  linkTarget: string;
  linkRel: string;
  footnoteLabels: boolean;
  clobberPrefix: string;
  classNames: Readonly<{ imageAlt: string; tableWrap: string; disabledLink: string }>;
}

export const VIEWER_CONSTANTS = Object.freeze<ViewerSettings>({
  /** GFM tables/strikethrough/autolink literals/task lists (contract dialect). */
  gfm: true,
  /**
   * Render single newlines inside a paragraph as <br> only for these source types (TXT keeps soft line breaks in
   * the stored markdown at zero token cost; converter output uses real paragraphs / hard breaks).
   */
  breaksForFileTypes: Object.freeze(['txt'] as const),
  /** Divider label per source type (PPTX markers are slide numbers). */
  pageLabelByFileType: Object.freeze({ pptx: 'Slide ' }),
  /** Convert '<!-- page:N -->' lines into "Page N" dividers. */
  pageMarkers: true,
  /** Options forwarded to remarkPageMarkers (e.g. idPrefix per document). */
  pageMarkerOptions: Object.freeze({}),
  /**
   * false (react-markdown default): any other raw HTML is shown as inert literal text.
   * true would silently DELETE it (content loss, e.g. '<div>' in a web-dev PDF).
   */
  skipHtml: false,
  /** Show remaining block-level raw HTML as its own inert text paragraph (class md-raw-html). */
  rawHtmlBlocksAsText: true,
  /** false = plain react-markdown element rendering. */
  customComponents: true,
  /** Images are never fetched (text-only app, avoids tracking pixels); alt text is shown instead. */
  showImageAlt: true,
  imageAltPrefix: 'Image: ',
  /** External links open in a new tab; in-page anchors ('#...', e.g. footnotes) never do. */
  linkTarget: '_blank',
  linkRel: 'noopener noreferrer nofollow',
  /** Show each footnote's own label ('3'), not GFM's per-render counter (segments restart it at 1). */
  footnoteLabels: true,
  /** remark-rehype id prefix (footnote ids); one per segment keeps ids unique on the page. */
  clobberPrefix: 'user-content-',
  classNames: Object.freeze({
    imageAlt: 'md-image-alt',
    tableWrap: 'md-table-wrap',
    disabledLink: 'md-link-disabled',
  }),
});

/** What MarkdownDocumentView spreads onto <Markdown>. */
export type ViewerProps = Pick<
  Options,
  'remarkPlugins' | 'rehypePlugins' | 'remarkRehypeOptions' | 'skipHtml' | 'components'
>;

/** Any VIEWER_CONSTANTS key, plus the document's file type (documents.file_type). */
export type ViewerPropsOverrides = Partial<ViewerSettings> & { fileType: DocumentType };

type PluginList = NonNullable<Options['remarkPlugins']>;

/** Props for <Markdown>; `overrides` replaces any VIEWER_CONSTANTS key. */
export function createViewerProps(overrides: ViewerPropsOverrides): ViewerProps {
  const { fileType, ...rest } = overrides;
  const base: ViewerSettings = { ...VIEWER_CONSTANTS, ...rest };
  const labelPrefix = base.pageLabelByFileType[fileType];
  const settings = {
    ...base,
    breaks: base.breaksForFileTypes.includes(fileType),
    pageMarkerOptions: labelPrefix
      ? { labelPrefix, ...base.pageMarkerOptions }
      : base.pageMarkerOptions,
  };
  return {
    remarkPlugins: buildRemarkPlugins(settings),
    rehypePlugins: settings.footnoteLabels
      ? [[rehypeFootnoteLabels, { clobberPrefix: settings.clobberPrefix }]]
      : [],
    remarkRehypeOptions: { clobberPrefix: settings.clobberPrefix },
    skipHtml: settings.skipHtml,
    components: buildComponents(settings),
  };
}

/** Id prefix of one segment (unique footnote ids when several segments are on the page). */
export const segmentClobberPrefix = (
  segment: Pick<ViewerSegment, 'key'>,
  base = VIEWER_CONSTANTS.clobberPrefix
) => `${base}${segment.key}-`;

function buildRemarkPlugins(settings: ViewerSettings & { breaks: boolean }): PluginList {
  const plugins: PluginList = [];
  if (settings.gfm) plugins.push(remarkGfm);
  if (settings.breaks) plugins.push(remarkBreaks);
  if (settings.pageMarkers) plugins.push([remarkPageMarkers, settings.pageMarkerOptions]);
  if (settings.rawHtmlBlocksAsText) plugins.push(remarkRawHtmlAsText); // after page markers
  return plugins;
}

function buildComponents(settings: ViewerSettings): Components | undefined {
  if (!settings.customComponents) return undefined; // plain react-markdown defaults
  return {
    a: ({ node: _node, href, children, ...rest }) => {
      // defaultUrlTransform blanked an unsafe URL (javascript:, data:, ...): keep the text, drop the link
      if (!href) {
        return createElement('span', { className: settings.classNames.disabledLink }, children);
      }
      if (href.startsWith('#')) return createElement('a', { ...rest, href }, children);
      return createElement(
        'a',
        { ...rest, href, target: settings.linkTarget, rel: settings.linkRel },
        children
      );
    },
    img: ({ alt }) =>
      settings.showImageAlt && alt
        ? createElement(
            'span',
            { className: settings.classNames.imageAlt },
            `[${settings.imageAltPrefix}${alt}]`
          )
        : null,
    table: ({ node: _node, ...rest }) =>
      createElement(
        'div',
        { className: settings.classNames.tableWrap },
        createElement('table', rest)
      ),
  };
}

/* ------------------------------ remark plugins ------------------------------ */

/** The fields the remark plugins read and write: they rewrite parents of several mdast types and add custom nodes. */
interface MarkdownTreeNode {
  type: string;
  value?: unknown;
  position?: unknown;
  data?: unknown;
  children?: MarkdownTreeNode[];
}

export interface PageMarkerViewSettings {
  blockTagName: string;
  inlineTagName: string;
  blockParentTypes: readonly string[];
  className: string;
  inlineClassName: string;
  idPrefix: string | null;
  labelPrefix: string;
  nodeType: string;
}

export type PageMarkerOptions = Partial<PageMarkerViewSettings>;

export const PAGE_MARKER_VIEW = Object.freeze<PageMarkerViewSettings>({
  /** Element used for markers that sit between blocks (root, list item, blockquote). */
  blockTagName: 'div',
  /** Element used if a marker ever appears inside inline content (paragraph, table cell...). */
  inlineTagName: 'span',
  /** mdast parent types in which a block element (<div>) is valid HTML. */
  blockParentTypes: Object.freeze(['root', 'blockquote', 'listItem']),
  className: 'page-marker',
  inlineClassName: 'page-marker page-marker--inline',
  /** id = idPrefix + N, used for "jump to page" from citations. null disables ids. */
  idPrefix: 'page-',
  /** Visible label = labelPrefix + N ('Slide ' for PPTX). */
  labelPrefix: 'Page ',
  /** Custom mdast node type that replaces the matched `html` node. */
  nodeType: 'pageMarker',
});

/** A marker's replacement; mdast-util-to-hast turns unknown nodes carrying hName/hProperties/hChildren into it. */
interface PageMarkerNode extends MarkdownTreeNode {
  pageNumber: number;
  data: {
    hName: string;
    hProperties: Record<string, string | string[]>;
    hChildren: [{ type: 'text'; value: string }];
  };
}

/**
 * Turns the page-marker comments emitted by the converters into visible, accessible dividers, while leaving every
 * other piece of raw HTML untouched. Only `html` nodes whose whole value is exactly one marker are converted, so
 * markers inside code stay literal text and anything glued to a marker ('<!-- page:1 --><script>') stays inert
 * text. The element is built from fixed tag / class names plus the parsed number only, so it cannot inject
 * attributes or markup. Options override PAGE_MARKER_VIEW (e.g. { labelPrefix: 'Slide ' }, { idPrefix: null }).
 */
export function remarkPageMarkers(options: PageMarkerOptions = {}) {
  const settings: PageMarkerViewSettings = { ...PAGE_MARKER_VIEW, ...options };
  return function transformer(tree: MdastRoot) {
    replaceMarkersIn(tree, settings);
  };
}

function replaceMarkersIn(parent: MarkdownTreeNode, settings: PageMarkerViewSettings): void {
  const children = parent.children;
  if (!Array.isArray(children)) return;

  for (let index = 0; index < children.length; index++) {
    const child = children[index];
    if (child.type === 'html') {
      const pageNumber = parsePageMarker(child.value);
      if (pageNumber !== null) {
        const isBlock = settings.blockParentTypes.includes(parent.type);
        children[index] = createMarkerNode(pageNumber, isBlock, child.position, settings);
      }
      continue;
    }
    replaceMarkersIn(child, settings);
  }
}

function createMarkerNode(
  pageNumber: number,
  isBlock: boolean,
  position: unknown,
  settings: PageMarkerViewSettings
): PageMarkerNode {
  const label = `${settings.labelPrefix}${pageNumber}`;
  const hProperties: Record<string, string | string[]> = {
    className: (isBlock ? settings.className : settings.inlineClassName).split(' '),
    dataPage: String(pageNumber),
    role: 'separator',
    ariaLabel: label,
  };
  if (isBlock && settings.idPrefix) hProperties.id = `${settings.idPrefix}${pageNumber}`;

  return {
    type: settings.nodeType,
    pageNumber,
    position,
    data: {
      hName: isBlock ? settings.blockTagName : settings.inlineTagName,
      hProperties,
      hChildren: [{ type: 'text', value: label }],
    },
  };
}

export interface RawHtmlAsTextSettings {
  className: string;
  blockParentTypes: readonly string[];
}

export const RAW_HTML_AS_TEXT_CONSTANTS = Object.freeze<RawHtmlAsTextSettings>({
  className: 'md-raw-html',
  /** mdast parents whose `html` children are block-level. */
  blockParentTypes: Object.freeze(['root', 'blockquote', 'listItem']),
});

/**
 * react-markdown already renders raw HTML as inert text, but a BLOCK of raw HTML becomes a bare text node between
 * block elements, so consecutive blocks run together on one line. This turns every remaining block-level `html`
 * node into a paragraph whose single child is a TEXT node (always escaped by React, so still inert), tagged with a
 * class so CSS can keep its line breaks. Inline HTML is left to react-markdown. Must run AFTER remarkPageMarkers.
 */
export function remarkRawHtmlAsText(options: Partial<RawHtmlAsTextSettings> = {}) {
  const settings: RawHtmlAsTextSettings = { ...RAW_HTML_AS_TEXT_CONSTANTS, ...options };
  return function transformer(tree: MdastRoot) {
    replaceBlockHtmlIn(tree, settings);
  };
}

function replaceBlockHtmlIn(parent: MarkdownTreeNode, settings: RawHtmlAsTextSettings): void {
  const children = parent.children;
  if (!Array.isArray(children)) return;
  const isBlockParent = settings.blockParentTypes.includes(parent.type);

  for (let index = 0; index < children.length; index++) {
    const child = children[index];
    if (child.type === 'html' && isBlockParent) {
      children[index] = {
        type: 'paragraph',
        position: child.position,
        data: { hProperties: { className: [settings.className] } },
        children: [{ type: 'text', value: child.value }],
      };
      continue;
    }
    replaceBlockHtmlIn(child, settings);
  }
}

/* ------------------------------ rehype plugin ------------------------------ */

export interface FootnoteLabelSettings {
  clobberPrefix: string;
  maxLabelChars: number;
  footnoteLabelId: string;
}

export const FOOTNOTE_LABEL_VIEW = Object.freeze<FootnoteLabelSettings>({
  /** remark-rehype's default clobberPrefix; pass the segment's prefix when it is overridden. */
  clobberPrefix: 'user-content-',
  /** Labels up to this many chars replace the per-render counter; longer labels keep the counter. */
  maxLabelChars: 4,
  /** mdast-util-to-hast's fixed id of the (visually hidden) 'Footnotes' heading. */
  footnoteLabelId: 'footnote-label',
});

const NUMERIC_LABEL = /^[1-9]\d*$/;

/**
 * GFM numbers footnote references by their order within ONE render; in a segment, the document's third note would
 * show as '1'. This shows the footnote's own label instead (the DOCX converter writes '[^3]' for Word's note 3):
 * reference text '3', list item value 3. It also makes the footnote heading id unique per segment. Must run on the
 * hast produced by remark-rehype with the same clobberPrefix.
 */
export function rehypeFootnoteLabels(options: Partial<FootnoteLabelSettings> = {}) {
  const settings: FootnoteLabelSettings = { ...FOOTNOTE_LABEL_VIEW, ...options };
  const definitionPrefix = `${settings.clobberPrefix}fn-`;
  const labelId = `${settings.clobberPrefix}${settings.footnoteLabelId}`;
  return function transformer(tree: HastRoot) {
    walkElements(tree, (node) => {
      const properties = node.properties ?? {};
      if (node.tagName === 'a' && properties.dataFootnoteRef) {
        const label = labelAfter(properties.href, `#${definitionPrefix}`);
        if (label && label.length <= settings.maxLabelChars) {
          node.children = [{ type: 'text', value: label }];
        }
        if (Array.isArray(properties.ariaDescribedBy)) properties.ariaDescribedBy = [labelId];
      } else if (node.tagName === 'li') {
        const label = labelAfter(properties.id, definitionPrefix);
        // hast types `value` as a string; React writes the same attribute for 3 and '3'
        if (label && NUMERIC_LABEL.test(label)) properties.value = String(Number(label));
      } else if (properties.id === settings.footnoteLabelId) {
        properties.id = labelId;
      }
    });
  };
}

/** Footnote label from an id/href that starts with `prefix` (mdast-util-to-hast URI-encodes it), else null. */
function labelAfter(value: unknown, prefix: string): string | null {
  if (typeof value !== 'string' || !value.startsWith(prefix)) return null;
  try {
    return decodeURIComponent(value.slice(prefix.length));
  } catch {
    return null;
  }
}

function walkElements(node: HastNodes, visit: (element: Element) => void): void {
  if (node.type === 'element') visit(node);
  if ('children' in node) for (const child of node.children) walkElements(child, visit);
}
