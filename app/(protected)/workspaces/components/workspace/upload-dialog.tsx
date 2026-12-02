'use client';

import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import {
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Progress } from '@/components/ui/progress';
import { Input } from '@/components/ui/input';
import {
  Attachment,
  AttachmentAction,
  AttachmentActions,
  AttachmentContent,
  AttachmentDescription,
  AttachmentMedia,
  AttachmentTitle,
} from '@/components/ui/attachment';
import { UploadCloud, AlertCircle, CheckCircle2, FileTextIcon, XIcon } from 'lucide-react';
import { saveWorkspaceDocumentAction } from '@/app/(protected)/workspaces/actions/workspace-documents';
import { ACCEPTED_DOCUMENT_TYPES } from '@/app/(protected)/workspaces/constants';
import {
  ACTIVE_CHUNK_CONFIG,
  ACTIVE_INGEST_BUDGET,
  uploadBudgetFor,
  type UploadBudget,
  type WorkspaceIngestUsage,
} from '@/app/(protected)/workspaces/ai/model-limits';
import { convertInWorker } from '@/app/(protected)/workspaces/lib/convert-to-markdown/convert-in-worker';
import {
  CONVERSION_ERROR_CODES,
  CONVERSION_MESSAGES,
  CONVERSION_PHASES,
  ConversionError,
  assertSourceSize,
  maxSourceBytes,
  type ConversionPhase,
  type WorkerProgress,
} from '@/app/(protected)/workspaces/lib/convert-to-markdown/contract';
import type { UploadFileType } from '@/app/(protected)/workspaces/lib/markdown/validate-markdown.mjs';
import {
  BudgetMeter,
  formatCount,
} from '@/app/(protected)/workspaces/components/sidebar/storage-used';
import { formatBytes } from '@/app/(protected)/workspaces/lib/helpers';
import { cn } from '@/lib/utils';
import type { Tables } from '@/database.types';

const ACCEPT_ATTR = ACCEPTED_DOCUMENT_TYPES.flatMap((t) => t.extensions).join(',');

/** The budget when the workspace's usage could not be read: the server re-checks the real one. */
const UNKNOWN_USAGE: WorkspaceIngestUsage = Object.freeze({ usedTokens: 0, usedChunks: 0 });

const UPLOAD_MESSAGES = Object.freeze({
  UNSUPPORTED_TYPE: `Unsupported file type. Upload ${ACCEPTED_DOCUMENT_TYPES.map((t) => t.label).join(', ')} files.`,
  UPLOADER_UNAVAILABLE: 'The uploader could not be loaded. Reload the page and try again.',
  NOT_SENT:
    'The upload did not reach the server. Check your connection, or reload the page and try again.',
  CONVERSION_FAILED: 'The file could not be converted.',
});

/** What the user can do about a failure, by code (the message itself says what went wrong). */
const FAILURE_HINTS: Partial<Record<string, string>> = {
  [CONVERSION_ERROR_CODES.OVER_BUDGET]:
    'Delete documents you no longer need to free up budget, or upload to another workspace.',
  [CONVERSION_ERROR_CODES.CONVERSION_FAILED]:
    'This is likely a problem in the converter. If it keeps happening, please report it with the file type and size.',
};

const PHASE_LABELS: Record<ConversionPhase, string> = {
  [CONVERSION_PHASES.LOADING]: 'Loading the converter…',
  [CONVERSION_PHASES.READING]: 'Reading',
  [CONVERSION_PHASES.LAYOUT]: 'Arranging the text…',
  [CONVERSION_PHASES.NORMALIZING]: 'Cleaning up the text',
  [CONVERSION_PHASES.VALIDATING]: 'Checking the result…',
};

type ItemStatus =
  /** not uploadable (unsupported type, too large): never sent */
  'invalid' | 'staged' | 'converting' | 'uploading' | 'done' | 'failed';

interface UploadFailureView {
  message: string;
  hint?: string;
  reload?: boolean;
}

interface UploadItem {
  key: string;
  file: File;
  fileType: UploadFileType | null;
  status: ItemStatus;
  progress: WorkerProgress | null;
  failure: UploadFailureView | null;
}

type UploadGuards = typeof import('@/app/(protected)/workspaces/lib/markdown/upload-guards');

interface UploadDialogProps {
  workspace: Tables<'workspaces'>;
  /** null: the workspace_ingest_usage lookup failed */
  usage: WorkspaceIngestUsage | null;
  onSuccess?: () => void;
}

const fileKey = (file: File) => `${file.name}-${file.size}-${file.lastModified}`;

function fileTypeOf(fileName: string): UploadFileType | null {
  const name = fileName.toLowerCase();
  return (
    ACCEPTED_DOCUMENT_TYPES.find(({ extensions }) => extensions.some((ext) => name.endsWith(ext)))
      ?.type ?? null
  );
}

