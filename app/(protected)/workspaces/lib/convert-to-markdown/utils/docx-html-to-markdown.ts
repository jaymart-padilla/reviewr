/**
 * Converts DOCX-derived HTML produced by Mammoth into compact GitHub-flavored Markdown (GFM).
 *
 * - htmlToMarkdown: runs the conversion and places footnotes/endnotes near the content referencing them.
 * - collectInline / renderInline: turns bold, italic, strikethrough, links, code, and prepared equations
 *   into their Markdown representations.
 * - escapeText / escapeLineStart: escapes literal characters that could accidentally become
 *   formatting, headings, lists, or other Markdown syntax.
 * - renderParagraph / renderHeading / renderList: writes paragraphs, headings, and nested lists;
 *   splits unusually long paragraphs into smaller ones.
 * - renderTable: writes Markdown tables, accounts for merged cells, and turns layout tables
 *   or oversized rows into ordinary content blocks.
 * - diagramBlock / renderNoteDefinition: turns SmartArt outlines into nested bullet lists
 *   and writes footnote/endnote bodies with their labels.
 * - keepLinkTarget: drops internal, citation-marker, and unsafe link destinations while retaining text.
 * - dropEmptyNavigationHeadings: removes headings such as "Contents" when their section is empty.
 *
 * Uses the shared XML parser without browser DOM APIs | parsed with the shared isomorphic xml-lite parser (ooxml.ts: no DOMParser, no turndown, no cheerio)
 * Output still needs the shared normalizer.
 */

import {
  DIAGRAM_CONSTANTS,
  type DiagramItem,
} from '@/app/(protected)/workspaces/lib/convert-to-markdown/utils/docx-prepass';
import {
  parseXml,
  textContent,
  type XmlElement,
  type XmlNode,
  type XmlParent,
} from '@/app/(protected)/workspaces/lib/convert-to-markdown/utils/ooxml';

