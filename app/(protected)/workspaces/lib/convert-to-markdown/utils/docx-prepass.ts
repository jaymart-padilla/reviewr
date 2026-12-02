/**
 * Prepares DOCX XML before Mammoth conversion to preserve unsupported content and remove noise (TOCs, placeholder prompts, explicitly hidden text, and old tracked-move locations).
 *
 * - needsPrepass / prepassWordXml: detects and applies the required XML transformations.
 * - Removal and unwrapping helpers: remove TOCs, placeholders, hidden text, and old tracked-move
 *   locations while preserving text inside supported wrappers.
 * - convertSymbols / convertMath / convertWpsTextboxes: adapts content Mammoth would otherwise miss.
 * - ommlToLatex: converts Word equations into compact LaTeX-like text.
 * - readStyles / effectiveOutlineLevel: reads styles and resolves inherited heading levels.
 * - diagramDataRelIds / smartArtItems / replaceDiagramDrawings: extracts SmartArt outlines
 *   and inserts temporary markers for later Markdown rendering.
 *
 * Uses strings and the shared XML parser; changes targeted XML ranges rather than rewriting whole parts.
 * Environment-neutral: strings + the shared xml-lite parser (ooxml.ts) only.
 */
import {
  child,
  childElements,
  parseXml,
  type XmlElement,
  type XmlNode,
  type XmlParent,
} from '@/app/(protected)/workspaces/lib/convert-to-markdown/utils/ooxml';

export const PREPASS_CONSTANTS = Object.freeze({
  /** Characters scanned for namespace declarations when the root start tag can't be located. */
  ROOT_TAG_SCAN_CHARS: 4096,
  WORD_NS: Object.freeze([
    'http://schemas.openxmlformats.org/wordprocessingml/2006/main',
    'http://purl.oclc.org/ooxml/wordprocessingml/main',
  ]),
  MATH_NS: Object.freeze([
    'http://schemas.openxmlformats.org/officeDocument/2006/math',
    'http://purl.oclc.org/ooxml/officeDocument/math',
  ]),
  MC_NS: 'http://schemas.openxmlformats.org/markup-compatibility/2006',
  VML_NS: 'urn:schemas-microsoft-com:vml',
  // Private-use sentinels that survive mammoth untouched; the markdown writer turns them into $..$ / $$..$$.
  MATH_SENTINELS: Object.freeze({
    inlineOpen: '\uE000',
    inlineClose: '\uE001',
    displayOpen: '\uE002',
    displayClose: '\uE003',
  }),
  TOC_GALLERY: /^Table of Contents$/i,
  UNWRAP_LOCAL_NAMES: Object.freeze(['customXml', 'fldSimple', 'dir', 'bdo', 'moveTo']),
  REMOVE_LOCAL_NAMES: Object.freeze(['moveFrom', 'customXmlPr']),
  // w:sym chars in this range are font-specific (Symbol/Wingdings/...): leave them to mammoth's dingbat table.
  SYMBOL_FONT_PUA: /^F0[0-9A-F]{2}$/i,
});

const P = PREPASS_CONSTANTS;
const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const escapeXmlText = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
// A complete start tag (attribute values may contain '>' or '/').
const START_TAG_BODY = `(?:[^>"']|"[^"]*"|'[^']*')*>`;

/** One element occurrence: outer [start, end), inner [innerStart, innerEnd) and its start tag. */
export interface ElementRange {
  start: number;
  end: number;
  innerStart: number;
  innerEnd: number;
  startTag: string;
}

/** Prefix (with trailing ':' or '' for a default namespace) bound to one of `uris` in the root start tag. */
export function namespacePrefix<F extends string | null>(
  xml: string,
  uris: readonly string[],
  fallback: F
): string | F {
  const rootStart = xml.search(/<(?![?!])/);
  const rootEnd = rootStart === -1 ? -1 : xml.indexOf('>', rootStart);
  const head =
    rootEnd === -1
      ? xml.slice(0, PREPASS_CONSTANTS.ROOT_TAG_SCAN_CHARS)
      : xml.slice(rootStart, rootEnd);
  for (const m of head.matchAll(/xmlns(?::([\w.-]+))?\s*=\s*["']([^"']+)["']/g)) {
    if (uris.includes(m[2])) return m[1] ? `${m[1]}:` : '';
  }
  return fallback;
}

