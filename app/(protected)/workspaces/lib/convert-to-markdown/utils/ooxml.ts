/**
 * Shared helpers for the DOCX and PPTX converters, whose files are ZIP archives containing XML parts.
 *
 * - assertOoxmlPackage: checks file format, ZIP entries, and declared XML sizes before unpacking.
 * - openOoxmlPackage / createPartReader: opens packages and reads parts with enforced size limits.
 * - decodeXmlBytes / parseXml: decodes bytes and builds an XML tree with normalized namespace prefixes.
 * - relsPathOf / exceedsXmlDepth: builds relationship-file paths and checks approximate XML nesting depth.
 * - childElements / child / path / findAll / textContent: finds elements and extracts text.
 *
 * Environment-neutral: Uint8Array/DataView/TextDecoder + jszip (no Buffer, no fs, no DOM) | works in browsers, Web Workers, and Node.js without filesystem or browser DOM APIs.
 */
import JSZip from 'jszip';
import {
  CONVERSION_ERROR_CODES as CODES,
  ConversionError,
  DETAIL_MAX_LENGTH,
  toConversionError,
} from '@/app/(protected)/workspaces/lib/convert-to-markdown/contract';

export type OoxmlKind = 'docx' | 'pptx';

const MB = 1024 * 1024;

export const OOXML_PACKAGE = Object.freeze({
  /** Per-format limits (bytes actually inflated). DOCX reads ~10 parts; a deck reads every slide, layout, master,
   *  notes page, chart and diagram, hence the larger total. */
  LIMITS: Object.freeze({
    docx: Object.freeze({ maxPartBytes: 20 * MB, maxTotalBytes: 40 * MB }),
    pptx: Object.freeze({ maxPartBytes: 25 * MB, maxTotalBytes: 200 * MB }),
  }),
  /** Element nesting limit for parts walked recursively (mammoth overflows Node's stack at ~1,365 nested tables). */
  MAX_XML_DEPTH: 256,
  /** Parts whose DECLARED size is checked before anything is inflated. */
  INFLATED_PART_PATTERN: /\.(?:xml|rels)$/i,
  MAX_ZIP_ENTRIES: 10_000,
  CONTENT_TYPES_PART: '[Content_Types].xml',
  /** Main-part content type each kind must declare (a .pptx renamed to .docx is WRONG_FORMAT, not CORRUPT). */
  MAIN_CONTENT_TYPE: Object.freeze({
    docx: /wordprocessingml\.(?:document|template)(?:\.macroEnabled)?\.main\+xml/i,
    pptx: /presentationml\.(?:presentation|slideshow|template)(?:\.macroEnabled)?\.main\+xml/i,
  }),
  /** Stream names (UTF-16LE in the CFB directory) that identify the legacy binary format of each kind. */
  LEGACY_STREAM: Object.freeze({ docx: 'WordDocument', pptx: 'PowerPoint Document' }),
  ENCRYPTED_STREAMS: Object.freeze(['EncryptedPackage', 'EncryptionInfo']),
  /** Wording per kind for user-facing messages. */
  LABELS: Object.freeze({
    docx: Object.freeze({
      noun: 'document',
      app: 'Word',
      ext: '.docx',
      legacy: 'Word 97-2003 (.doc)',
    }),
    pptx: Object.freeze({
      noun: 'presentation',
      app: 'PowerPoint',
      ext: '.pptx',
      legacy: 'PowerPoint 97-2003 (.ppt)',
    }),
  }),
  CFB_SIGNATURE: Object.freeze([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
  ZIP_SIGNATURE: Object.freeze([0x50, 0x4b, 0x03, 0x04]),
  EOCD_SIGNATURE: 0x06054b50,
  CENTRAL_FILE_HEADER_SIGNATURE: 0x02014b50,
  CENTRAL_FILE_HEADER_SIZE: 46,
  EOCD_MIN_SIZE: 22,
  EOCD_MAX_COMMENT: 0xffff,
  ZIP64_MARKER: 0xffffffff,
  SNIFF_BYTES: 512,
});

const P = OOXML_PACKAGE;

/** What sniffContainer() recognizes from the first bytes. */
export type ContainerKind = 'empty' | 'zip' | 'cfb' | 'rtf' | 'pdf' | 'html' | 'xml' | 'unknown';

/** One zip central-directory entry (size as DECLARED by the file). */
export interface ZipEntry {
  name: string;
  uncompressedSize: number;
}

/** Size-capped access to the parts of an opened package. */
export interface PartReader {
  has(name: string | null | undefined): boolean;
  /** Decoded text (UTF-8, or UTF-16 with BOM); null when the part is missing. Cached per part. */
  text(name: string): Promise<string | null>;
}

const startsWith = (bytes: Uint8Array, signature: readonly number[]) =>
  signature.every((b, i) => bytes[i] === b);

function containsUtf16le(bytes: Uint8Array, text: string): boolean {
  const pattern = new Uint8Array(text.length * 2);
  for (let i = 0; i < text.length; i++) pattern[i * 2] = text.charCodeAt(i);
  outer: for (let i = 0; i <= bytes.length - pattern.length; i++) {
    for (let j = 0; j < pattern.length; j++) if (bytes[i + j] !== pattern[j]) continue outer;
    return true;
  }
  return false;
}

export function sniffContainer(bytes: Uint8Array): ContainerKind {
  if (bytes.length === 0) return 'empty';
  if (startsWith(bytes, P.ZIP_SIGNATURE)) return 'zip';
  if (startsWith(bytes, P.CFB_SIGNATURE)) return 'cfb';
  const head = new TextDecoder('utf-8', { fatal: false })
    .decode(bytes.subarray(0, P.SNIFF_BYTES))
    .replace(/^\uFEFF/, '')
    .trimStart();
  if (head.startsWith('{\\rtf')) return 'rtf';
  if (head.startsWith('%PDF')) return 'pdf';
  if (/^<(?:!doctype html|html|head|body)\b/i.test(head)) return 'html';
  if (head.startsWith('<')) return 'xml';
  return 'unknown';
}

/** OLE2/CFB container: 'encrypted-ooxml' | 'legacy' (binary format of `kind`) | 'other'. */
export function classifyCfb(
  bytes: Uint8Array,
  kind: OoxmlKind
): 'encrypted-ooxml' | 'legacy' | 'other' {
  if (P.ENCRYPTED_STREAMS.some((name) => containsUtf16le(bytes, name))) return 'encrypted-ooxml';
  if (containsUtf16le(bytes, P.LEGACY_STREAM[kind])) return 'legacy';
  return 'other';
}

/** Zip central directory without inflating anything. */
export function readZipDirectory(bytes: Uint8Array, kind: OoxmlKind): ZipEntry[] {
  const label = P.LABELS[kind];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const minStart = Math.max(0, bytes.length - P.EOCD_MIN_SIZE - P.EOCD_MAX_COMMENT);
  let eocd = -1;
  for (let i = bytes.length - P.EOCD_MIN_SIZE; i >= minStart; i--) {
    if (view.getUint32(i, true) === P.EOCD_SIGNATURE) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) {
    throw new ConversionError(
      CODES.CORRUPT,
      `The file is not a complete ${label.ext} (zip end record missing).`
    );
  }
  const entryCount = view.getUint16(eocd + 10, true);
  let offset = view.getUint32(eocd + 16, true);
  if (entryCount > P.MAX_ZIP_ENTRIES) {
    throw new ConversionError(CODES.TOO_LARGE, `The ${label.ext} contains too many parts.`);
  }
  const decoder = new TextDecoder('utf-8');
  const entries: ZipEntry[] = [];
  for (let n = 0; n < entryCount; n++) {
    if (
      offset + P.CENTRAL_FILE_HEADER_SIZE > bytes.length ||
      view.getUint32(offset, true) !== P.CENTRAL_FILE_HEADER_SIGNATURE
    ) {
      throw new ConversionError(CODES.CORRUPT, `The ${label.ext} zip directory is damaged.`);
    }
    const uncompressedSize = view.getUint32(offset + 24, true);
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const start = offset + P.CENTRAL_FILE_HEADER_SIZE;
    entries.push({
      name: decoder.decode(bytes.subarray(start, start + nameLength)),
      uncompressedSize,
    });
    offset = start + nameLength + extraLength + commentLength;
  }
  return entries;
}

/** Throws a typed ConversionError unless the bytes look like a convertible, reasonably sized package of `kind`. */
export function assertOoxmlPackage(bytes: Uint8Array, kind: OoxmlKind): void {
  const label = P.LABELS[kind];
  const container = sniffContainer(bytes);
  if (container === 'empty') throw new ConversionError(CODES.EMPTY, 'The file is empty.');
  if (container === 'cfb') {
    const cfb = classifyCfb(bytes, kind);
    if (cfb === 'encrypted-ooxml') {
      throw new ConversionError(
        CODES.ENCRYPTED,
        `This ${label.noun} is password-protected. Remove the password in ${label.app} and upload it again.`
      );
    }
    if (cfb === 'legacy') {
      throw new ConversionError(
        CODES.LEGACY_FORMAT,
        `This is an old ${label.legacy} file renamed to ${label.ext}. Open it in ${label.app} and use "Save As" ${label.ext}.`
      );
    }
    throw new ConversionError(CODES.WRONG_FORMAT, `This file is not a ${label.ext} ${label.noun}.`);
  }
  if (container !== 'zip') {
    throw new ConversionError(
      CODES.WRONG_FORMAT,
      `This file is not a ${label.ext} ${label.noun} (looks like ${container}).`
    );
  }

  const entries = readZipDirectory(bytes, kind);
  if (!entries.some((e) => e.name === P.CONTENT_TYPES_PART)) {
    throw new ConversionError(
      CODES.WRONG_FORMAT,
      `This zip file is not a ${label.app} ${label.noun}.`
    );
  }
  const { maxPartBytes } = P.LIMITS[kind];
  for (const entry of entries) {
    if (!P.INFLATED_PART_PATTERN.test(entry.name)) continue;
    if (entry.uncompressedSize === P.ZIP64_MARKER || entry.uncompressedSize > maxPartBytes) {
      throw new ConversionError(
        CODES.TOO_LARGE,
        `The ${label.noun} part ${entry.name} is too large to convert.`
      );
    }
  }
}

/** Element nesting depth check without parsing (linear scan; '>' inside attribute values may skew it slightly). */
export function exceedsXmlDepth(xml: string): boolean {
  let depth = 0;
  let i = xml.indexOf('<');
  while (i !== -1) {
    const c = xml.charCodeAt(i + 1);
    if (c === 47 /* / */) depth--;
    else if (c !== 63 /* ? */ && c !== 33 /* ! */) {
      const end = xml.indexOf('>', i);
      if (end === -1) return false;
      if (xml.charCodeAt(end - 1) !== 47 && ++depth > P.MAX_XML_DEPTH) return true;
      i = xml.indexOf('<', end);
      continue;
    }
    i = xml.indexOf('<', i + 1);
  }
  return false;
}

/** jszip 3.x streams a part through JSZipObject#internalStream, which its typings leave out. */
type StreamableZipObject = JSZip.JSZipObject & {
  internalStream(type: 'uint8array'): JSZip.JSZipStreamHelper<Uint8Array>;
};

/**
 * Reads zip parts with hard caps on the bytes actually inflated (per part and in total).
 * JSZip/pako stream errors -> CORRUPT, caps -> TOO_LARGE.
 */
export function createPartReader(zip: JSZip, kind: OoxmlKind): PartReader {
  const { maxPartBytes, maxTotalBytes } = P.LIMITS[kind];
  const label = P.LABELS[kind];
  let total = 0;
  const textCache = new Map<string, Promise<string | null>>();
  const inflate = (name: string) =>
    new Promise<Uint8Array | null>((resolve, reject) => {
      const entry = zip.file(name) as StreamableZipObject | null;
      if (!entry) return resolve(null);
      const chunks: Uint8Array[] = [];
      let size = 0;
      let settled = false;
      const fail = (error: unknown) => {
        if (!settled) {
          settled = true;
          reject(error);
        }
      };
      let stream: JSZip.JSZipStreamHelper<Uint8Array>;
      try {
        stream = entry.internalStream('uint8array');
      } catch (error) {
        return fail(
          toConversionError(error, CODES.CORRUPT, `The ${label.noun} part ${name} is damaged`)
        );
      }
      stream.on('data', (chunk) => {
        if (settled) return;
        size += chunk.length;
        total += chunk.length;
        if (size > maxPartBytes || total > maxTotalBytes) {
          stream.pause();
          fail(
            new ConversionError(
              CODES.TOO_LARGE,
              `The ${label.noun} part ${name} is too large to convert.`
            )
          );
          return;
        }
        chunks.push(chunk);
      });
      stream.on('error', (error) =>
        fail(toConversionError(error, CODES.CORRUPT, `The ${label.noun} part ${name} is damaged`))
      );
      stream.on('end', () => {
        if (settled) return;
        settled = true;
        const out = new Uint8Array(size);
        let offset = 0;
        for (const c of chunks) {
          out.set(c, offset);
          offset += c.length;
        }
        resolve(out);
      });
      stream.resume();
      return undefined;
    });
  return {
    has: (name) => Boolean(name && zip.file(name)),
    text(name) {
      let text = textCache.get(name);
      if (!text) {
        text = inflate(name).then((b) => (b ? decodeXmlBytes(b) : null));
        textCache.set(name, text);
      }
      return text;
    },
  };
}

/** assertOoxmlPackage + JSZip.loadAsync + createPartReader. */
export async function openOoxmlPackage(
  bytes: Uint8Array,
  kind: OoxmlKind
): Promise<{ zip: JSZip; reader: PartReader }> {
  assertOoxmlPackage(bytes, kind);
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(bytes);
  } catch (error) {
    const detail = String((error as { message?: unknown } | null)?.message ?? error).slice(
      0,
      DETAIL_MAX_LENGTH
    );
    throw new ConversionError(
      CODES.CORRUPT,
      `The ${P.LABELS[kind].ext} could not be opened (${detail}).`,
      { cause: error }
    );
  }
  const reader = createPartReader(zip, kind);
  const contentTypes = await reader.text(P.CONTENT_TYPES_PART);
  if (!contentTypes || !P.MAIN_CONTENT_TYPE[kind].test(contentTypes)) {
    throw new ConversionError(
      CODES.WRONG_FORMAT,
      `This file is not a ${P.LABELS[kind].app} ${P.LABELS[kind].noun}.`
    );
  }
  return { zip, reader };
}

/** OPC helper shared by both converters: the relationships part of `partPath`. */
export function relsPathOf(partPath: string): string {
  const slash = partPath.lastIndexOf('/');
  return `${partPath.slice(0, slash + 1)}_rels/${partPath.slice(slash + 1)}.rels`;
}

export const XML_LITE = Object.freeze({
  /** namespace URI -> canonical prefix */
  NAMESPACES: Object.freeze<Record<string, string>>({
    'http://schemas.openxmlformats.org/presentationml/2006/main': 'p',
    'http://purl.oclc.org/ooxml/presentationml/main': 'p',
    'http://schemas.openxmlformats.org/drawingml/2006/main': 'a',
    'http://purl.oclc.org/ooxml/drawingml/main': 'a',
    'http://schemas.openxmlformats.org/officeDocument/2006/relationships': 'r',
    'http://purl.oclc.org/ooxml/officeDocument/relationships': 'r',
    'http://schemas.openxmlformats.org/package/2006/relationships': 'rel',
    'http://schemas.openxmlformats.org/drawingml/2006/chart': 'c',
    'http://purl.oclc.org/ooxml/drawingml/chart': 'c',
    'http://schemas.openxmlformats.org/drawingml/2006/diagram': 'dgm',
    'http://purl.oclc.org/ooxml/drawingml/diagram': 'dgm',
    'http://schemas.microsoft.com/office/drawing/2008/diagram': 'dsp',
    'http://schemas.openxmlformats.org/officeDocument/2006/math': 'm',
    'http://purl.oclc.org/ooxml/officeDocument/math': 'm',
    'http://schemas.openxmlformats.org/markup-compatibility/2006': 'mc',
    'http://schemas.microsoft.com/office/drawing/2010/main': 'a14',
    'http://schemas.microsoft.com/office/powerpoint/2010/main': 'p14',
    'http://www.w3.org/XML/1998/namespace': 'xml',
  }),
  PREDEFINED_ENTITIES: Object.freeze<Record<string, string>>({
    lt: '<',
    gt: '>',
    amp: '&',
    quot: '"',
    apos: "'",
  }),
  REPLACEMENT_CHAR: '�',
});

/** A parsed node: decoded text or an element. Whitespace-only text is kept. */
export type XmlNode = string | XmlElement;

/** Anything with children: an element, the document root, or a caller's `{ children: [] }` stand-in. */
export interface XmlParent {
  children: XmlNode[];
}

/** { name: 'a:t' (canonical prefix), attrs (canonical names), children }; `raw` = the name as written. */
export interface XmlElement extends XmlParent {
  name: string;
  attrs: Record<string, string>;
  raw?: string;
}

/** prefix ('' = default namespace) -> namespace URI; inherits the parent scope through its prototype */
type NamespaceScope = Record<string, string>;

const ENTITY_RE = /&(#[xX][0-9a-fA-F]+|#[0-9]+|lt|gt|amp|quot|apos);/g;

/** Decode predefined entities and numeric character references. Unknown entities are kept verbatim. */
export function decodeEntities(text: string): string {
  if (text.indexOf('&') === -1) return text;
  return text.replace(ENTITY_RE, (_match, body: string) => {
    if (body[0] !== '#') return XML_LITE.PREDEFINED_ENTITIES[body];
    const code =
      body[1] === 'x' || body[1] === 'X'
        ? parseInt(body.slice(2), 16)
        : parseInt(body.slice(1), 10);
    const valid = code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff);
    return valid ? String.fromCodePoint(code) : XML_LITE.REPLACEMENT_CHAR;
  });
}

/** Decode bytes to string honouring UTF-8/UTF-16 BOMs (OPC allows both encodings). */
export function decodeXmlBytes(bytes: Uint8Array): string {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  }
  return new TextDecoder('utf-8').decode(bytes); // strips a UTF-8 BOM by default
}

