'use client';

import { type ComponentType, useEffect, useRef, useState, useTransition } from 'react';
import {
  CheckCircle2,
  CirclePause,
  FileText,
  FileType2,
  Loader2,
  Presentation,
  XCircle,
  XIcon,
} from 'lucide-react';
import { toast } from 'sonner';
import {
  Attachment,
  AttachmentAction,
  AttachmentActions,
  AttachmentContent,
  AttachmentDescription,
  AttachmentMedia,
  AttachmentTitle,
} from '@/components/ui/attachment';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { DocumentViewerDialog } from '@/app/(protected)/workspaces/components/workspace/document-viewer-dialog';
import {
  deleteWorkspaceDocumentAction,
  resumeDocumentProcessing,
} from '@/app/(protected)/workspaces/actions/workspace-documents';
import { useWorkspaceDocuments } from '@/lib/context/WorkspaceDocumentsProvider';
import { DEFAULT_ERR_MESSAGE } from '@/lib/constants';
import { INDEXING_LEASE_SECONDS } from '@/app/(protected)/workspaces/ai/model-limits';
import { formatBytes } from '@/app/(protected)/workspaces/lib/helpers';
import type { Tables } from '@/database.types';
import { evictDocument } from '@/app/(protected)/workspaces/lib/file-viewer/document-content';

const TYPE_ICON: Record<Tables<'documents'>['file_type'], ComponentType<{ className?: string }>> = {
  pdf: FileText,
  docx: FileText,
  pptx: Presentation,
  txt: FileType2,
};

const INDEXING_STATUS = Object.freeze({
  /** Check every 30 seconds whether paused or interrupted documents can resume. */
  CHECK_INTERVAL_MS: 30_000,
  /** A 'processing' row older than the indexing lease belongs to a run that was killed (timeout, crash) | after this long without an update, treat a processing run as potentially interrupted and attempt to resume it */
  LEASE_MS: INDEXING_LEASE_SECONDS * 1_000,
  RESUME_TIME_FORMAT: {
    weekday: 'short',
    hour: 'numeric',
    minute: '2-digit',
  } satisfies Intl.DateTimeFormatOptions,
});

type WorkspaceDocument = Tables<'documents'>;

/**
 * Returns the document list's status label and icon; does not start or resume indexing.
 * 'uploaded' means queued or paused until resume_after; 'processing' means indexing, or potentially
 * interrupted if its last update is older than the lease. Ready and failed rows show their final status.
 *
 * `now` is null until mounting so the server render and initial browser render do not depend on the clock.
 */
function indexingStatus(
  d: WorkspaceDocument,
  now: number | null
): { label: string; icon: 'ready' | 'failed' | 'paused' | 'busy' } {
  if (d.status === 'ready') return { label: 'Ready', icon: 'ready' };
  if (d.status === 'failed') {
    return { label: d.error_message ? `Failed: ${d.error_message}` : 'Failed', icon: 'failed' };
  }
  if (d.status === 'processing') {
    return isInterrupted(d, now)
      ? { label: 'Indexing was interrupted, resuming…', icon: 'busy' }
      : { label: 'Indexing…', icon: 'busy' };
  }
  if (d.resume_after !== null && (now === null || Date.parse(d.resume_after) > now)) {
    const resumesAt =
      now === null
        ? 'later'
        : new Date(d.resume_after).toLocaleString(undefined, INDEXING_STATUS.RESUME_TIME_FORMAT);
    return { label: `Paused: AI usage limit reached, resumes ${resumesAt}`, icon: 'paused' };
  }
  return d.index_runs === 0
    ? { label: 'Queued for indexing', icon: 'busy' }
    : { label: 'Indexing… resumes automatically', icon: 'busy' };
}

/** Returns whether the last update exceeds the processing lease; callers apply this to processing documents. */
function isInterrupted(d: WorkspaceDocument, now: number | null): boolean {
  return now !== null && now - Date.parse(d.updated_at) > INDEXING_STATUS.LEASE_MS;
}

/** A document whose indexing should start again: paused with nothing to wait for, or interrupted. */
function needsResume(d: WorkspaceDocument, now: number): boolean {
  if (d.status === 'uploaded') {
    return d.resume_after === null || Date.parse(d.resume_after) <= now;
  }
  return d.status === 'processing' && isInterrupted(d, now);
}

function StatusIndicator({ icon }: { icon: ReturnType<typeof indexingStatus>['icon'] }) {
  if (icon === 'ready') {
    return <CheckCircle2 className="text-primary size-3.5 shrink-0" />;
  }
  if (icon === 'failed') {
    return <XCircle className="text-destructive size-3.5 shrink-0" />;
  }
  if (icon === 'paused') {
    return <CirclePause className="text-muted-foreground size-3.5 shrink-0" />;
  }
  return <Loader2 className="text-muted-foreground size-3.5 shrink-0 animate-spin" />;
}

