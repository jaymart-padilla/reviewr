/**
 * Displays a collapsible Sources list with one citation per document, combining its page/slide ranges
 * or sections (e.g., Biology.pdf — Pages 2–3, 9). Each label stays on one line and is shortened to fit.
 * Click/tap opens the document in the viewer at its first cited page/slide (sections open at the top);
 * a citation of a deleted document is plain text.
 *
 * Example: Biology.pdf references pages 2, 3, and 9; Lecture.pptx references slides 6–8.
 * → Sources (2)
 *   Biology.pdf — Pages 2–3, 9   (opens at page 2)
 *   Lecture.pptx — Slides 6–8    (opens at slide 6)
 *
 * Shows nothing without sources.
 */

'use client';

import { useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { buildSourceChips } from '@/app/(protected)/workspaces/chat/lib/format-sources';
import { DocumentViewerDialog } from '@/app/(protected)/workspaces/components/workspace/document-viewer-dialog';
import { useWorkspaceDocuments } from '@/lib/context/WorkspaceDocumentsProvider';
import type { SourceRef } from '@/app/(protected)/workspaces/types';
import type { Tables } from '@/database.types';

export function SourceList({ sources }: { sources: SourceRef[] | null }) {
  const documents = useWorkspaceDocuments();
  const [viewing, setViewing] = useState<{
    doc: Tables<'documents'>;
    page: number | null;
  } | null>(null);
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
          const doc = documents.find((d) => d.id === chip.key);
          if (!doc) {
            return (
              <span key={chip.key} className="max-w-full min-w-0 truncate">
                {chip.label}
              </span>
            );
          }
          return (
            <button
              key={chip.key}
              type="button"
              aria-label={`Open ${chip.title}`}
              onClick={() => setViewing({ doc, page: chip.page })}
              className="hover:text-foreground max-w-full min-w-0 truncate text-left transition-colors"
            >
              {chip.label}
            </button>
          );
        })}
      </CollapsibleContent>
      <DocumentViewerDialog
        doc={viewing?.doc ?? null}
        initialPage={viewing?.page ?? null}
        onClose={() => setViewing(null)}
      />
    </Collapsible>
  );
}