export const MD_CONSTANTS = Object.freeze({
  BULLET: '-',
  DELIMITERS: Object.freeze<Record<number, string>>({ 1: '**', 2: '*', 4: '~~' }), // STRONG, EM, DEL
  // Citation markers ("[12]", "3-5", "(7)") linking to a web page's reference anchors: URL dropped.
  CITATION_LINK_TEXT: /^[[(]?\d{1,4}(?:\s*[-–,]\s*\d{1,4})*[\])]?$/,
  UNSAFE_LINK_SCHEME: /^\s*(?:javascript|vbscript|data|file):/i,
  FILL_SPANNED_HEADER_MAX_CHARS: 40,
  FILL_SPANNED_HEADER_MAX_SPAN: 3,
  CELL_BLOCK_SEPARATOR: ' ',
  CELL_BULLET: '• ',
  NESTED_TABLE_SEPARATORS: Object.freeze({ cell: ', ', row: '; ' }),
  // Layout tables in disguise -> their blocks, cell by cell in reading order: only one column holds text, or a cell
  // is longer than this (a whole article in one cell: GFM cells cannot hold its headings/paragraphs, and a 46k-char
  // table row makes micromark's table parsing super-linear, ~1.3 s per parse on one fixture).
  // Only the rows holding such a cell become blocks; the other rows stay a table (header repeated before each table
  // piece). The whole table is flattened when its header row or every body row is oversized (user decision
  // 2026-10-13: keep the row/column structure of rubric-style tables).
  LAYOUT_CELL_MAX_CHARS: 2000,
  // A paragraph longer than this (text + link URLs) is split into several: at a line break, else a sentence end, else a
  // space. The server validator rejects segments over MARKDOWN_UPLOAD.MAX_SEGMENT_CHARS (32 KB), and a chapter
  // pasted with Shift+Enter breaks only is one Word paragraph. Counted before escaping, which at most doubles the
  // text, so 12 KB stays under 32 KB rendered. Real paragraphs stay far below (fixture max ~1.4 KB).
  MAX_PARAGRAPH_CHARS: 12288,
  /** A split never leaves a piece shorter than this share of MAX_PARAGRAPH_CHARS (unless the text has no space). */
  MIN_PARAGRAPH_PIECE_SHARE: 0.5,
  SUPERSCRIPT_MAP: Object.freeze<Record<string, string>>({
    0: '⁰',
    1: '¹',
    2: '²',
    3: '³',
    4: '⁴',
    5: '⁵',
    6: '⁶',
    7: '⁷',
    8: '⁸',
    9: '⁹',
    '+': '⁺',
    '-': '⁻',
    '\u2212': '⁻',
    '=': '⁼',
    '(': '⁽',
    ')': '⁾',
    n: 'ⁿ',
    i: 'ⁱ',
  }),
  SUBSCRIPT_MAP: Object.freeze<Record<string, string>>({
    0: '₀',
    1: '₁',
    2: '₂',
    3: '₃',
    4: '₄',
    5: '₅',
    6: '₆',
    7: '₇',
    8: '₈',
    9: '₉',
    '+': '₊',
    '-': '₋',
    '\u2212': '₋',
    '=': '₌',
    '(': '₍',
    ')': '₎',
  }),
  ORDINAL_SUFFIX: /^(?:st|nd|rd|th|er|re|e|o|a|ª|º)$/i,
  MATH: Object.freeze({ inline: ['$', '$'], display: ['$$', '$$'] }),
  MATH_SENTINELS: /\uE000([^\uE001]*)\uE001|\uE002([^\uE003]*)\uE003/g,
  CHECKBOX: Object.freeze({ checked: '[x]', unchecked: '[ ]' }),
  // Headings of generated navigation lists; dropped only when their section ended up empty.
  // Paragraphs left with only separators (e.g. ", ,  ." after placeholder fields were removed) are dropped.
  RESIDUE_PARAGRAPH: /^[\s,.;:]*$/,
  NAVIGATION_HEADING:
    /^(?:table of contents|contents|list of (?:tables|figures|illustrations|charts|graphs|exhibits)|index)$/i,
  // Plain URLs that GFM autolinks without escaping problems (link text === URL -> bare URL).
  SAFE_BARE_URL: /^(?:https?:\/\/|www\.)[A-Za-z0-9\-.~:/?#@!$&+,;=%]+$/,
  SAFE_BARE_EMAIL: /^[A-Za-z0-9.+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/,
});

const STRONG = 1;
const EM = 2;
const DEL = 4;
const MARK_ORDER = [DEL, STRONG, EM];

/** Inline content, flattened: text (escaped when rendered), raw markdown, or a hard line break. */
interface Atom {
  k: 'text' | 'raw' | 'br';
  text: string;
  /** mark bitmask (STRONG | EM | DEL) */
  m: number;
  href: string | null;
  /** index into the document's SmartArt outlines (a diagram placeholder) */
  diagram?: number;
  math?: 'inline' | 'display';
  /** footnote / endnote key of a note reference */
  note?: string;
  code?: boolean;
  checkboxGap?: boolean;
}

/** Where an inline run is rendered, plus the escaping state renderMarked() passes to escapeText(). */
interface InlineContext {
  cell?: boolean;
  heading?: boolean;
  /** header cell: bold/italic is implied, only strikethrough is kept */
  plain?: boolean;
  noLineStartEscape?: boolean;
  inLink?: boolean;
  inDel?: boolean;
  marked?: boolean;
}

/** Document-wide state: SmartArt outlines, note bodies by id, note labels, note references in order. */
interface RenderEnv {
  diagrams: DiagramItem[][];
  notes: Map<string, XmlElement>;
  labels: Map<string, string>;
  refs: string[];
  labelOf(key: string, text: string): string;
}

const isEl = (n: XmlNode): n is XmlElement => typeof n !== 'string';
const tag = (el: XmlElement) => el.name.toLowerCase();
const BLOCK_TAGS = new Set([
  'p',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'ul',
  'ol',
  'table',
  'blockquote',
  'pre',
  'div',
  'dl',
  'hr',
]);
const NOTE_ID = /^(footnote|endnote|comment)-(.+)$/;
const NOTE_REF_HREF = /^#(footnote|endnote)-(?!ref-)(.+)$/;
const NOTE_BACKLINK_HREF = /^#(?:footnote|endnote)-ref-/;

/* ------------------------------ character classes ------------------------------ */

const WS = /[\s\u00A0\u2000-\u200A\u202F\u205F\u3000]/u;
const PUNCT = /[\p{P}\p{S}]/u;
const ASCII_PUNCT = /[!-/:-@[-`{-~]/;
const isWs = (ch: string) => ch === '' || WS.test(ch);
const isPunct = (ch: string) => ch !== '' && PUNCT.test(ch);
const leftFlanking = (prev: string, next: string) =>
  !isWs(next) && (!isPunct(next) || isWs(prev) || isPunct(prev));
const rightFlanking = (prev: string, next: string) =>
  !isWs(prev) && (!isPunct(prev) || isWs(next) || isPunct(next));

/* ---------------------------------- escaping ---------------------------------- */

const ENTITY_AHEAD = /^&(?:#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|[A-Za-z][A-Za-z0-9]{1,31});/;

/**
 * Minimal, context-aware escaping of one text atom.
 * `plain` is the block's whole plain text and `offset` the atom's position in it (for lookaround).
 */
export function escapeText(
  text: string,
  plain: string,
  offset: number,
  ctx: InlineContext
): string {
  let out = '';
  const at = (i: number) => plain[offset + i] ?? '';
  const before = (i: number) => (offset + i - 1 >= 0 ? plain[offset + i - 1] : '');
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '*' || ch === '_' || ch === '~') {
      let j = i;
      while (text[j + 1] === ch) j++;
      const prev = before(i);
      const next = at(j + 1);
      const lf = leftFlanking(prev, next);
      const rf = rightFlanking(prev, next);
      // next to one of OUR delimiters (edge of an emphasised atom) the real neighbour is a delimiter, not this text
      const atDelimiter = ctx.marked && (i === 0 || j === text.length - 1);
      let escape;
      if (atDelimiter) escape = true;
      else if (ch === '*') escape = lf || rf;
      else if (ch === '_')
        escape = (lf && (!rf || isPunct(prev))) || (rf && (!lf || isPunct(next)));
      else escape = rf || ctx.inDel; // '~': an opener alone never pairs once every closer is escaped
      const run = text.slice(i, j + 1);
      out += escape ? run.replace(/./g, '\\$&') : run;
      i = j;
      continue;
    }
    switch (ch) {
      case '\\': {
        const next = at(i + 1);
        out += next === '' || next === '\n' || ASCII_PUNCT.test(next) ? '\\\\' : '\\';
        break;
      }
      case '`':
        out += '\\`';
        break;
      case '<':
        out += /[A-Za-z/!?]/.test(at(i + 1)) ? '\\<' : '<';
        break;
      case '&':
        out += ENTITY_AHEAD.test(plain.slice(offset + i, offset + i + 40)) ? '\\&' : '&';
        break;
      case '[': {
        const rest = plain.slice(offset + i + 1);
        out += ctx.inLink || rest[0] === '^' || /\][([:]/.test(rest) ? '\\[' : '[';
        break;
      }
      case ']':
        out += ctx.inLink ? '\\]' : ']';
        break;
      case '|':
        out += ctx.cell ? '\\|' : '|';
        break;
      default:
        out += ch;
    }
  }
  return out;
}

/** Escapes what would start a block construct at the beginning of a rendered line. */
export function escapeLineStart(line: string, isContinuation: boolean): string {
  if (/^#{1,6}(?:[ \t]|$)/.test(line)) return `\\${line}`;
  if (/^[>+-](?:[ \t]|$)/.test(line) || /^\*(?:[ \t]|$)/.test(line)) return `\\${line}`;
  const ordered = line.match(/^(\d{1,9})([.)])(?=[ \t]|$)/);
  if (ordered) return `${ordered[1]}\\${line.slice(ordered[1].length)}`;
  if (
    /^(?:-[ \t]*){3,}$/.test(line) ||
    /^(?:_[ \t]*){3,}$/.test(line) ||
    /^(?:\*[ \t]*){3,}$/.test(line)
  ) {
    return `\\${line}`;
  }
  if (/^(?:~{3,}|`{3,})/.test(line)) return `\\${line}`;
  if (isContinuation && /^=+[ \t]*$/.test(line)) return `\\${line}`;
  return line;
}

/* ------------------------------- inline collection ------------------------------ */

function pushText(atoms: Atom[], text: string, marks: number, href: string | null): void {
  if (!text) return;
  if (text.includes(DIAGRAM_CONSTANTS.SENTINEL_OPEN)) {
    let last = 0;
    for (const m of text.matchAll(DIAGRAM_CONSTANTS.SENTINEL_PATTERN)) {
      pushText(atoms, text.slice(last, m.index), marks, href);
      atoms.push({ k: 'raw', text: '', m: 0, href: null, diagram: Number(m[1]) });
      last = m.index + m[0].length;
    }
    pushText(atoms, text.slice(last), marks, href);
    return;
  }
  const S = MD_CONSTANTS.MATH_SENTINELS;
  S.lastIndex = 0;
  let last = 0;
  for (let m = S.exec(text); m; m = S.exec(text)) {
    if (m.index > last) {
      atoms.push({
        k: 'text',
        text: text.slice(last, m.index).replace(/\n/g, ' '),
        m: marks,
        href,
      });
    }
    const [open, close] = m[1] !== undefined ? MD_CONSTANTS.MATH.inline : MD_CONSTANTS.MATH.display;
    const tex = (m[1] ?? m[2]).trim();
    if (tex) {
      atoms.push({
        k: 'raw',
        text: `${open}${tex}${close}`,
        m: 0,
        href: null,
        math: m[2] !== undefined ? 'display' : 'inline',
      });
    }
    last = S.lastIndex;
  }
  if (last < text.length) {
    atoms.push({ k: 'text', text: text.slice(last).replace(/\n/g, ' '), m: marks, href });
  }
}

function scriptText(text: string, map: Readonly<Record<string, string>>, caret: string): string {
  const t = text.trim();
  if (!t) return '';
  const chars = [...t];
  if (chars.every((ch) => map[ch])) return chars.map((ch) => map[ch]).join('');
  return /^(?:[\p{L}\p{N}]+|[-+\u2212]?\d+)$/u.test(t) ? `${caret}${t}` : `${caret}(${t})`;
}

function lastChar(atoms: Atom[]): string {
  for (let i = atoms.length - 1; i >= 0; i--) if (atoms[i].text) return atoms[i].text.slice(-1);
  return '';
}

/** Flattens inline content into atoms. */
function collectInline(
  nodes: XmlNode[],
  atoms: Atom[],
  marks: number,
  href: string | null,
  env: RenderEnv
): Atom[] {
  const C = MD_CONSTANTS;
  for (const node of nodes) {
    if (!isEl(node)) {
      pushText(atoms, node, marks, href);
      continue;
    }
    const name = tag(node);
    switch (name) {
      case 'strong':
      case 'b':
        collectInline(node.children, atoms, marks | STRONG, href, env);
        break;
      case 'em':
      case 'i':
        collectInline(node.children, atoms, marks | EM, href, env);
        break;
      case 's':
      case 'del':
      case 'strike':
        collectInline(node.children, atoms, marks | DEL, href, env);
        break;
      case 'sup':
      case 'sub': {
        const ref = noteReference(node);
        if (ref) {
          atoms.push({
            k: 'raw',
            text: `[^${env.labelOf(ref.key, ref.text)}]`,
            m: 0,
            href: null,
            note: ref.key,
          });
          env.refs.push(ref.key);
          break;
        }
        const text = textContent(node);
        if (name === 'sup' && C.ORDINAL_SUFFIX.test(text.trim()) && /\d/.test(lastChar(atoms))) {
          pushText(atoms, text.trim(), marks, href);
        } else {
          pushText(
            atoms,
            name === 'sup'
              ? scriptText(text, C.SUPERSCRIPT_MAP, '^')
              : scriptText(text, C.SUBSCRIPT_MAP, '_'),
            marks,
            href
          );
        }
        break;
      }
      case 'a': {
        const target = node.attrs.href || '';
        const ref = target.match(NOTE_REF_HREF);
        if (ref) {
          const key = `${ref[1]}-${ref[2]}`;
          atoms.push({
            k: 'raw',
            text: `[^${env.labelOf(key, textContent(node))}]`,
            m: 0,
            href: null,
            note: key,
          });
          env.refs.push(key);
        } else if (NOTE_BACKLINK_HREF.test(target)) {
          // mammoth's "↑" back-link inside a note: dropped
        } else {
          collectInline(
            node.children,
            atoms,
            marks,
            keepLinkTarget(target, textContent(node)) ? target : href,
            env
          );
        }
        break;
      }
      case 'br':
        atoms.push({ k: 'br', text: '', m: 0, href });
        break;
      case 'img':
        break; // images are dropped
      case 'input':
        if ((node.attrs.type || '').toLowerCase() === 'checkbox') {
          atoms.push({
            k: 'raw',
            text: node.attrs.checked !== undefined ? C.CHECKBOX.checked : C.CHECKBOX.unchecked,
            m: 0,
            href: null,
          });
          atoms.push({ k: 'text', text: ' ', m: marks, href, checkboxGap: true });
        }
        break;
      case 'code': {
        const code = textContent(node).replace(/\n/g, ' ');
        if (code.trim()) {
          const longest = Math.max(0, ...(code.match(/`+/g) || []).map((r) => r.length));
          const fence = '`'.repeat(longest + 1);
          const pad = code.startsWith('`') || code.endsWith('`') ? ' ' : '';
          atoms.push({
            k: 'raw',
            text: `${fence}${pad}${code}${pad}${fence}`,
            m: marks,
            href,
            code: true,
          });
        } else pushText(atoms, code, marks, href);
        break;
      }
      default:
        collectInline(node.children, atoms, marks, href, env);
    }
  }
  return atoms;
}