/** Top-level occurrences of element `qname` (balanced for same-name nesting). */
export function findElements(
  xml: string,
  qname: string,
  from = 0,
  to = xml.length
): ElementRange[] {
  const openRe = new RegExp(`<${escapeRegExp(qname)}(?=[\\s/>])${START_TAG_BODY}`, 'g');
  const closeTag = `</${qname}>`;
  const ranges: ElementRange[] = [];
  let pos = from;
  for (;;) {
    openRe.lastIndex = pos;
    const m = openRe.exec(xml);
    if (!m || m.index >= to) break;
    const start = m.index;
    const tagEnd = start + m[0].length;
    if (m[0].endsWith('/>')) {
      ranges.push({ start, end: tagEnd, innerStart: tagEnd, innerEnd: tagEnd, startTag: m[0] });
      pos = tagEnd;
      continue;
    }
    let depth = 1;
    let i = tagEnd;
    while (depth > 0) {
      const nextClose = xml.indexOf(closeTag, i);
      if (nextClose === -1) return ranges; // malformed: leave the rest untouched
      openRe.lastIndex = i;
      const nextOpen = openRe.exec(xml);
      if (nextOpen && nextOpen.index < nextClose) {
        if (!nextOpen[0].endsWith('/>')) depth++;
        i = nextOpen.index + nextOpen[0].length;
      } else {
        depth--;
        i = nextClose + closeTag.length;
      }
    }
    ranges.push({
      start,
      end: i,
      innerStart: tagEnd,
      innerEnd: i - closeTag.length,
      startTag: m[0],
    });
    pos = i;
  }
  return ranges;
}

/** Replaces ranges (sorted, non-overlapping) with replacer(range) output. */
function splice<R extends { start: number; end: number }>(
  xml: string,
  ranges: readonly R[],
  replacer: (range: R) => string
): string {
  if (ranges.length === 0) return xml;
  let out = '';
  let last = 0;
  for (const r of ranges) {
    out += xml.slice(last, r.start) + replacer(r);
    last = r.end;
  }
  return out + xml.slice(last);
}

export function removeTocContentControls(xml: string, w: string): string {
  const ranges = findElements(xml, `${w}sdt`).filter((r) => {
    const pr = findElements(xml, `${w}sdtPr`, r.innerStart, r.innerEnd)[0];
    if (!pr || xml.slice(r.innerStart, pr.start).trim() !== '') return false; // sdtPr must be the first child
    const gallery = xml
      .slice(pr.innerStart, pr.innerEnd)
      .match(
        new RegExp(`<${escapeRegExp(w)}docPartGallery\\s+${escapeRegExp(w)}val\\s*=\\s*"([^"]*)"`)
      );
    return Boolean(gallery && P.TOC_GALLERY.test(gallery[1]));
  });
  return splice(xml, ranges, () => '');
}

/** Content controls whose sdtPr says they still show placeholder (prompt) text. Outermost matches are removed. */
export function removePlaceholderContentControls(xml: string, w: string): string {
  const qname = `${w}sdt`;
  const open = new RegExp(`<${escapeRegExp(qname)}(?=[\\s/>])`, 'g');
  const ranges: ElementRange[] = [];
  for (const m of xml.matchAll(open)) {
    if (ranges.length && m.index < ranges[ranges.length - 1].end) continue; // inside an already removed control
    const r = findElements(xml, qname, m.index, m.index + 1)[0];
    if (!r || r.start !== m.index) continue;
    const pr = findElements(xml, `${w}sdtPr`, r.innerStart, r.innerEnd)[0];
    if (!pr || xml.slice(r.innerStart, pr.start).trim() !== '') continue;
    const flag = xml
      .slice(pr.innerStart, pr.innerEnd)
      .match(
        new RegExp(
          `<${escapeRegExp(w)}showingPlcHdr(?:\\s+${escapeRegExp(w)}val\\s*=\\s*"([^"]*)")?\\s*/>`
        )
      );
    if (flag && !/^(?:0|false|off)$/i.test(flag[1] || '')) ranges.push(r);
  }
  return splice(xml, ranges, () => '');
}

export function removeElements(xml: string, w: string, localNames: readonly string[]): string {
  let out = xml;
  for (const local of localNames) out = splice(out, findElements(out, `${w}${local}`), () => '');
  return out;
}

export function unwrapElements(xml: string, w: string, localNames: readonly string[]): string {
  const re = new RegExp(
    `<\\/?${escapeRegExp(w)}(?:${localNames.join('|')})(?=[\\s/>])${START_TAG_BODY}`,
    'g'
  );
  return xml.replace(re, '');
}