/**
 * Parse an XML string into a tree (root: { name: '#document', attrs: {}, children }).
 * Throws on unterminated constructs; tolerates mismatched close tags (pops to the matching open element).
 *
 * options.skip: Set of element names AS WRITTEN (e.g. 'a:custGeom') whose whole subtree is skipped
 * without building nodes - a pure speed/memory optimisation for content the caller never reads.
 */
export function parseXml(xml: string, options: { skip?: ReadonlySet<string> } = {}): XmlElement {
  const skip = options.skip;
  const root: XmlElement = { name: '#document', attrs: {}, children: [] };
  const stack: XmlElement[] = [root];
  const nsStack: NamespaceScope[] = [{ xml: 'http://www.w3.org/XML/1998/namespace' }];
  const len = xml.length;
  let i = xml.charCodeAt(0) === 0xfeff ? 1 : 0;

  while (i < len) {
    const lt = xml.indexOf('<', i);
    const textEnd = lt === -1 ? len : lt;
    if (textEnd > i) stack[stack.length - 1].children.push(decodeEntities(xml.slice(i, textEnd)));
    if (lt === -1) break;

    if (xml.startsWith('<!--', lt)) {
      i = indexAfter(xml, '-->', lt + 4);
    } else if (xml.startsWith('<![CDATA[', lt)) {
      const end = indexOrThrow(xml, ']]>', lt + 9);
      stack[stack.length - 1].children.push(xml.slice(lt + 9, end));
      i = end + 3;
    } else if (xml.startsWith('<?', lt)) {
      i = indexAfter(xml, '?>', lt + 2);
    } else if (xml.startsWith('<!', lt)) {
      i = skipDoctype(xml, lt);
    } else if (xml.charCodeAt(lt + 1) === 47 /* / */) {
      const end = indexOrThrow(xml, '>', lt + 2);
      const rawName = xml.slice(lt + 2, end).trim();
      closeElement(stack, nsStack, rawName);
      i = end + 1;
    } else {
      i = openElement(xml, lt, stack, nsStack);
      const opened = stack[stack.length - 1];
      if (skip && opened.raw !== undefined && skip.has(opened.raw) && stack.length > 1) {
        stack.pop();
        nsStack.pop();
        i = skipSubtree(xml, i, opened.raw);
      }
    }
  }
  return root;
}