/** Whether an <a href> keeps its URL in the markdown (internal anchors such as #_Toc... and bookmarks never do). */
export function keepLinkTarget(target: string, text: string): boolean {
  const C = MD_CONSTANTS;
  if (!target || target.startsWith('#') || C.UNSAFE_LINK_SCHEME.test(target)) return false;
  return !C.CITATION_LINK_TEXT.test(text.trim());
}

function noteReference(sup: XmlElement): { key: string; text: string } | null {
  const kids = sup.children.filter((c) => isEl(c) || c.trim());
  const only = kids[0];
  if (kids.length !== 1 || !isEl(only) || tag(only) !== 'a') return null;
  const m = (only.attrs.href || '').match(NOTE_REF_HREF);
  return m ? { key: `${m[1]}-${m[2]}`, text: textContent(only) } : null;
}

/* ------------------------------- inline rendering ------------------------------- */

const isNeutral = (a: Atom) => a.k !== 'text' || a.text.trim() === '' || a.math;

/** Trims, merges and splits atoms so emphasis never starts/ends with whitespace. */
function prepareAtoms(input: Atom[], ctx: InlineContext): Atom[] {
  let atoms = input.map((a) => ({ ...a }));
  if (ctx.heading) {
    atoms = atoms.map(
      (a): Atom => (a.k === 'br' ? { k: 'text', text: ' ', m: 0, href: a.href } : a)
    );
    atoms.forEach((a) => {
      a.m = a.k === 'raw' && a.code ? a.m : 0;
    });
  }
  if (ctx.plain) {
    atoms.forEach((a) => {
      a.m &= DEL; // header cells: bold/italic is implied, strikethrough is meaning
    });
  }
  if (ctx.cell) {
    atoms = atoms.map(
      (a): Atom => (a.k === 'br' ? { k: 'text', text: ' ', m: a.m, href: a.href } : a)
    );
  }
  if (ctx.heading) {
    atoms.forEach((a) => {
      if (a.k === 'raw' && a.math === 'display') a.text = a.text.replace(/^\$\$|\$\$$/g, '$');
    });
  }

  const out: Atom[] = [];
  for (const a of atoms) {
    if (a.k === 'br') {
      while (
        out.length &&
        out[out.length - 1].k === 'text' &&
        /\s$/.test(out[out.length - 1].text)
      ) {
        const t = out[out.length - 1];
        t.text = t.text.replace(/\s+$/, '');
        if (!t.text) out.pop();
        else break;
      }
      if (!out.length || out[out.length - 1].k === 'br') continue;
      out.push(a);
    } else if (a.k === 'text' && out.length && out[out.length - 1].k === 'br') {
      const text = a.text.replace(/^\s+/, '');
      if (text) out.push({ ...a, text });
    } else out.push(a);
  }
  while (out.length && out[out.length - 1].k === 'br') out.pop();
  while (out.length && out[0].k === 'text' && !out[0].text.trim()) out.shift();
  while (out.length && out[out.length - 1].k === 'text' && !out[out.length - 1].text.trim())
    out.pop();
  if (out.length && out[0].k === 'text') out[0].text = out[0].text.replace(/^\s+/, '');
  if (out.length && out[out.length - 1].k === 'text') {
    out[out.length - 1].text = out[out.length - 1].text.replace(/\s+$/, '');
  }

  for (let i = 1; i < out.length; i++) {
    if (out[i - 1].checkboxGap && out[i].k === 'text')
      out[i].text = out[i].text.replace(/^\s+/, '');
  }

  const merged: Atom[] = [];
  for (const a of out) {
    const p = merged[merged.length - 1];
    if (p && p.k === 'text' && a.k === 'text' && p.m === a.m && p.href === a.href) p.text += a.text;
    else merged.push(a);
  }
  const split: Atom[] = [];
  for (const a of merged) {
    if (a.k !== 'text' || !a.m) {
      split.push(a);
      continue;
    }
    const m = a.text.match(/^(\s*)([\s\S]*?)(\s*)$/) as RegExpMatchArray; // always matches
    if (m[1]) split.push({ ...a, text: m[1] });
    if (m[2]) split.push({ ...a, text: m[2] });
    if (m[3]) split.push({ ...a, text: m[3] });
  }
  return split;
}