/** Removes runs whose own run properties hide them (w:vanish without a false value). */
export function removeHiddenRuns(xml: string, w: string): string {
  const vanish = new RegExp(
    `<${escapeRegExp(w)}vanish(?:\\s+${escapeRegExp(w)}val\\s*=\\s*"([^"]*)")?\\s*/>`,
    'g'
  );
  const runOpen = new RegExp(
    `<${escapeRegExp(w)}r(?=[\\s>])${START_TAG_BODY}\\s*<${escapeRegExp(w)}rPr(?=[\\s>])${START_TAG_BODY}`,
    'g'
  );
  const removals: { start: number; end: number }[] = [];
  for (const m of xml.matchAll(vanish)) {
    if (m[1] && /^(?:0|false|off)$/i.test(m[1])) continue;
    const rPrStart = xml.lastIndexOf(`<${w}rPr`, m.index);
    if (rPrStart === -1 || xml.lastIndexOf(`</${w}rPr>`, m.index) > rPrStart) continue;
    const runStart = xml.lastIndexOf(`<${w}r`, rPrStart - 1);
    if (runStart === -1) continue;
    runOpen.lastIndex = runStart;
    const head = runOpen.exec(xml);
    if (
      !head ||
      head.index !== runStart ||
      head.index + head[0].length !== xml.indexOf('>', rPrStart) + 1
    ) {
      continue; // rPr must be the run's first child
    }
    const runEnd = xml.indexOf(`</${w}r>`, m.index);
    if (runEnd === -1) continue;
    const between = xml.slice(m.index, runEnd);
    if (new RegExp(`<${escapeRegExp(w)}r[\\s>]`).test(between)) continue; // nested runs (text box inside): keep
    removals.push({ start: runStart, end: runEnd + `</${w}r>`.length });
  }
  const unique = removals.filter((r, i) => i === 0 || r.start >= removals[i - 1].end);
  return splice(xml, unique, () => '');
}

/** w:sym with a regular Unicode code point -> w:t (mammoth only knows dingbat fonts). */
export function convertSymbols(xml: string, w: string): string {
  const re = new RegExp(`<${escapeRegExp(w)}sym(?=\\s)${START_TAG_BODY}`, 'g');
  return xml.replace(re, (tag) => {
    const ch = tag.match(new RegExp(`${escapeRegExp(w)}char\\s*=\\s*"([0-9A-Fa-f]{2,6})"`));
    if (!ch || P.SYMBOL_FONT_PUA.test(ch[1])) return tag;
    const code = parseInt(ch[1], 16);
    if (
      !(code > 0x1f && code <= 0x10ffff) ||
      (code >= 0xd800 && code <= 0xdfff) ||
      (code >= 0xe000 && code <= 0xf8ff)
    ) {
      return tag;
    }
    return `<${w}t xml:space="preserve">&#x${ch[1]};</${w}t>`;
  });
}

function mathRun(w: string, pieces: string[]): string {
  const body = pieces
    .map((p) => `<${w}t xml:space="preserve">${escapeXmlText(p)}</${w}t>`)
    .join(`<${w}br/>`);
  return `<${w}r>${body}</${w}r>`;
}

function parseFragment(fragment: string, declarations: string): XmlNode {
  return parseXml(`<x ${declarations}>${fragment}</x>`).children[0];
}

/** Equations -> runs holding sentinel-delimited LaTeX. */
export function convertMath(xml: string, w: string, m: string, declarations: string): string {
  const S = P.MATH_SENTINELS;
  const latexOf = (fragment: string) => {
    try {
      const root = parseFragment(fragment, declarations) as XmlElement;
      const oMath = root.children.find(isElement);
      return oMath ? ommlToLatex(oMath) : '';
    } catch {
      return '';
    }
  };
  let out = splice(xml, findElements(xml, `${m}oMathPara`), (r) => {
    const parts = findElements(xml, `${m}oMath`, r.innerStart, r.innerEnd)
      .map((o) => latexOf(xml.slice(o.start, o.end)))
      .filter(Boolean)
      .map((tex) => `${S.displayOpen}${tex}${S.displayClose}`);
    return parts.length ? mathRun(w, parts) : '';
  });
  out = splice(out, findElements(out, `${m}oMath`), (r) => {
    const tex = latexOf(out.slice(r.start, r.end));
    return tex ? mathRun(w, [`${S.inlineOpen}${tex}${S.inlineClose}`]) : '';
  });
  return out;
}