export function DocumentList() {
  const documents = useWorkspaceDocuments();
  const [error, setError] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();
  const [docToDelete, setDocToDelete] = useState<Tables<'documents'> | null>(null);
  const [docToView, setDocToView] = useState<Tables<'documents'> | null>(null);
  const [now, setNow] = useState<number | null>(null);
  // the resume already requested per document, keyed by attemptKey: one request per state, so a run that pauses
  // again, or a document still queued behind another run, is asked again (claim_document_indexing decides)
  const resumeAttempts = useRef(new Map<string, string>());

  useEffect(() => {
    const tick = () => setNow(Date.now());
    tick();
    const interval = setInterval(tick, INDEXING_STATUS.CHECK_INTERVAL_MS);
    return () => clearInterval(interval);
  }, []);

  // Kept on purpose, although the indexing cron (app/api/indexing/route.ts) also resumes these documents: the cron
  // can't reach a local dev server, so without this, documents queued behind another run would never start locally.
  // While the page is open it also resumes sooner than the next cron minute; claim_document_indexing prevents double runs.
  useEffect(() => {
    if (now === null) return;
    let latestUpdate = '';
    for (const d of documents) {
      if (d.updated_at > latestUpdate) latestUpdate = d.updated_at;
    }
    for (const d of documents) {
      if (!needsResume(d, now)) continue;
      // only one run indexes at a time project-wide, so a queued document is asked again when its own row or any
      // other document of the workspace changes, and once per lease for runs of other workspaces
      const attemptKey = `${d.updated_at}|${latestUpdate}|${Math.floor(now / INDEXING_STATUS.LEASE_MS)}`;
      if (resumeAttempts.current.get(d.id) === attemptKey) continue;
      resumeAttempts.current.set(d.id, attemptKey);
      // best effort: a failed call leaves the document as it is, the next attempt key tries again
      resumeDocumentProcessing(d.id).catch(() => {});
    }
  }, [documents, now]);

  const handleDelete = (workspaceDocumentId: string) => {
    startTransition(async () => {
      const result = await deleteWorkspaceDocumentAction([workspaceDocumentId], {
        success: false,
      });

      if (result.success) {
        evictDocument(workspaceDocumentId); // free cache
        toast.success('Workspace document deleted');
        setDocToDelete(null);
      } else {
        setError(result.error ?? DEFAULT_ERR_MESSAGE);
      }
    });
  };

  return (
    <div className="flex-1 space-y-2 overflow-y-auto px-2 pb-2 group-data-[collapsible=icon]:hidden">
      {documents.map((d) => {
        const Icon = TYPE_ICON[d.file_type];
        const status = indexingStatus(d, now);

        return (
          <Attachment
            key={d.id}
            role="button"
            tabIndex={0}
            aria-label={`View ${d.file_name}`}
            onClick={() => setDocToView(d)}
            onKeyDown={(e) => {
              if (e.target !== e.currentTarget) return;
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                setDocToView(d);
              }
            }}
            className="hover:bg-accent w-full min-w-0 cursor-pointer border-none bg-transparent"
          >
            <AttachmentMedia className="bg-transparent">
              <Icon className="text-primary" />
            </AttachmentMedia>
            <AttachmentContent className="min-w-0">
              <AttachmentTitle>{d.file_name}</AttachmentTitle>
              <AttachmentDescription className="flex items-center gap-1 text-xs">
                <StatusIndicator icon={status.icon} />
                <span className="truncate" title={status.label}>
                  {status.label}
                </span>
                <span aria-hidden>·</span>
                <span className="shrink-0">{formatBytes(d.file_size)}</span>
                {d.page_count && (
                  <>
                    <span aria-hidden>·</span>
                    <span className="shrink-0">{d.page_count}p</span>
                  </>
                )}
              </AttachmentDescription>
            </AttachmentContent>
            <AttachmentActions>
              <AttachmentAction
                onClick={(e) => {
                  e.stopPropagation();
                  setError(null);
                  setDocToDelete(d);
                }}
                aria-label={`Remove ${d.file_name}`}
              >
                <XIcon />
              </AttachmentAction>
            </AttachmentActions>
          </Attachment>
        );
      })}

      <DocumentViewerDialog doc={docToView} onClose={() => setDocToView(null)} />

      <Dialog open={!!docToDelete} onOpenChange={(o) => !o && setDocToDelete(null)}>
        {docToDelete && (
          <DialogContent className="sm:max-w-sm">
            <DialogHeader className="min-w-0">
              <DialogTitle>Delete workspace document</DialogTitle>
              <DialogDescription>
                This action cannot be undone. Your workspace document will be permanently deleted.
                <br />
                File to be deleted:{' '}
                <code
                  title={docToDelete.file_name}
                  className="bg-muted text-destructive inline-block w-full truncate rounded-md px-1 py-0.5 text-xs"
                >
                  {docToDelete.file_name}
                </code>
              </DialogDescription>
            </DialogHeader>
            {error && <p className="text-destructive mb-2 text-xs">{error}</p>}
            <DialogFooter>
              <DialogClose
                render={
                  <Button variant="outline" type="button">
                    Cancel
                  </Button>
                }
              />
              <Button
                variant="destructive"
                type="button"
                onClick={() => handleDelete(docToDelete.id)}
                disabled={isPending}
              >
                {isPending ? (
                  <>
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                    Deleting…
                  </>
                ) : (
                  'Delete'
                )}
              </Button>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
    </div>
  );
}