/** Neutral atoms (whitespace, breaks, raw) take the marks shared by both neighbours inside the same link. */
function settleNeutralMarks(atoms: Atom[]): void {
  const markOf = atoms.map((a) => (isNeutral(a) ? null : a.m));
  for (let i = 0; i < atoms.length; i++) {
    if (markOf[i] !== null) continue;
    let p = i - 1;
    while (p >= 0 && markOf[p] === null && atoms[p].href === atoms[i].href) p--;
    let n = i + 1;
    while (n < atoms.length && markOf[n] === null && atoms[n].href === atoms[i].href) n++;
    const pm = p >= 0 && atoms[p].href === atoms[i].href ? (markOf[p] ?? 0) : 0;
    const nm = n < atoms.length && atoms[n].href === atoms[i].href ? (markOf[n] ?? 0) : 0;
    atoms[i].m = atoms[i].code ? atoms[i].m & pm & nm : pm & nm;
  }
}

const firstChar = (a: Atom) => (a.k === 'br' ? '\n' : a.text[0] || '');
const endChar = (a: Atom) => (a.k === 'br' ? '\n' : a.text.slice(-1));

/** Moves edge punctuation out of a delimiter run when CommonMark flanking would otherwise fail. */
function fixFlanking(atoms: Atom[]): void {
  const fixOne = () => {
    for (const bit of MARK_ORDER) {
      for (let i = 0; i < atoms.length; i++) {
        if (
          !(atoms[i].m & bit) ||
          (i > 0 && atoms[i - 1].m & bit && atoms[i - 1].href === atoms[i].href)
        ) {
          continue;
        }
        let j = i;
        while (j + 1 < atoms.length && atoms[j + 1].m & bit && atoms[j + 1].href === atoms[i].href)
          j++;
        const prev = i > 0 ? endChar(atoms[i - 1]) : '';
        const next = j + 1 < atoms.length ? firstChar(atoms[j + 1]) : '';
        if (!leftFlanking(prev, firstChar(atoms[i]))) return peel(atoms, i, bit, 'start');
        if (!rightFlanking(endChar(atoms[j]), next)) return peel(atoms, j, bit, 'end');
        i = j;
      }
    }
    return false;
  };
  for (let guard = 0; guard < 4 * atoms.length + 8 && fixOne(); guard++);
}

/** Removes `bit` from leading/trailing punctuation (or the whole atom when it is not plain text). */
function peel(atoms: Atom[], index: number, bit: number, side: 'start' | 'end'): boolean {
  const a = atoms[index];
  if (a.k !== 'text') {
    a.m &= ~bit;
    return true;
  }
  const re = side === 'start' ? /^[\p{P}\p{S}\s]+/u : /[\p{P}\p{S}\s]+$/u;
  const m = a.text.match(re);
  if (!m || m[0].length === a.text.length) {
    a.m &= ~bit;
    return true;
  }
  const edge = { ...a, text: m[0], m: a.m & ~bit };
  const rest = {
    ...a,
    text: side === 'start' ? a.text.slice(m[0].length) : a.text.slice(0, -m[0].length),
  };
  atoms.splice(index, 1, ...(side === 'start' ? [edge, rest] : [rest, edge]));
  return true;
}

