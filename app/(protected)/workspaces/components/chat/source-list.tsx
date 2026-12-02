/**
 * Displays a collapsible Sources list with one citation per document, combining its page/slide ranges
 * or sections (e.g., Biology.pdf — Pages 2–3, 9). Each label stays on one line and is shortened to fit; hover shows the full citation,
 * while click/tap or Enter expands it in place. Only one citation expands at a time.
 *
 * Example: Biology.pdf references pages 2, 3, and 9; Lecture.pptx references slides 6–8.
 * → Sources (2)
 *   Biology.pdf — Pages 2–3, 9
 *   Lecture.pptx — Slides 6–8
 *
 * Shows nothing without sources. Citation buttons reveal text; they do not open documents.
 */

'use client';

import { useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { buildSourceChips } from '@/app/(protected)/workspaces/chat/lib/format-sources';
import { cn } from '@/lib/utils';
import type { SourceRef } from '@/app/(protected)/workspaces/types';

export function SourceList({ sources }: { sources: SourceRef[] | null }) {
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const chips = buildSourceChips(sources);
  if (chips.length === 0) return null;

  return (
    <Collapsible className="mt-1 px-3 text-xs">
      <CollapsibleTrigger className="group text-muted-foreground hover:text-foreground flex items-center gap-1 transition-colors">
        <ChevronRight className="size-3 transition-transform group-data-panel-open:rotate-90" />
        Sources ({chips.length})
      </CollapsibleTrigger>
      <CollapsibleContent className="text-muted-foreground mt-1 flex min-w-0 flex-col items-start gap-0.5 pl-4">
        {chips.map((chip) => {
          const expanded = expandedKey === chip.key;
          return (
            <Tooltip key={chip.key}>
              <TooltipTrigger
                type="button"
                aria-expanded={expanded}
                aria-label={chip.title}
                onClick={() => setExpandedKey(expanded ? null : chip.key)}
                className={cn(
                  'hover:text-foreground max-w-full min-w-0 cursor-default text-left transition-colors',
                  expanded ? 'wrap-break-word whitespace-normal' : 'truncate'
                )}
              >
                {expanded ? chip.title : chip.label}
              </TooltipTrigger>
              {!expanded && (
                <TooltipContent side="top" align="start" className="max-w-sm wrap-break-word">
                  {chip.title}
                </TooltipContent>
              )}
            </Tooltip>
          );
        })}
      </CollapsibleContent>
    </Collapsible>
  );
}
