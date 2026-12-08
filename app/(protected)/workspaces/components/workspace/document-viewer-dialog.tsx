'use client';

import { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  loadDocument,
  peekDocument,
} from '@/app/(protected)/workspaces/lib/file-viewer/document-content';
import { MarkdownDocumentView } from '@/app/(protected)/workspaces/components/workspace/markdown-document-view';
import { formatBytes } from '@/app/(protected)/workspaces/lib/helpers';
import { DEFAULT_ERR_MESSAGE } from '@/lib/constants';
import type { LoadedWorkspaceDocument } from '@/app/(protected)/workspaces/constants';
import type { Tables } from '@/database.types';

type ViewerState =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | LoadedWorkspaceDocument;

function ViewerBody({
  doc,
  initialPage,
}: {
  doc: Tables<'documents'>;
  initialPage: number | null;
}) {
  // Cached documents render immediately; only the first open shows the spinner.
  const [state, setState] = useState<ViewerState>(() => peekDocument(doc) ?? { kind: 'loading' });

  useEffect(() => {
    let cancelled = false;

    loadDocument(doc).then(
      (loaded) => {
        if (!cancelled) setState(loaded);
      },
      (err) => {
        if (!cancelled) {
          setState({
            kind: 'error',
            message: err instanceof Error ? err.message : DEFAULT_ERR_MESSAGE,
          });
        }
      }
    );

    // No abort on close: the download keeps going so the next open is instant.
    return () => {
      cancelled = true;
    };
  }, [doc]);

  switch (state.kind) {
    case 'loading':
      return (
        <div className="text-muted-foreground flex h-full items-center justify-center gap-2 text-sm">
          <Loader2 className="size-4 animate-spin" />
          Loading document…
        </div>
      );

    case 'error':
      return (
        <div className="flex h-full items-center justify-center p-6">
          <p className="text-destructive text-sm">{state.message}</p>
        </div>
      );

    case 'markdown':
      return (
        <MarkdownDocumentView
          markdown={state.markdown}
          fileType={state.fileType}
          initialPage={initialPage}
        />
      );
  }
}

export function DocumentViewerDialog({
  doc,
  initialPage = null,
  onClose,
}: {
  doc: Tables<'documents'> | null;
  /** Page/slide to open at (a citation); null opens at the top. */
  initialPage?: number | null;
  onClose: () => void;
}) {
  return (
    <Dialog open={!!doc} onOpenChange={(open) => !open && onClose()}>
      {doc && (
        <DialogContent className="flex h-[90vh] w-[95vw] max-w-none flex-col gap-0 p-0 sm:max-w-5xl">
          <DialogHeader className="min-w-0 border-b px-4 py-3">
            <DialogTitle className="truncate pr-8" title={doc.file_name}>
              {doc.file_name}
            </DialogTitle>
            <DialogDescription>
              {doc.file_type.toUpperCase()} · {formatBytes(doc.file_size)}
            </DialogDescription>
          </DialogHeader>
          <div className="min-h-0 flex-1">
            <ViewerBody key={doc.id} doc={doc} initialPage={initialPage} />
          </div>
        </DialogContent>
      )}
    </Dialog>
  );
}