/** A staged file, rejected right away when its type or size can never be uploaded. */
function toUploadItem(file: File): UploadItem {
  const fileType = fileTypeOf(file.name);
  const item: UploadItem = {
    key: fileKey(file),
    file,
    fileType,
    status: 'staged',
    progress: null,
    failure: null,
  };
  if (!fileType) {
    return { ...item, status: 'invalid', failure: { message: UPLOAD_MESSAGES.UNSUPPORTED_TYPE } };
  }
  try {
    assertSourceSize(file.size, fileType);
  } catch (error) {
    if (!(error instanceof ConversionError)) throw error;
    return { ...item, status: 'invalid', failure: { message: error.message } };
  }
  return item;
}

function conversionFailure(error: unknown, budget: UploadBudget): UploadFailureView {
  if (!(error instanceof ConversionError)) {
    return {
      message: UPLOAD_MESSAGES.CONVERSION_FAILED,
      hint: FAILURE_HINTS[CONVERSION_ERROR_CODES.CONVERSION_FAILED],
    };
  }
  return {
    message: error.message,
    hint: failureHint(error.code, budget),
    // WORKER_UNAVAILABLE also covers an unsupported browser, which a reload cannot fix
    reload:
      error.code === CONVERSION_ERROR_CODES.WORKER_UNAVAILABLE &&
      error.message !== CONVERSION_MESSAGES.UNSUPPORTED_BROWSER,
  };
}

function failureHint(code: string, budget: UploadBudget): string | undefined {
  if (code === CONVERSION_ERROR_CODES.OVER_BUDGET) {
    return `${formatCount(budget.tokenBudget)} tokens and ${formatCount(budget.chunkBudget)} sections are left in this workspace. ${FAILURE_HINTS[code]}`;
  }
  return FAILURE_HINTS[code];
}

function progressText(item: UploadItem): string {
  if (item.status === 'uploading') return 'Uploading…';
  if (!item.progress) return 'Starting…';
  const { phase, done, total } = item.progress;
  const label = PHASE_LABELS[phase];
  if (done === null || total === null) {
    return phase === CONVERSION_PHASES.READING || phase === CONVERSION_PHASES.NORMALIZING
      ? `${label}…`
      : label;
  }
  if (phase === CONVERSION_PHASES.READING) {
    return `${label} ${item.fileType === 'pptx' ? 'slide' : 'page'} ${done} of ${total}`;
  }
  return `${label} (${done} of ${total})`;
}