/** Returns the index after the close tag matching an already-opened `rawName` (handles same-name nesting). */
function skipSubtree(xml: string, from: number, rawName: string): number {
  const open = `<${rawName}`;
  const close = `</${rawName}`;
  let depth = 1;
  let i = from;
  while (depth > 0) {
    const nextClose = indexOrThrow(xml, close, i);
    let nextOpen = xml.indexOf(open, i);
    while (nextOpen !== -1 && nextOpen < nextClose) {
      const after = xml.charCodeAt(nextOpen + open.length);
      const end = xml.indexOf('>', nextOpen);
      if (isNameEnd(after) && xml.charCodeAt(end - 1) !== 47 /* / */) depth++; // nested non-self-closing same name
      nextOpen = xml.indexOf(open, nextOpen + open.length);
    }
    depth--;
    i = indexOrThrow(xml, '>', nextClose) + 1;
  }
  return i;
}

function indexOrThrow(xml: string, token: string, from: number): number {
  const at = xml.indexOf(token, from);
  if (at === -1) throw new Error(`XML: unterminated construct, expected "${token}"`);
  return at;
}
const indexAfter = (xml: string, token: string, from: number) =>
  indexOrThrow(xml, token, from) + token.length;

function skipDoctype(xml: string, lt: number): number {
  // <!DOCTYPE name [ internal subset ]> -- skipped entirely, entities are never expanded
  let depth = 0;
  for (let j = lt + 2; j < xml.length; j++) {
    const ch = xml[j];
    if (ch === '[') depth++;
    else if (ch === ']') depth--;
    else if (ch === '>' && depth <= 0) return j + 1;
  }
  throw new Error('XML: unterminated DOCTYPE');
}