/** DrawingML text boxes without a VML fallback -> VML textbox wrapper (mammoth reads v:textbox/w:txbxContent). */
export function convertWpsTextboxes(xml: string, w: string, mc: string | null): string {
  const drawings = findElements(xml, `${w}drawing`).filter((r) => {
    if (xml.slice(r.innerStart, r.innerEnd).indexOf('txbxContent') === -1) return false;
    if (mc === null) return true;
    const choiceOpen = xml.lastIndexOf(`<${mc}Choice`, r.start);
    return choiceOpen === -1 || xml.lastIndexOf(`</${mc}Choice>`, r.start) > choiceOpen; // skip drawings inside mc:Choice
  });
  return splice(xml, drawings, (r) => {
    const boxes = findElements(xml, `${w}txbxContent`, r.innerStart, r.innerEnd).map((b) =>
      xml.slice(b.start, b.end)
    );
    return `<${w}pict><v:shape xmlns:v="${P.VML_NS}"><v:textbox>${boxes.join('')}</v:textbox></v:shape></${w}pict>`;
  });
}

/** Cheap check so untouched documents skip all work (and the re-zip). */
export function needsPrepass(xml: string): boolean {
  return /oMath|moveTo|moveFrom|customXml|fldSimple|<[\w]*:?(?:dir|bdo)[\s>]|vanish|:sym\s|txbxContent|docPartGallery|showingPlcHdr|relIds/.test(
    xml
  );
}

/** Per-part inputs of the pre-pass: SmartArt relationship id -> index into the diagram list (main document). */
export interface PrepassContext {
  diagrams?: Map<string, number>;
}

/**
 * Applies all transforms to one WordprocessingML part (document, footnotes, endnotes).
 * @returns the (possibly) modified XML
 */
export function prepassWordXml(xml: string, context: PrepassContext = {}): string {
  if (!needsPrepass(xml)) return xml;
  const w = namespacePrefix(xml, P.WORD_NS, 'w:');
  const m = namespacePrefix(xml, P.MATH_NS, 'm:');
  const mcPrefix = namespacePrefix(xml, [P.MC_NS], null);
  let out = xml;
  if (out.includes('docPartGallery')) out = removeTocContentControls(out, w);
  if (out.includes('showingPlcHdr')) {
    out = removePlaceholderContentControls(out, w);
  }
  if (context.diagrams && context.diagrams.size && out.includes('relIds')) {
    out = replaceDiagramDrawings(out, w, context.diagrams);
  }
  out = removeElements(out, w, P.REMOVE_LOCAL_NAMES);
  if (out.includes('vanish')) out = removeHiddenRuns(out, w);
  out = unwrapElements(out, w, P.UNWRAP_LOCAL_NAMES);
  if (out.includes('sym')) out = convertSymbols(out, w);
  if (out.includes('oMath')) {
    const decl = [
      `xmlns${m ? `:${m.slice(0, -1)}` : ''}="${P.MATH_NS[0]}"`,
      w && w !== m ? `xmlns:${w.slice(0, -1)}="${P.WORD_NS[0]}"` : '',
    ].join(' ');
    out = convertMath(out, w, m, decl);
  }
  if (out.includes('txbxContent')) out = convertWpsTextboxes(out, w, mcPrefix);
  return out;
}

/* ----------------------------- styles.xml analysis ----------------------------- */

/** A paragraph / character style of styles.xml (outlineLvl: 0-8 heading levels, 9 = body text). */
export interface WordStyle {
  id: string;
  name: string;
  type: string;
  basedOn: string | null | undefined;
  outlineLvl: number | null;
}

const local = (name: string) => name.slice(name.indexOf(':') + 1);
const attr = (el: XmlElement, name: string) => {
  for (const key in el.attrs) if (key === name || local(key) === name) return el.attrs[key];
  return undefined;
};
const kids = (el: XmlParent, name?: string) =>
  el.children.filter(
    (c): c is XmlElement => typeof c !== 'string' && (!name || local(c.name) === name)
  );
const kid = (el: XmlParent, name?: string) => kids(el, name)[0] || null;