function renderUrl(url: string): string {
  return /[\s()<>]/.test(url)
    ? url
        .replace(/ /g, '%20')
        .replace(/\(/g, '%28')
        .replace(/\)/g, '%29')
        .replace(/</g, '%3C')
        .replace(/>/g, '%3E')
    : url;
}

/** Renders prepared atoms to a single markdown string ('\n' between hard-broken lines, not yet escaped per line). */
function renderAtoms(atoms: Atom[], ctx: InlineContext): string {
  let plain = '';
  const offsets = atoms.map((a) => {
    const o = plain.length;
    plain += a.k === 'br' ? '\n' : a.text;
    return o;
  });
  let out = '';
  let i = 0;
  while (i < atoms.length) {
    const href = atoms[i].href;
    let j = i;
    while (j + 1 < atoms.length && atoms[j + 1].href === href) j++;
    const inner = renderMarked(atoms, i, j, plain, offsets, { ...ctx, inLink: Boolean(href) });
    if (href && /(^|[^\\])!$/.test(out)) out = `${out.slice(0, -1)}\\!`; // '![' would start an image
    if (href) {
      const text = plain.slice(offsets[i], j + 1 < atoms.length ? offsets[j + 1] : plain.length);
      const mail = href.startsWith('mailto:') ? href.slice(7) : null;
      if (text.trim()) {
        if (
          text === href &&
          MD_CONSTANTS.SAFE_BARE_URL.test(href) &&
          atoms.slice(i, j + 1).every((a) => !a.m)
        ) {
          out += href;
        } else if (
          mail &&
          text === mail &&
          MD_CONSTANTS.SAFE_BARE_EMAIL.test(mail) &&
          atoms.slice(i, j + 1).every((a) => !a.m)
        ) {
          out += mail;
        } else out += `[${inner}](${renderUrl(href)})`;
      }
    } else out += inner;
    i = j + 1;
  }
  return out;
}

function renderMarked(
  atoms: Atom[],
  from: number,
  to: number,
  plain: string,
  offsets: number[],
  ctx: InlineContext
): string {
  const D = MD_CONSTANTS.DELIMITERS;
  let out = '';
  const stack: number[] = [];
  const runEnd = (bit: number, i: number) => {
    let j = i;
    while (j + 1 <= to && atoms[j + 1].m & bit) j++;
    return j;
  };
  for (let i = from; i <= to; i++) {
    const a = atoms[i];
    const want = a.m;
    // close marks that end here (and everything opened after them, re-opened below)
    const k = stack.findIndex((bit) => !(want & bit));
    if (k !== -1) {
      for (let s = stack.length - 1; s >= k; s--) out += D[stack[s]];
      stack.length = k;
    }
    const toOpen = MARK_ORDER.filter((bit) => want & bit && !stack.includes(bit)).sort(
      (x, y) => runEnd(y, i) - runEnd(x, i)
    );
    for (const bit of toOpen) {
      out += D[bit];
      stack.push(bit);
    }
    if (a.k === 'br') out += '\n';
    else if (a.k === 'raw') out += ctx.cell ? a.text.replace(/\|/g, '\\|') : a.text;
    else {
      out += escapeText(a.text, plain, offsets[i], {
        ...ctx,
        inDel: Boolean(want & DEL),
        marked: Boolean(want),
      });
    }
  }
  for (let s = stack.length - 1; s >= 0; s--) out += D[stack[s]];
  return out;
}

/** atoms -> markdown inline text. Lines (hard breaks) are joined with a backslash break. */
export function renderInline(rawAtoms: Atom[], ctx: InlineContext = {}): string {
  const atoms = prepareAtoms(rawAtoms, ctx);
  if (!atoms.length) return '';
  settleNeutralMarks(atoms);
  fixFlanking(atoms);
  const text = renderAtoms(atoms, ctx);
  if (ctx.cell || ctx.heading) return text.replace(/\n/g, ' ').trim();
  return text
    .split('\n')
    .map((line, n) => (ctx.noLineStartEscape && n === 0 ? line : escapeLineStart(line, n > 0)))
    .join('\\\n');
}

/* ------------------------------------ blocks ------------------------------------ */

const indentLines = (text: string, indent: string) =>
  text
    .split('\n')
    .map((l, n) => (n === 0 || !l ? l : indent + l))
    .join('\n');

/** Shift+Enter twice = a paragraph break. */
function splitOnDoubleBreaks(atoms: Atom[]): Atom[][] {
  const groups: Atom[][] = [[]];
  for (let i = 0; i < atoms.length; i++) {
    const a = atoms[i];
    if (a.k === 'br') {
      let j = i + 1;
      while (j < atoms.length && atoms[j].k === 'text' && !atoms[j].text.trim()) j++;
      if (j < atoms.length && atoms[j].k === 'br') {
        groups.push([]);
        i = j;
        while (
          i + 1 < atoms.length &&
          (atoms[i + 1].k === 'br' || (atoms[i + 1].k === 'text' && !atoms[i + 1].text.trim()))
        ) {
          i++;
        }
        continue;
      }
    }
    groups[groups.length - 1].push(a);
  }
  return groups;
}

/** SmartArt outline -> nested bullet list (or '; '-joined text when it sits inside other inline content). */
function diagramBlock(items: DiagramItem[]): string {
  return items
    .map(
      (it) =>
        `${'  '.repeat(it.level)}${MD_CONSTANTS.BULLET} ${renderInline([{ k: 'text', text: it.text, m: 0, href: null }], {})}`
    )
    .join('\n');
}

function renderParagraph(el: XmlParent, env: RenderEnv, ctx: InlineContext): string[] {
  let atoms = collectInline(el.children, [], 0, null, env);
  if (atoms.some((a) => a.diagram !== undefined)) {
    const items = (a: Atom) => env.diagrams[a.diagram as number] || [];
    const solid = atoms.filter((a) => !(a.k === 'text' && !a.text.trim()) && a.k !== 'br');
    if (!ctx.cell && solid.every((a) => a.diagram !== undefined)) {
      return solid.map((a) => diagramBlock(items(a))).filter(Boolean);
    }
    atoms = atoms.map(
      (a): Atom =>
        a.diagram !== undefined
          ? {
              k: 'text',
              text: items(a)
                .map((it) => it.text)
                .join('; '),
              m: 0,
              href: null,
            }
          : a
    );
  }
  const groups = ctx.cell ? [atoms] : splitOnDoubleBreaks(atoms);
  const pieces = ctx.cell ? groups : groups.flatMap((group) => splitLongParagraph(group));
  return pieces
    .map((g) => renderInline(g, ctx))
    .filter((s) => s.trim() && !MD_CONSTANTS.RESIDUE_PARAGRAPH.test(s));
}