/** Parses `<name attr="v" ...>` starting at `lt`; returns the index after the tag. */
function openElement(
  xml: string,
  lt: number,
  stack: XmlElement[],
  nsStack: NamespaceScope[]
): number {
  let j = lt + 1;
  while (j < xml.length && !isNameEnd(xml.charCodeAt(j))) j++;
  const rawName = xml.slice(lt + 1, j);
  const rawAttrs: Record<string, string> = {};
  let selfClosing = false;

  for (;;) {
    while (j < xml.length && isSpace(xml.charCodeAt(j))) j++;
    if (j >= xml.length) throw new Error('XML: unterminated start tag');
    const ch = xml.charCodeAt(j);
    if (ch === 62 /* > */) {
      j++;
      break;
    }
    if (ch === 47 /* / */ && xml.charCodeAt(j + 1) === 62) {
      selfClosing = true;
      j += 2;
      break;
    }
    const nameStart = j;
    while (j < xml.length && !isNameEnd(xml.charCodeAt(j)) && xml.charCodeAt(j) !== 61 /* = */) j++;
    if (j === nameStart) {
      j++; // stray character (e.g. lone '/'): skip, never loop forever
      continue;
    }
    const attrName = xml.slice(nameStart, j);
    while (isSpace(xml.charCodeAt(j))) j++;
    if (xml.charCodeAt(j) !== 61) {
      rawAttrs[attrName] = ''; // tolerate valueless attribute
      continue;
    }
    j++;
    while (isSpace(xml.charCodeAt(j))) j++;
    const quote = xml[j];
    if (quote !== '"' && quote !== "'") throw new Error('XML: unquoted attribute value');
    const valueEnd = indexOrThrow(xml, quote, j + 1);
    rawAttrs[attrName] = decodeEntities(xml.slice(j + 1, valueEnd));
    j = valueEnd + 1;
  }

  const scope = pushNamespaceScope(nsStack, rawAttrs);
  const element: XmlElement = {
    name: resolveName(rawName, scope, true),
    attrs: resolveAttrs(rawAttrs, scope),
    children: [],
    raw: rawName,
  };
  stack[stack.length - 1].children.push(element);
  if (selfClosing) nsStack.pop();
  else stack.push(element);
  return j;
}