/** Styles by styleId. */
export function readStyles(stylesXml: string | null | undefined): Map<string, WordStyle> {
  const styles = new Map<string, WordStyle>();
  if (!stylesXml) return styles;
  const root = parseXml(stylesXml).children.find(isElement);
  if (!root) return styles;
  for (const s of kids(root, 'style')) {
    const id = attr(s, 'styleId');
    if (!id) continue;
    const nameEl = kid(s, 'name');
    const basedOnEl = kid(s, 'basedOn');
    const pPr = kid(s, 'pPr');
    const lvlEl = pPr && kid(pPr, 'outlineLvl');
    const lvl = lvlEl ? parseInt(String(attr(lvlEl, 'val')), 10) : NaN;
    styles.set(id, {
      id,
      name: nameEl ? attr(nameEl, 'val') || id : id,
      type: attr(s, 'type') || 'paragraph',
      basedOn: basedOnEl ? attr(basedOnEl, 'val') : null,
      outlineLvl: Number.isFinite(lvl) ? lvl : null,
    });
  }
  return styles;
}

/** Outline level through the basedOn chain (0-8 heading levels, 9 = body text, null = none). */
export function effectiveOutlineLevel(styles: Map<string, WordStyle>, id: string): number | null {
  const seen = new Set<string>();
  let cur = styles.get(id);
  while (cur && !seen.has(cur.id)) {
    if (cur.outlineLvl !== null) return cur.outlineLvl;
    seen.add(cur.id);
    cur = cur.basedOn ? styles.get(cur.basedOn) : undefined;
  }
  return null;
}

/* ------------------------- Office Math (OMML) -> LaTeX ------------------------- */

