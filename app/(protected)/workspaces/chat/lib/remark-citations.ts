import type { Parent, RootContent } from 'mdast';

// '(Source: a.pdf, Page 1)', including parentheses in file names ('notes (1).pdf') and in quoted sections ("a) Intro")
const CITATION = /(\(Sources?: (?:"[^"]*"|\([^()]*\)|[^()"])*\))/;

/**
 * Makes the citations in an AI reply smaller and dimmer than the text around them.
 * Input: 'Yoga improves balance (Source: a.pdf, Page 1).'
 * Output: the same text, with '(Source: a.pdf, Page 1)' inside a styled <span>.
 */
export function remarkCitations() {
  return function styleCitations(parent: Parent) {
    parent.children = parent.children.flatMap((child): RootContent[] => {
      if ('children' in child) styleCitations(child);
      if (child.type !== 'text') return [child];

      /**
       * split() keeps the captured citations, always at the odd positions
       *
       * CITATION has one capturing group, so split() keeps each citation between two text strings.
       * "(Source: a.pdf)(Source: b.pdf)" → ["", "(Source: a.pdf)", "", "(Source: b.pdf)", ""]
       * "Osmosis moves water (Source: Biology.pdf, Page 3)." → ["Osmosis moves water ", "(Source: Biology.pdf, Page 3)", "."]
       * "Osmosis moves water." → ["Osmosis moves water."]
       * Even when the text is empty, citations land at odd indexes (1, 3, …).
       */

      return child.value.split(CITATION).map((value, i) => {
        if (i % 2 === 0) return { type: 'text', value };
        return {
          type: 'emphasis',
          data: { hName: 'span', hProperties: { className: ['text-foreground/60', 'text-xs'] } },
          children: [{ type: 'text', value }],
        };
      });
    });
  };
}