function closeElement(stack: XmlElement[], nsStack: NamespaceScope[], rawName: string): void {
  for (let k = stack.length - 1; k > 0; k--) {
    if (stack[k].raw === rawName) {
      while (stack.length > k) {
        stack.pop();
        nsStack.pop();
      }
      return;
    }
  }
}

function pushNamespaceScope(
  nsStack: NamespaceScope[],
  rawAttrs: Record<string, string>
): NamespaceScope {
  const parent = nsStack[nsStack.length - 1];
  let scope = parent;
  for (const key in rawAttrs) {
    if (key === 'xmlns' || key.startsWith('xmlns:')) {
      if (scope === parent) scope = Object.create(parent);
      scope[key === 'xmlns' ? '' : key.slice(6)] = rawAttrs[key];
    }
  }
  nsStack.push(scope);
  return scope;
}

function resolveName(rawName: string, scope: NamespaceScope, useDefaultNs: boolean): string {
  const colon = rawName.indexOf(':');
  const prefix = colon === -1 ? '' : rawName.slice(0, colon);
  if (!prefix && !useDefaultNs) return rawName; // unprefixed attributes have no namespace
  const uri = scope[prefix];
  const canonical = uri === undefined ? undefined : XML_LITE.NAMESPACES[uri];
  if (canonical === undefined) return rawName;
  const local = colon === -1 ? rawName : rawName.slice(colon + 1);
  return `${canonical}:${local}`;
}