export function UploadDialog({ workspace, usage, onSuccess }: UploadDialogProps) {
  const [items, setItems] = useState<UploadItem[]>([]);
  const [isDragging, setIsDragging] = useState(false);
  const [isRunning, setIsRunning] = useState(false);
  const [batchFailure, setBatchFailure] = useState<UploadFailureView | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  // closing the dialog stops the conversion in progress (an upload already sent still completes)
  useEffect(() => () => abortRef.current?.abort(), []);

  const runnable = items.filter((item) => item.status === 'staged' || item.status === 'failed');
  const needsReload = batchFailure?.reload || items.some((item) => item.failure?.reload);

  function updateItem(key: string, patch: Partial<UploadItem>) {
    setItems((prev) => prev.map((item) => (item.key === key ? { ...item, ...patch } : item)));
  }

  function addFiles(incoming: FileList | File[]) {
    const incomingFiles = Array.from(incoming);

    setItems((prev) => {
      // deduped any possible duplicate incoming files
      const existingKeys = new Set(prev.map((item) => item.key));
      const deduped = incomingFiles.filter((f) => !existingKeys.has(fileKey(f)));

      return [...prev, ...deduped.map(toUploadItem)];
    });
  }

  function removeFile(key: string) {
    setItems((prev) => prev.filter((item) => item.key !== key));
  }

  /** Converts and uploads one file; resolves to the usage it adds, or null when it failed or was stopped. */
  async function uploadItem(
    item: UploadItem & { fileType: UploadFileType },
    currentUsage: WorkspaceIngestUsage,
    guards: UploadGuards,
    signal: AbortSignal
  ): Promise<WorkspaceIngestUsage | null> {
    // 1. Prepare failure handling and validate the filename.
    const fail = (failure: UploadFailureView) => {
      updateItem(item.key, { status: 'failed', progress: null, failure });
      return null;
    };
    const name = guards.checkUploadFileName(item.file.name, item.fileType);
    if (!name.ok) return fail({ message: name.message });

    // 2. Calculate remaining budget and convert the file to validated Markdown in a Worker.
    updateItem(item.key, { status: 'converting', progress: null, failure: null });
    const budget = uploadBudgetFor(currentUsage, ACTIVE_INGEST_BUDGET);
    let converted;
    try {
      converted = await convertInWorker(item.file, {
        fileType: item.fileType,
        signal,
        onProgress: (progress) => updateItem(item.key, { progress }),
        ...budget,
        chunkConfig: ACTIVE_CHUNK_CONFIG,
      });
    } catch (error) {
      if (signal.aborted) {
        updateItem(item.key, { status: 'staged', progress: null });
        return null;
      }
      return fail(conversionFailure(error, budget));
    }

    // 3. Package the converted Markdown with its filename, type, and available page count.
    updateItem(item.key, { status: 'uploading', progress: null });
    const fields = guards.UPLOAD_GUARDS.FORM_FIELDS;
    const formData = new FormData();
    formData.append(fields.markdown, guards.markdownBlob(converted.markdown));
    formData.append(fields.fileName, name.fileName);
    formData.append(fields.fileType, item.fileType);
    if (converted.pageCount !== null) {
      formData.append(fields.pageCount, String(converted.pageCount));
    }

    // 4. Send the document to the server for independent checks, storage, and indexing scheduling.
    let result;
    try {
      result = await saveWorkspaceDocumentAction(workspace.id, formData);
    } catch {
      return fail({ message: UPLOAD_MESSAGES.NOT_SENT, reload: true });
    }
    if (!result.success) {
      return fail({
        message: result.error ?? UPLOAD_MESSAGES.NOT_SENT,
        // the server's message already states the real remaining budget; the dialog's number may be stale
        hint: result.code ? FAILURE_HINTS[result.code] : undefined,
        reload: result.reload,
      });
    }

    // 5. Mark the upload complete and display any conversion warnings.
    updateItem(item.key, { status: 'done' });
    if (converted.warnings.length > 0) {
      toast.warning(item.file.name, { description: converted.warnings.join(' ') });
    }

    // 6. Return updated usage so the next file uses the reduced remaining budget.
    return {
      usedTokens: currentUsage.usedTokens + (result.tokenEstimate ?? converted.tokenEstimate),
      usedChunks: currentUsage.usedChunks + (result.chunkEstimate ?? converted.chunkEstimate ?? 0),
    };
  }

  // ONE file at a time: each conversion Worker holds a whole file in memory
  async function uploadAll() {
    // 1. Collect staged or failed files with supported types; stop if none are available.
    const queue = runnable.filter(
      (item): item is UploadItem & { fileType: UploadFileType } => item.fileType !== null
    );
    if (queue.length === 0) return;
    // 2. Prepare cancellation, mark the batch as running, and clear the previous batch error.
    const controller = new AbortController();
    abortRef.current = controller;
    setIsRunning(true);
    setBatchFailure(null);

    // 3. Load upload helpers on demand
    let guards: UploadGuards;
    try {
      // loaded on demand: keeps validate-markdown / micromark out of the page chunk
      guards = await import('@/app/(protected)/workspaces/lib/markdown/upload-guards');
    } catch {
      setBatchFailure({ message: UPLOAD_MESSAGES.UPLOADER_UNAVAILABLE, reload: true });
      setIsRunning(false);
      return;
    }

    // 4. Start with known usage, or a provisional zero fallback that the server independently rechecks | the dialog's usage prop is refreshed only after the server re-renders: count this batch's documents here
    let currentUsage = usage ?? UNKNOWN_USAGE;
    let uploaded = 0;
    // 5. Convert and upload files one at a time, updating usage after each success.
    for (const item of queue) {
      if (controller.signal.aborted) break;
      const nextUsage = await uploadItem(item, currentUsage, guards, controller.signal);
      if (nextUsage) {
        currentUsage = nextUsage;
        uploaded += 1;
      }
    }

    // 6. Stop if cancelled; otherwise clear the running state and report results, calling onSuccess only if all files succeeded.
    if (controller.signal.aborted) return;
    setIsRunning(false);

    if (uploaded === queue.length) {
      toast.success(
        `${uploaded === 1 ? 'Document' : `${uploaded} documents`} uploaded. Indexing has started.`
      );
      onSuccess?.();
    } else if (uploaded > 0) {
      toast.success(`${uploaded} of ${queue.length} documents uploaded. Indexing has started.`);
    }
  }

  function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (isRunning || runnable.length === 0) return;
    void uploadAll();
  }

  return (
    <DialogContent className="max-h-[90vh] w-full max-w-md overflow-y-auto">
      <DialogHeader>
        <DialogTitle>Upload documents</DialogTitle>
        <DialogDescription>
          {ACCEPTED_DOCUMENT_TYPES.map((adt) => adt.label).join(', ')}, up to{' '}
          {formatBytes(maxSourceBytes('pdf'))} per file ({formatBytes(maxSourceBytes('txt'))} for
          TXT). Each file is converted to text on your device, then indexed for chat.
        </DialogDescription>
      </DialogHeader>

      <div
        onDragOver={(e) => {
          e.preventDefault();
          setIsDragging(true);
        }}
        onDragLeave={() => setIsDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setIsDragging(false);
          if (!isRunning) addFiles(e.dataTransfer.files);
        }}
        onClick={() => !isRunning && inputRef.current?.click()}
        aria-disabled={isRunning}
        className={cn(
          'flex cursor-pointer flex-col items-center justify-center gap-2 rounded-lg border-2 border-dashed px-6 py-8 text-center transition-colors',
          isDragging
            ? 'border-primary bg-primary/5'
            : 'border-border hover:border-primary/50 hover:bg-accent/40',
          isRunning && 'cursor-not-allowed opacity-60'
        )}
      >
        <UploadCloud className="text-muted-foreground size-6" />
        <p className="text-foreground text-sm">
          <span className="text-primary font-medium">Click to browse</span> or drag files here
        </p>
        <p className="text-muted-foreground text-xs">Multiple files supported</p>
        <form id="workspace-documents-form" onSubmit={handleSubmit}>
          <Input
            ref={inputRef}
            type="file"
            multiple
            accept={ACCEPT_ATTR}
            className="hidden"
            onChange={(e) => {
              if (e.target.files) addFiles(e.target.files);
              e.target.value = '';
            }}
          />

          {batchFailure && (
            <p role="alert" className="text-destructive mt-2.5 text-center text-xs">
              {batchFailure.message}
            </p>
          )}
        </form>
      </div>

      {items.length > 0 && (
        <div className="max-h-56 space-y-2 overflow-y-auto pr-1">
          {items.map((item) => {
            const isActive = item.status === 'converting' || item.status === 'uploading';
            const { progress } = item;
            let state: 'error' | 'done' | 'uploading' | 'processing' = 'processing';
            if (item.failure) state = 'error';
            else if (item.status === 'done') state = 'done';
            else if (isActive) state = 'uploading';
            return (
              <Attachment key={item.key} state={state} className="w-full">
                <AttachmentMedia>
                  {item.status === 'done' ? <CheckCircle2 /> : <FileTextIcon />}
                </AttachmentMedia>
                <AttachmentContent>
                  <AttachmentTitle>{item.file.name}</AttachmentTitle>
                  <AttachmentDescription>
                    {formatBytes(item.file.size)}
                    {isActive && ` · ${progressText(item)}`}
                    {item.status === 'done' && ' · Uploaded'}
                  </AttachmentDescription>
                  {isActive && progress?.done != null && progress.total ? (
                    <Progress
                      value={Math.min((progress.done / progress.total) * 100, 100)}
                      className="mt-1 h-1"
                    />
                  ) : null}
                  {item.failure && (
                    <p role="alert" className="text-destructive mt-1 text-xs">
                      {item.failure.message}
                      {item.failure.hint && (
                        <span className="text-muted-foreground block">{item.failure.hint}</span>
                      )}
                    </p>
                  )}
                </AttachmentContent>
                {!isActive && item.status !== 'done' && (
                  <AttachmentActions>
                    <AttachmentAction
                      onClick={(e) => {
                        e.stopPropagation();
                        removeFile(item.key);
                      }}
                      disabled={isRunning}
                      aria-label={`Remove ${item.file.name}`}
                    >
                      <XIcon />
                    </AttachmentAction>
                  </AttachmentActions>
                )}
              </Attachment>
            );
          })}
        </div>
      )}

      {needsReload && (
        <div className="bg-destructive/10 text-destructive flex items-center gap-2 rounded-md px-3 py-2 text-xs">
          <AlertCircle className="size-3.5 shrink-0" />
          <span className="flex-1">Reload the page, then upload the failed files again.</span>
          <Button
            size="sm"
            variant="outline"
            type="button"
            onClick={() => window.location.reload()}
          >
            Reload
          </Button>
        </div>
      )}

      {usage && <BudgetMeter usage={usage} />}

      <DialogFooter>
        <DialogClose
          render={
            <Button variant="outline" type="button">
              Cancel
            </Button>
          }
        />
        <Button
          type="submit"
          form="workspace-documents-form"
          disabled={isRunning || runnable.length === 0}
        >
          {isRunning
            ? 'Uploading…'
            : `Upload ${runnable.length || ''} ${runnable.length === 1 ? 'file' : 'files'}`.trim()}
        </Button>
      </DialogFooter>
    </DialogContent>
  );
}