// OMML (ECMA-376 Part 1 §22.1) -> compact LaTeX-like linear text, on the xml-lite tree where the math namespace
// (transitional or strict) is canonicalised to the 'm:' prefix by the parser. Goal: keep equation *content*
// readable for the LLM in few tokens; not a full TeX converter.
export const OMML_CONSTANTS = Object.freeze({
  // n-ary operator characters -> LaTeX commands (m:naryPr/m:chr; absent chr means integral).
  NARY: Object.freeze<Record<string, string>>({
    '∑': '\\sum',
    '∏': '\\prod',
    '∐': '\\coprod',
    '∫': '\\int',
    '∬': '\\iint',
    '∭': '\\iiint',
    '∮': '\\oint',
    '⋃': '\\bigcup',
    '⋂': '\\bigcap',
    '⋁': '\\bigvee',
    '⋀': '\\bigwedge',
  }),
  DEFAULT_NARY: '∫',
  // Accent characters (m:accPr/m:chr; default U+0302 combining circumflex).
  ACCENTS: Object.freeze<Record<string, string>>({
    '\u0302': '\\hat',
    '\u0303': '\\tilde',
    '\u0304': '\\bar',
    '\u0305': '\\bar',
    '\u20D7': '\\vec',
    '\u0307': '\\dot',
    '\u0308': '\\ddot',
    '\u030C': '\\check',
    '\u0306': '\\breve',
  }),
  DEFAULT_ACCENT: '\u0302',
  KNOWN_FUNCTIONS: new Set([
    'sin',
    'cos',
    'tan',
    'cot',
    'sec',
    'csc',
    'arcsin',
    'arccos',
    'arctan',
    'sinh',
    'cosh',
    'tanh',
    'log',
    'ln',
    'lg',
    'exp',
    'lim',
    'max',
    'min',
    'sup',
    'inf',
    'det',
    'gcd',
    'deg',
    'dim',
    'arg',
  ]),
  // Characters that are special in TeX and must be escaped when they appear as literal math text.
  TEX_SPECIALS: /[\\{}$%#&]/g,
  ROW_SEPARATOR: ' \\\\ ',
  CELL_SEPARATOR: ' & ',
  // Non-math wrappers inside equations whose content must be skipped (tracked deletions).
  SKIPPED_LOCAL_NAMES: new Set(['del', 'moveFrom']),
});

const C = OMML_CONSTANTS;

const isElement = (node: XmlNode | null | undefined): node is XmlElement =>
  node !== null && typeof node === 'object';
const isMath = (el: XmlNode | null | undefined, local?: string): el is XmlElement =>
  isElement(el) && el.name.startsWith('m:') && (!local || el.name === `m:${local}`);
const elementChildren = (el: XmlParent) => el.children.filter(isElement);
const mathChild = (el: XmlParent, local: string) =>
  el.children.find((c) => isMath(c, local)) || null;
const mathChildren = (el: XmlParent, local: string) => el.children.filter((c) => isMath(c, local));

/** m:val attribute (canonical 'm:val'; tolerate other prefixes). */
function valAttr(el: XmlElement | null): string | undefined {
  if (!el) return undefined;
  if (el.attrs['m:val'] !== undefined) return el.attrs['m:val'];
  for (const key in el.attrs) if (key === 'val' || key.endsWith(':val')) return el.attrs[key];
  return undefined;
}

/** Property value like m:fPr/m:type@m:val ('' when the property element has no value, undefined when absent). */
function prop(
  el: XmlElement | null | undefined,
  prName: string,
  propName: string
): string | undefined {
  const pr = el && mathChild(el, prName);
  const p = pr && mathChild(pr, propName);
  return p ? (valAttr(p) ?? '') : undefined;
}

const escapeTex = (text: string) => text.replace(C.TEX_SPECIALS, (ch) => `\\${ch}`);

/** Joins pieces, inserting a space only where a TeX command would swallow the next letter. */
function joinTex(pieces: string[]): string {
  let out = '';
  for (const piece of pieces) {
    if (!piece) continue;
    if (/\\[a-zA-Z]+$/.test(out) && /^[a-zA-Z0-9]/.test(piece)) out += ' ';
    out += piece;
  }
  return out;
}

/** {x} unless the argument is a single character. */
function group(tex: string): string {
  const t = tex.trim();
  if ([...t].length === 1) return t;
  return `{${t}}`;
}

function base(tex: string): string {
  const t = tex.trim();
  if (!t) return ''; // empty base (e.g. a superscript attached to a preceding bracket)
  if (
    [...t].length === 1 ||
    /^\\[a-zA-Z]+$/.test(t) ||
    /^\(.*\)$/.test(t) ||
    /^\[.*\]$/.test(t) ||
    /^\{.*\}$/.test(t)
  ) {
    return t;
  }
  return `{${t}}`;
}

const content = (el: XmlElement | null | undefined, name: string) => {
  const c = el && mathChild(el, name);
  return c ? convertChildren(c) : '';
};

function convertChildren(el: XmlElement): string {
  return joinTex(elementChildren(el).map(convertElement));
}

function textOf(el: XmlElement): string {
  let s = '';
  for (const c of el.children) s += typeof c === 'string' ? c : '';
  return s;
}

/** m:r (or a stray w:r): concatenated m:t / w:t text, TeX-escaped. */
function runText(run: XmlElement): string {
  let text = '';
  for (const child of elementChildren(run)) if (local(child.name) === 't') text += textOf(child);
  return escapeTex(text);
}

const CONVERTERS: Partial<Record<string, (el: XmlElement) => string>> = {
  r: runText,
  f(el) {
    const type = prop(el, 'fPr', 'type');
    const num = content(el, 'num');
    const den = content(el, 'den');
    if (type === 'lin') return `${base(num)}/${base(den)}`;
    if (type === 'noBar') return `\\binom{${num}}{${den}}`;
    return `\\frac{${num}}{${den}}`;
  },
  sSup: (el) => `${base(content(el, 'e'))}^${group(content(el, 'sup'))}`,
  sSub: (el) => `${base(content(el, 'e'))}_${group(content(el, 'sub'))}`,
  sSubSup: (el) =>
    `${base(content(el, 'e'))}_${group(content(el, 'sub'))}^${group(content(el, 'sup'))}`,
  sPre: (el) =>
    `{}_${group(content(el, 'sub'))}^${group(content(el, 'sup'))}${base(content(el, 'e'))}`,
  rad(el) {
    const deg = content(el, 'deg').trim();
    const hidden = prop(el, 'radPr', 'degHide');
    const showDeg =
      deg && !(hidden !== undefined && hidden !== '0' && hidden !== 'off' && hidden !== 'false');
    return showDeg ? `\\sqrt[${deg}]{${content(el, 'e')}}` : `\\sqrt{${content(el, 'e')}}`;
  },
  nary(el) {
    const chr = prop(el, 'naryPr', 'chr');
    const op = C.NARY[chr || C.DEFAULT_NARY] || chr || C.NARY[C.DEFAULT_NARY];
    const sub = content(el, 'sub').trim();
    const sup = content(el, 'sup').trim();
    return joinTex([
      op,
      sub ? `_${group(sub)}` : '',
      sup ? `^${group(sup)}` : '',
      ' ',
      content(el, 'e'),
    ]).replace(/ +/g, ' ');
  },
  d(el) {
    const beg = prop(el, 'dPr', 'begChr');
    const end = prop(el, 'dPr', 'endChr');
    const sep = prop(el, 'dPr', 'sepChr');
    const items = mathChildren(el, 'e').map(convertChildren);
    const open = beg === undefined ? '(' : beg;
    const close = end === undefined ? ')' : end;
    const texDelim = (ch: string) => (ch === '{' || ch === '}' ? `\\${ch}` : ch);
    return `${texDelim(open)}${items.join(sep === undefined ? '|' : sep)}${texDelim(close)}`;
  },
  func(el) {
    const name = content(el, 'fName').trim();
    const arg = content(el, 'e').trim();
    if (C.KNOWN_FUNCTIONS.has(name)) {
      return joinTex([`\\${name}`, arg.length === 1 ? arg : `{${arg}}`]);
    }
    if (/^\\[a-zA-Z]/.test(name)) {
      // e.g. \lim_{n\to\infty}
      return joinTex([name, ' ', /^\(.*\)$/.test(arg) || [...arg].length === 1 ? arg : `{${arg}}`]);
    }
    return `${name}${/^\(.*\)$/.test(arg) ? arg : `(${arg})`}`;
  },
  limLow(el) {
    const e = content(el, 'e').trim();
    return `${C.KNOWN_FUNCTIONS.has(e) ? `\\${e}` : base(e)}_${group(content(el, 'lim'))}`;
  },
  limUpp: (el) => `${base(content(el, 'e'))}^${group(content(el, 'lim'))}`,
  acc(el) {
    const chr = prop(el, 'accPr', 'chr') || C.DEFAULT_ACCENT;
    const cmd = C.ACCENTS[chr];
    const arg = content(el, 'e');
    return cmd ? `${cmd}{${arg}}` : `${arg}${chr}`;
  },
  bar(el) {
    const pos = prop(el, 'barPr', 'pos');
    return `${pos === 'top' ? '\\overline' : '\\underline'}{${content(el, 'e')}}`;
  },
  groupChr(el) {
    const pos = prop(el, 'groupChrPr', 'pos');
    const chr = prop(el, 'groupChrPr', 'chr');
    if (chr === undefined || chr === '⏟' || chr === '⏞') {
      return `${pos === 'top' ? '\\overbrace' : '\\underbrace'}{${content(el, 'e')}}`;
    }
    return content(el, 'e');
  },
  box: (el) => content(el, 'e'),
  borderBox: (el) => content(el, 'e'),
  phant: () => '', // phantoms are invisible spacing
  m(el) {
    const rows = mathChildren(el, 'mr').map((row) =>
      mathChildren(row, 'e').map(convertChildren).join(C.CELL_SEPARATOR)
    );
    return `\\begin{matrix}${rows.join(C.ROW_SEPARATOR)}\\end{matrix}`;
  },
  eqArr: (el) => mathChildren(el, 'e').map(convertChildren).join(C.ROW_SEPARATOR),
};

function convertElement(el: XmlElement): string {
  const name = local(el.name);
  if (isMath(el)) {
    const converter = CONVERTERS[name];
    if (converter) return converter(el);
    if (name.endsWith('Pr')) return ''; // property containers (ctrlPr, rPr, ...)
    return convertChildren(el); // e, num, den, sub, sup, oMath, unknown containers
  }
  // Non-math content inside math (w:r "normal text", w:ins wrappers, ...): keep its text.
  if (C.SKIPPED_LOCAL_NAMES.has(name)) return '';
  if (name === 'r') return runText(el);
  if (name.endsWith('Pr')) return '';
  return convertChildren(el);
}

/** m:oMath element -> LaTeX-like string (no $ delimiters). */
export function ommlToLatex(oMath: XmlElement): string {
  return convertChildren(oMath).replace(/\s+/g, ' ').trim();
}

/* ------------------------------- SmartArt diagrams ------------------------------- */

// mammoth ignores SmartArt (DrawingML diagrams), so the pre-pass swaps each diagram drawing for a sentinel and the
// markdown writer renders the diagram's data model as a nested list in its place (points + parOf connections in
// srcOrd order, as the PPTX converter reads them).
export const DIAGRAM_CONSTANTS = Object.freeze({
  SENTINEL_OPEN: String.fromCharCode(0xe004),
  SENTINEL_CLOSE: String.fromCharCode(0xe005),
  SENTINEL_PATTERN: new RegExp(
    `${String.fromCharCode(0xe004)}(\\d+)${String.fromCharCode(0xe005)}`,
    'g'
  ),
  NODE_TYPES: Object.freeze(['node', 'asst']),
  MAX_ITEMS: 500,
});

/** One outline line of a diagram. */
export interface DiagramItem {
  level: number;
  text: string;
}

/** Relationship ids of diagram data parts referenced from a WordprocessingML part (dgm:relIds r:dm="..."). */
export function diagramDataRelIds(xml: string): string[] {
  const ids: string[] = [];
  for (const m of xml.matchAll(/<[\w]+:relIds\b[^>]*?\s[\w]+:dm\s*=\s*"([^"]+)"/g)) ids.push(m[1]);
  return ids;
}

function pointText(pt: XmlElement): string {
  const t = child(pt, 'dgm:t');
  if (!t) return '';
  const lines = childElements(t, 'a:p').map((p) => {
    let s = '';
    for (const r of p.children) {
      if (typeof r === 'string') continue;
      if (r.name === 'a:r' || r.name === 'a:fld') {
        s += childElements(r, 'a:t')
          .map((x) => x.children.join(''))
          .join('');
      } else if (r.name === 'a:br') s += ' ';
    }
    return s.replace(/\s+/g, ' ').trim();
  });
  return lines.filter(Boolean).join(' ');
}

/** The diagram's text as an outline. */
export function smartArtItems(dataXml: string): DiagramItem[] {
  const root = parseXml(dataXml).children.find(isElement);
  const model = root && (root.name === 'dgm:dataModel' ? root : child(root, 'dgm:dataModel'));
  if (!model) return [];
  const points = new Map<string, { type: string; text: string }>();
  for (const pt of childElements(child(model, 'dgm:ptLst') || { children: [] }, 'dgm:pt')) {
    points.set(pt.attrs.modelId, { type: pt.attrs.type || 'node', text: pointText(pt) });
  }
  const childrenOf = new Map<string, { id: string; ord: number }[]>();
  for (const cxn of childElements(child(model, 'dgm:cxnLst') || { children: [] }, 'dgm:cxn')) {
    if ((cxn.attrs.type || 'parOf') !== 'parOf') continue;
    const list = childrenOf.get(cxn.attrs.srcId) || [];
    list.push({ id: cxn.attrs.destId, ord: Number(cxn.attrs.srcOrd) || 0 });
    childrenOf.set(cxn.attrs.srcId, list);
  }
  const items: DiagramItem[] = [];
  const visited = new Set<string>();
  const walk = (id: string, level: number) => {
    if (visited.has(id) || items.length >= DIAGRAM_CONSTANTS.MAX_ITEMS) return;
    visited.add(id);
    for (const { id: childId } of (childrenOf.get(id) || []).sort((a, b) => a.ord - b.ord)) {
      const pt = points.get(childId);
      if (!pt || !DIAGRAM_CONSTANTS.NODE_TYPES.includes(pt.type)) continue;
      if (pt.text) items.push({ level, text: pt.text });
      walk(childId, pt.text ? level + 1 : level);
    }
  };
  const docId = [...points].find(([, p]) => p.type === 'doc')?.[0];
  if (docId) walk(docId, 0);
  if (!items.length) {
    for (const p of points.values()) {
      if (DIAGRAM_CONSTANTS.NODE_TYPES.includes(p.type) && p.text)
        items.push({ level: 0, text: p.text });
    }
  }
  return items;
}

/** Replaces w:drawing elements that hold a SmartArt reference by a sentinel run text (index into `indexByRelId`). */
export function replaceDiagramDrawings(
  xml: string,
  w: string,
  indexByRelId: Map<string, number>
): string {
  const ranges = findElements(xml, `${w}drawing`)
    .map((r) => ({
      ...r,
      relId: (xml
        .slice(r.innerStart, r.innerEnd)
        .match(/<[\w]+:relIds\b[^>]*?\s[\w]+:dm\s*=\s*"([^"]+)"/) || [])[1],
    }))
    .filter((r) => r.relId && indexByRelId.has(r.relId));
  return splice(
    xml,
    ranges,
    (r) =>
      `<${w}t xml:space="preserve">${DIAGRAM_CONSTANTS.SENTINEL_OPEN}${indexByRelId.get(r.relId)}${DIAGRAM_CONSTANTS.SENTINEL_CLOSE}</${w}t>`
  );
}