function resolveAttrs(
  rawAttrs: Record<string, string>,
  scope: NamespaceScope
): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const key in rawAttrs) {
    if (key === 'xmlns' || key.startsWith('xmlns:')) continue;
    attrs[resolveName(key, scope, false)] = rawAttrs[key];
  }
  return attrs;
}

const isSpace = (c: number) => c === 32 || c === 9 || c === 10 || c === 13;
const isNameEnd = (c: number) => isSpace(c) || c === 62 /* > */ || c === 47; /* / */

export function childElements(el: XmlParent, name?: string): XmlElement[] {
  const out: XmlElement[] = [];
  for (const c of el.children) if (typeof c !== 'string' && (!name || c.name === name)) out.push(c);
  return out;
}

export function child(el: XmlParent | null | undefined, name: string): XmlElement | null {
  if (!el) return null;
  for (const c of el.children) if (typeof c !== 'string' && c.name === name) return c;
  return null;
}

export function path(el: XmlElement | null | undefined, ...names: string[]): XmlElement | null {
  let cur = el;
  for (const n of names) {
    cur = child(cur, n);
    if (!cur) return null;
  }
  return cur ?? null;
}

/** Does not descend into matches: a match nested inside another match is not returned. */
export function findAll(el: XmlParent, name: string, out: XmlElement[] = []): XmlElement[] {
  for (const c of el.children) {
    if (typeof c === 'string') continue;
    if (c.name === name) out.push(c);
    else findAll(c, name, out);
  }
  return out;
}

export function textContent(el: XmlParent): string {
  let s = '';
  for (const c of el.children) s += typeof c === 'string' ? c : textContent(c);
  return s;
}