const atomChars = (a: Atom) => (a.text?.length ?? 0) + (a.href ? a.href.length : 0);
const SENTENCE_END = /[.!?…]["'”’)\]]*\s+/g;

/** Atoms of one over-long paragraph -> pieces of at most MAX_PARAGRAPH_CHARS (each rendered as its own paragraph). */
function splitLongParagraph(atoms: Atom[]): Atom[][] {
  const maxChars = MD_CONSTANTS.MAX_PARAGRAPH_CHARS;
  let total = 0;
  for (const a of atoms) total += atomChars(a);
  if (total <= maxChars) return [atoms];
  const minChars = Math.floor(maxChars * MD_CONSTANTS.MIN_PARAGRAPH_PIECE_SHARE);
  const pieces: Atom[][] = [[]];
  let size = 0;
  const newPiece = () => {
    if (pieces[pieces.length - 1].length) pieces.push([]);
    size = 0;
  };
  for (const atom of atoms) {
    if (atom.k === 'br' && size >= minChars) {
      newPiece();
      continue;
    }
    let rest = atom;
    while (rest.k === 'text' && size + atomChars(rest) > maxChars) {
      const cut = textCut(
        rest.text,
        maxChars - size - (rest.href ? rest.href.length : 0),
        minChars - size
      );
      if (cut <= 0) break;
      pieces[pieces.length - 1].push({ ...rest, text: rest.text.slice(0, cut) });
      newPiece();
      rest = { ...rest, text: rest.text.slice(cut).replace(/^\s+/, '') };
    }
    if (size > 0 && size + atomChars(rest) > maxChars) newPiece();
    pieces[pieces.length - 1].push(rest);
    size += atomChars(rest);
  }
  return pieces.filter((piece) =>
    piece.some((a) => a.k !== 'br' && !(a.k === 'text' && !a.text.trim()))
  );
}

/** Where to cut `text` within `budget` chars: after the last sentence end, else the last space; never before `floor`. */
function textCut(text: string, budget: number, floor: number): number {
  if (budget <= 0) return 0;
  const window = text.slice(0, budget);
  let cut = 0;
  for (const m of window.matchAll(SENTENCE_END)) {
    if (m.index + m[0].length > floor) cut = m.index + m[0].length;
  }
  if (cut === 0) {
    const space = window.search(/\s\S*$/);
    if (space > floor) cut = space + 1;
  }
  if (cut === 0 && floor <= 0 && budget < text.length) {
    cut = /[\uD800-\uDBFF]/.test(text[budget - 1]) ? budget - 1 : budget;
  }
  return cut;
}

function renderHeading(el: XmlElement, env: RenderEnv): string[] {
  const level = Number(tag(el)[1]);
  let text = renderInline(collectInline(el.children, [], 0, null, env), { heading: true });
  if (!text) return [];
  text = text.replace(/(^|\s)(#+)$/, '$1\\$2'); // a trailing ' #' would be read as a closing sequence
  return [`${'#'.repeat(level)} ${text}`];
}

function renderList(el: XmlElement, env: RenderEnv, ctx: InlineContext): string[] {
  const ordered = tag(el) === 'ol';
  const start = ordered ? parseInt(el.attrs.start || '1', 10) || 1 : 1;
  const items = el.children.filter((c) => isEl(c) && tag(c) === 'li') as XmlElement[];
  let loose = false;
  const rendered = items.map((li, n) => {
    const marker = ordered ? `${start + n}.` : MD_CONSTANTS.BULLET;
    const indent = ' '.repeat(marker.length + 1);
    const parts = renderMixed(li.children, env, ctx);
    if (parts.filter((p) => p.kind !== 'list').length > 1) loose = true;
    let body = '';
    parts.forEach((p, idx) => {
      if (idx === 0) {
        body =
          p.kind === 'list'
            ? `\n${indent}${indentLines(p.text, indent)}`
            : indentLines(p.text, indent);
      } else body += `${p.kind === 'list' ? '\n' : '\n\n'}${indent}${indentLines(p.text, indent)}`;
    });
    return body.startsWith('\n') ? `${marker}${body}` : `${marker} ${body}`.trimEnd();
  });
  return [rendered.join(loose ? '\n\n' : '\n')];
}

/** A rendered block of mixed content: a paragraph, a nested list or another block. */
interface MixedPart {
  kind: 'p' | 'list' | 'block';
  text: string;
}

/** Renders a mix of inline nodes and blocks (list items, notes, cells as blocks). */
function renderMixed(nodes: XmlNode[], env: RenderEnv, ctx: InlineContext): MixedPart[] {
  const parts: MixedPart[] = [];
  let inline: XmlNode[] = [];
  const flush = () => {
    if (!inline.length) return;
    for (const text of renderParagraph({ children: inline }, env, ctx))
      parts.push({ kind: 'p', text });
    inline = [];
  };
  for (const node of nodes) {
    if (isEl(node) && BLOCK_TAGS.has(tag(node))) {
      flush();
      const kind = tag(node) === 'ul' || tag(node) === 'ol' ? 'list' : 'block';
      for (const text of renderBlock(node, env, ctx)) parts.push({ kind, text });
    } else inline.push(node);
  }
  flush();
  return parts;
}

function cellText(cell: XmlElement, env: RenderEnv, plain = false): string {
  const C = MD_CONSTANTS;
  const parts: string[] = [];
  let inline: XmlNode[] = [];
  const flush = () => {
    if (inline.length)
      parts.push(renderInline(collectInline(inline, [], 0, null, env), { cell: true, plain }));
    inline = [];
  };
  for (const node of cell.children) {
    if (!isEl(node) || !BLOCK_TAGS.has(tag(node))) {
      inline.push(node);
      continue;
    }
    flush();
    const name = tag(node);
    if (name === 'ul' || name === 'ol') {
      node.children
        .filter((c): c is XmlElement => isEl(c) && tag(c) === 'li')
        .forEach((li, n) => {
          parts.push(`${name === 'ol' ? `${n + 1}. ` : C.CELL_BULLET}${cellText(li, env, plain)}`);
        });
    } else if (name === 'table') {
      const rows = tableRows(node).map((r) =>
        r.cells
          .map((c) => cellText(c.el, env, plain))
          .filter(Boolean)
          .join(C.NESTED_TABLE_SEPARATORS.cell)
      );
      parts.push(rows.filter(Boolean).join(C.NESTED_TABLE_SEPARATORS.row));
    } else if (/^h[1-6]$/.test(name) || name === 'p' || name === 'pre') {
      parts.push(
        renderInline(
          collectInline(name === 'pre' ? [textContent(node)] : node.children, [], 0, null, env),
          { cell: true, plain }
        )
      );
    } else parts.push(cellText(node, env, plain));
  }
  flush();
  return parts.filter((p) => p.trim()).join(C.CELL_BLOCK_SEPARATOR);
}

interface TableCell {
  el: XmlElement;
  colspan: number;
  rowspan: number;
  spanOf?: undefined;
}

/** A grid slot covered by the column span of `spanOf` (first row of the span). */
interface SpanSlot {
  spanOf: TableCell;
  el?: undefined;
}

/** A grid slot: its origin cell, a column-span continuation, or null (row-spanned / missing). */
type GridSlot = TableCell | SpanSlot | null;

interface TableRow {
  cells: TableCell[];
  header: boolean;
}

function tableRows(table: XmlElement): TableRow[] {
  const rows: TableRow[] = [];
  const visit = (el: XmlElement, inHead: boolean) => {
    for (const c of el.children) {
      if (!isEl(c)) continue;
      const name = tag(c);
      if (name === 'thead') visit(c, true);
      else if (name === 'tbody' || name === 'tfoot') visit(c, false);
      else if (name === 'tr') {
        const cells = c.children
          .filter((x): x is XmlElement => isEl(x) && (tag(x) === 'td' || tag(x) === 'th'))
          .map((x) => ({
            el: x,
            colspan: Math.max(1, parseInt(x.attrs.colspan || '1', 10) || 1),
            rowspan: Math.max(1, parseInt(x.attrs.rowspan || '1', 10) || 1),
          }));
        rows.push({ cells, header: inHead });
      }
    }
  };
  visit(table, false);
  return rows;
}

/** Places cells on a grid honouring rowspan/colspan; a slot holds its origin cell or null (spanned / missing). */
function tableGrid(rows: TableRow[]): GridSlot[][] {
  const grid: (GridSlot | undefined)[][] = [];
  rows.forEach((row, r) => {
    grid[r] = grid[r] || [];
    let col = 0;
    for (const cell of row.cells) {
      while (grid[r][col] !== undefined) col++;
      for (let dr = 0; dr < cell.rowspan && r + dr < rows.length; dr++) {
        grid[r + dr] = grid[r + dr] || [];
        for (let dc = 0; dc < cell.colspan; dc++) {
          let slot: GridSlot = null;
          if (dr === 0 && dc === 0) slot = cell;
          else if (dr === 0) slot = { spanOf: cell };
          grid[r + dr][col + dc] = slot;
        }
      }
      col += cell.colspan;
    }
  });
  const width = Math.max(0, ...grid.map((r) => r.length));
  return grid.map((r) => Array.from({ length: width }, (_, c) => r[c] ?? null));
}

function renderTable(el: XmlElement, env: RenderEnv, ctx: InlineContext): string[] {
  const C = MD_CONSTANTS;
  const rows = tableRows(el);
  if (!rows.length) return [];
  let width = 0;
  for (const r of rows) {
    let span = 0;
    for (const c of r.cells) span += c.colspan;
    width = Math.max(width, span);
  }
  if (width <= 1) {
    return rows.flatMap((r) =>
      r.cells.flatMap((c) => renderMixed(c.el.children, env, ctx).map((p) => p.text))
    );
  }
  const isEmpty = (cell: GridSlot) => !cell || !cell.el || !textContent(cell.el).trim();
  const grid = tableGrid(rows).filter((r) => r.some((c) => !isEmpty(c)));
  if (!grid.length) return [];
  const flattenRows = (gridRows: GridSlot[][]) =>
    gridRows.flatMap((r) =>
      r
        .filter((c) => !isEmpty(c))
        .flatMap((c) =>
          renderMixed((c as TableCell).el.children, env, ctx).map((part) => part.text)
        )
    );
  const oversized = (r: GridSlot[]) =>
    r.some((c) => c && c.el && textContent(c.el).length > C.LAYOUT_CELL_MAX_CHARS);
  const textColumns = grid[0].map((_, i) => i).filter((i) => grid.some((r) => !isEmpty(r[i])));
  if (textColumns.length <= 1) return flattenRows(grid);
  // full-width single-cell rows at the edges are a title / a note, not data
  const before: string[] = [];
  const after: string[] = [];
  const banner = (r: GridSlot[]) => {
    const first = r[0];
    return r.filter((c) => !isEmpty(c)).length === 1 && first && first.el && first.colspan >= width;
  };
  // a banner row's first slot is its (only) origin cell
  const bannerText = (r: GridSlot[]) =>
    renderMixed((r[0] as TableCell).el.children, env, ctx).map((p) => p.text);
  while (grid.length > 2 && banner(grid[0])) before.push(...bannerText(grid.shift() as GridSlot[]));
  while (grid.length > 2 && banner(grid[grid.length - 1])) {
    after.unshift(...bannerText(grid.pop() as GridSlot[]));
  }
  const [headRow, ...bodyRows] = grid;
  if (grid.some(oversized) && (oversized(headRow) || bodyRows.every(oversized))) {
    return [...before, ...flattenRows(grid), ...after]; // a layout table: nothing table-like is left
  }
  const head = headRow.map((c) => (c && c.el ? cellText(c.el, env, true) : ''));
  headRow.forEach((c, i) => {
    // repeat a SHORT spanning header label so every column is named (never long layout-table content)
    if (c && c.spanOf && c.spanOf.colspan <= C.FILL_SPANNED_HEADER_MAX_SPAN) {
      const label = head[headRow.indexOf(c.spanOf)] ?? '';
      if (label.length <= C.FILL_SPANNED_HEADER_MAX_CHARS) head[i] = label;
    }
  });
  const line = (cells: string[]) => `|${cells.join('|')}|`;
  const trimEnd = (cells: string[]) => {
    let n = cells.length;
    while (n > 1 && !cells[n - 1]) n--;
    return cells.slice(0, n);
  };
  const tableOf = (gridRows: GridSlot[][]) =>
    [
      line(head),
      line(head.map(() => '-')),
      ...gridRows.map((r) => line(trimEnd(r.map((c) => (c && c.el ? cellText(c.el, env) : ''))))),
    ].join('\n');
  // rows with an oversized cell become blocks; the rows between them stay table pieces under the same header
  const blocks: string[] = [];
  let pending: GridSlot[][] = [];
  for (const r of bodyRows) {
    if (!oversized(r)) {
      pending.push(r);
      continue;
    }
    if (pending.length) blocks.push(tableOf(pending));
    pending = [];
    blocks.push(...flattenRows([r]));
  }
  if (pending.length || !blocks.length) blocks.push(tableOf(pending));
  return [...before, ...blocks, ...after];
}

function renderBlockquote(el: XmlElement, env: RenderEnv, ctx: InlineContext): string[] {
  const inner = renderBlocks(el.children, env, ctx).join('\n\n');
  if (!inner.trim()) return [];
  return [
    inner
      .split('\n')
      .map((l) => (l ? `> ${l}` : '>'))
      .join('\n'),
  ];
}

function renderPre(el: XmlElement): string[] {
  const code = textContent(el).replace(/\s+$/, '');
  if (!code.trim()) return [];
  const longest = Math.max(2, ...(code.match(/`{3,}/g) || []).map((r) => r.length));
  const fence = '`'.repeat(longest + 1);
  return [`${fence}\n${code}\n${fence}`];
}

function renderBlock(el: XmlElement, env: RenderEnv, ctx: InlineContext): string[] {
  const name = tag(el);
  if (name === 'p') return renderParagraph(el, env, ctx);
  if (/^h[1-6]$/.test(name)) return renderHeading(el, env);
  if (name === 'ul' || name === 'ol') return isNotesList(el) ? [] : renderList(el, env, ctx);
  if (name === 'table') return renderTable(el, env, ctx);
  if (name === 'blockquote') return renderBlockquote(el, env, ctx);
  if (name === 'pre') return renderPre(el);
  if (name === 'dl' || name === 'hr') return [];
  return renderBlocks(el.children, env, ctx);
}

function renderBlocks(nodes: XmlNode[], env: RenderEnv, ctx: InlineContext): string[] {
  return renderMixed(nodes, env, ctx).map((p) => p.text);
}

const isNotesList = (el: XmlElement) => {
  const items = el.children.filter(isEl);
  return (
    items.length > 0 && items.every((li) => tag(li) === 'li' && NOTE_ID.test(li.attrs.id || ''))
  );
};

/* ------------------------------------ notes ------------------------------------ */

function collectNotes(root: XmlElement): Map<string, XmlElement> {
  const notes = new Map<string, XmlElement>();
  for (const el of root.children) {
    if (!isEl(el) || tag(el) !== 'ol' || !isNotesList(el)) continue;
    for (const li of el.children.filter(isEl)) notes.set(li.attrs.id, li);
  }
  return notes;
}

function renderNoteDefinition(key: string, env: RenderEnv): string {
  const li = env.notes.get(key);
  if (!li) return '';
  const blocks = renderBlocks(li.children, env, {});
  if (!blocks.length) return '';
  const indent = '    ';
  const [first, ...rest] = blocks;
  return [
    `[^${env.labels.get(key)}]: ${indentLines(first, indent)}`,
    ...rest.map((b) => indent + indentLines(b, indent)),
  ].join('\n\n');
}

/* ------------------------------------- entry ------------------------------------- */

/**
 * @param html mammoth.convertToHtml(...).value
 * @param context SmartArt outlines referenced by the pre-pass sentinels
 * @returns GFM markdown (not yet run through the shared normalizer)
 */
export function htmlToMarkdown(html: string, context: { diagrams?: DiagramItem[][] } = {}): string {
  const root = parseXml(`<root>${html}</root>`).children[0] as XmlElement;
  const env: RenderEnv = {
    diagrams: context.diagrams || [],
    notes: collectNotes(root),
    labels: new Map(),
    refs: [],
    labelOf(key, text) {
      let label = this.labels.get(key);
      if (label === undefined) {
        const shown = (text || '').replace(/[[\]\s]/g, '');
        label =
          /^[\w-]+$/.test(shown) && ![...this.labels.values()].includes(shown)
            ? shown
            : `${this.labels.size + 1}`;
        this.labels.set(key, label);
      }
      return label;
    },
  };
  const emitted = new Set<string>();
  const out: string[] = [];
  const flushNotes = () => {
    for (let i = 0; i < env.refs.length; i++) {
      const key = env.refs[i];
      if (emitted.has(key)) continue;
      emitted.add(key);
      const def = renderNoteDefinition(key, env); // may push nested refs onto env.refs
      if (def) out.push(def);
    }
  };
  for (const node of root.children) {
    if (!isEl(node)) {
      if (node.trim()) out.push(...renderParagraph({ children: [node] }, env, {}));
      continue;
    }
    out.push(
      ...(BLOCK_TAGS.has(tag(node))
        ? renderBlock(node, env, {})
        : renderParagraph({ children: [node] }, env, {}))
    );
    flushNotes(); // a note goes right after the block that references it (better chunks)
  }
  for (const key of env.notes.keys()) {
    if (emitted.has(key) || key.startsWith('comment-')) continue;
    env.labelOf(key, '');
    emitted.add(key);
    const def = renderNoteDefinition(key, env);
    if (def) out.push(def);
  }
  return `${dropEmptyNavigationHeadings(out.filter((b) => b.trim())).join('\n\n')}\n`;
}

/** "Contents" / "List of Figures" headings whose generated entries were dropped (empty section). */
export function dropEmptyNavigationHeadings(blocks: string[]): string[] {
  const level = (b: string) => (b.match(/^(#{1,6}) /) || [])[1]?.length ?? 0;
  return blocks.filter((b, i) => {
    const l = level(b);
    if (!l || !MD_CONSTANTS.NAVIGATION_HEADING.test(b.slice(l + 1).trim())) return true;
    const nextLevel = i + 1 < blocks.length ? level(blocks[i + 1]) : 1;
    return !(nextLevel && nextLevel <= l);
  });
}
