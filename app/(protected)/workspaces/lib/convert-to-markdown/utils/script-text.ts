/** Keeps superscripts and subscripts in the stored text (10²³, not 1023), shared by the DOCX, PPTX and PDF converters. */

export type ScriptKind = 'sup' | 'sub';

const SCRIPT_CHARS: Readonly<Record<ScriptKind, Readonly<Record<string, string>>>> = Object.freeze({
  sup: Object.freeze({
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
  sub: Object.freeze({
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
});
const SCRIPT_PREFIX: Readonly<Record<ScriptKind, string>> = Object.freeze({ sup: '^', sub: '_' });

/**
 * Raised or lowered text as Unicode characters, or with a ^ / _ prefix when a character has no such form.
 * Input: ('23', 'sup') | ('max', 'sub') | ('−x/2', 'sup')
 * Output: '²³' | '_max' | '^(−x/2)'
 */
export function scriptText(text: string, kind: ScriptKind): string {
  const t = text.trim();
  if (!t) return '';

  const map = SCRIPT_CHARS[kind];
  const chars = [...t];
  if (chars.every((ch) => map[ch])) return chars.map((ch) => map[ch]).join('');

  const prefix = SCRIPT_PREFIX[kind];
  return /^(?:[\p{L}\p{N}]+|[-+\u2212]?\d+)$/u.test(t) ? `${prefix}${t}` : `${prefix}(${t})`;
}

/**
 * scriptText for the converters that write Markdown directly (PPTX, PDF): 1st stays plain, and * and _ are
 * escaped where they would turn the text into italics.
 * Input: ('st', 'sup', '1') | ('*', 'sup', 'σ') | ('P', 'sub', '(∂H/∂T)')
 * Output: 'st' | '^(\*)' | '\_P'
 */
export function scriptMarkdown(text: string, kind: ScriptKind, textBefore: string): string {
  if (kind === 'sup' && /^(?:st|nd|rd|th)$/.test(text.trim()) && /\d$/.test(textBefore)) {
    return text.trim();
  }
  const script = scriptText(text, kind).replace(/\*/g, '\\*');
  // after a letter or digit, "_" can't start italics
  return script.startsWith('_') && !/[\p{L}\p{N}]$/u.test(textBefore) ? `\\${script}` : script;
}
