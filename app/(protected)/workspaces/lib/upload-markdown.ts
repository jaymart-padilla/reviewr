/**
 * Server-only core of saveWorkspaceDocumentAction: validates one converted-Markdown upload,
 * verifies workspace ownership and budgets, then saves it and schedules background indexing.
 * Dependencies are injected so the check order is testable without Next.js or Supabase.
 *
 * Order:
 * 1. Check file type, sanitized filename, declared page count, and Markdown size.
 * 2. Verify the workspace belongs to the signed-in user through an explicit ownership check.
 * 3. Read current usage and derive remaining workspace budgets and per-document limits.
 * 4. Validate Markdown: initial checks inline, then deeper checks in a worker with time/memory limits.
 * 5. Store the exact validated bytes as text/markdown at '<workspace_id>/<document_id>.md'.
 * 6. Insert the document through a service-role RPC that locks the workspace and rechecks budgets.
 *    If insertion fails, attempt to remove the stored object; log cleanup failures.
 * 7. Schedule background chunking and embedding through after(), passing only the document ID.
 *
 * Converted Markdown + document metadata
 * → field checks → ownership check → budget calculation → validation
 * → store .md → insert document record → schedule processing (chunk text and generate embeddings for AI search)
 * → return { ok: true, documentId, tokenEstimate, chunkEstimate }
 *
 * Failures return { ok: false, code, message[, reload] } with user-safe text.
 * Unexpected database/storage errors are logged - never returned; incompatible upload contracts (contract failures | an outdated tab after a deploy) request a page reload.
 */
import 'server-only';
import {
  MARKDOWN_UPLOAD,
  MARKDOWN_VALIDATION_CODES,
  type UploadFileType,
  type ValidationFailure,
} from '@/app/(protected)/workspaces/lib/markdown/validate-markdown.mjs';
import {
  checkUploadFileName,
  parseDeclaredPageCount,
  storedFileSize,
  UPLOAD_GUARDS,
  type UploadGuardFailure,
} from '@/app/(protected)/workspaces/lib/markdown/upload-guards';
import { validateUploadedMarkdown } from '@/app/(protected)/workspaces/lib/markdown/validate-in-worker';
import {
  DOCUMENT_STORAGE,
  uploadMarkdownObject,
  type ServiceClient,
  type StorageBucket,
} from '@/app/(protected)/workspaces/lib/document-storage';
import {
  uploadBudgetFor,
  type ChunkConfig,
  type IngestBudget,
  type WorkspaceIngestUsage,
} from '@/app/(protected)/workspaces/ai/model-limits';
import type { Database } from '@/database.types';

export const MARKDOWN_UPLOAD_FORM = Object.freeze({
  FIELDS: UPLOAD_GUARDS.FORM_FIELDS,
  /** RPC results (insert_document_within_budget). */
  INSERT_RESULT: Object.freeze({
    ok: 'ok',
    overBudget: 'over_budget',
    workspaceNotFound: 'workspace_not_found',
  }),
});

export const UPLOAD_FAILURE_CODES = Object.freeze({
  MISSING_FILE: 'MISSING_FILE',
  WORKSPACE_NOT_FOUND: 'WORKSPACE_NOT_FOUND',
  OVER_BUDGET: 'OVER_BUDGET',
  UPLOAD_FAILED: 'UPLOAD_FAILED',
});

type UploadForm = typeof MARKDOWN_UPLOAD_FORM;
type UploadFailureCode = (typeof UPLOAD_FAILURE_CODES)[keyof typeof UPLOAD_FAILURE_CODES];

/** A failure of the upload's own checks (validation and file-name failures keep their own codes). */
export interface UploadFailure {
  ok: false;
  code: UploadFailureCode;
  message: string;
}

export type MarkdownUploadFailure = ValidationFailure | UploadGuardFailure | UploadFailure;

export type MarkdownUploadResult =
  | { ok: true; documentId: string; tokenEstimate: number; chunkEstimate: number | null }
  | MarkdownUploadFailure;

/** What the handler reads from the request: FormData in the app. */
interface UploadFormData {
  get(name: string): unknown;
}

/** The documents row the upload inserts (insert_document_within_budget). */
export interface MarkdownDocumentRow {
  id: string;
  user_id: string;
  workspace_id: string;
  file_name: string;
  file_size: number;
  file_type: UploadFileType;
  storage_path: string;
  page_count: number | null;
  token_estimate: number;
  chunk_estimate: number | null;
}

type Log = (message: string, error?: unknown) => void;

export interface MarkdownUploadDeps {
  isOwnedWorkspace: (workspaceId: string, userId: string) => Promise<boolean>;
  /** workspace_ingest_usage RPC */
  getWorkspaceUsage: (workspaceId: string) => Promise<WorkspaceIngestUsage>;
  /** deriveChunkConfig / deriveIngestBudget results */
  limits: {
    chunkConfig: ChunkConfig;
    ingestBudget: Pick<IngestBudget, 'workspace' | 'perDocument'>;
  };
  /** service-role storage bucket */
  bucket: Pick<StorageBucket, 'upload' | 'remove'>;
  /** insert_document_within_budget RPC; resolves to an INSERT_RESULT value */
  insertDocument: (row: MarkdownDocumentRow, budget: IngestBudget['workspace']) => Promise<string>;
  /** randomUUID */
  newId: () => string;
  /** after(() => processDocument(id)) */
  scheduleProcessing: (documentId: string) => void;
  log?: Log;
  /** validateUploadedMarkdown options (tests) */
  validateOptions?: Parameters<typeof validateUploadedMarkdown>[2];
}

const F = UPLOAD_FAILURE_CODES;
const failure = <Code extends string>(code: Code, message: string) => ({
  ok: false as const,
  code,
  message,
});
/** Same text as the repo's DEFAULT_ERR_MESSAGE role: no internals. */
const GENERIC_FAILURE = failure(
  F.UPLOAD_FAILED,
  'The document could not be saved. Please try again.'
);

export async function handleMarkdownUpload(
  {
    formData,
    workspaceId,
    userId,
  }: { formData: UploadFormData; workspaceId: string; userId: string },
  deps: MarkdownUploadDeps
): Promise<MarkdownUploadResult> {
  const log: Log = deps.log ?? ((message, error) => console.error(message, error));
  const fields = await readUploadFields(formData);
  if (!fields.ok) return fields;
  if (typeof workspaceId !== 'string' || !DOCUMENT_STORAGE.UUID_PATTERN.test(workspaceId)) {
    return failure(F.WORKSPACE_NOT_FOUND, 'Workspace not found.');
  }

  try {
    if (!(await deps.isOwnedWorkspace(workspaceId, userId))) {
      return failure(F.WORKSPACE_NOT_FOUND, 'Workspace not found.');
    }
    const usage = await deps.getWorkspaceUsage(workspaceId);
    const budget = uploadBudgetFor(usage, deps.limits.ingestBudget);
    const meta = {
      fileType: fields.fileType,
      pageCount: fields.pageCount,
      chunkConfig: deps.limits.chunkConfig,
      ...budget,
    };
    const result = await validateUploadedMarkdown(fields.bytes, meta, deps.validateOptions);
    if (!result.ok) return result;

    const documentId = deps.newId();
    const storagePath = await uploadMarkdownObject(deps.bucket, {
      workspaceId,
      documentId,
      content: fields.bytes,
    });
    const row: MarkdownDocumentRow = {
      id: documentId,
      user_id: userId,
      workspace_id: workspaceId,
      file_name: fields.fileName,
      file_size: storedFileSize(fields.bytes),
      file_type: fields.fileType,
      storage_path: storagePath,
      page_count: fields.pageCount,
      token_estimate: Math.ceil(result.tokenEstimate),
      chunk_estimate: result.chunkEstimate,
    };
    const inserted = await insertOrRemove(deps, row, deps.limits.ingestBudget.workspace, log);
    if (inserted !== MARKDOWN_UPLOAD_FORM.INSERT_RESULT.ok) return insertFailure(inserted);

    deps.scheduleProcessing(documentId);
    return {
      ok: true,
      documentId,
      tokenEstimate: row.token_estimate,
      chunkEstimate: row.chunk_estimate,
    };
  } catch (error) {
    log('Markdown upload failed:', error);
    return GENERIC_FAILURE;
  }
}

/** Form fields -> { ok, fileType, fileName, pageCount, bytes }. The .md part's size is checked BEFORE it is read. */
export async function readUploadFields(
  formData: UploadFormData,
  form: UploadForm = MARKDOWN_UPLOAD_FORM
): Promise<
  | {
      ok: true;
      fileType: UploadFileType;
      fileName: string;
      pageCount: number | null;
      bytes: Uint8Array<ArrayBuffer>;
    }
  | MarkdownUploadFailure
> {
  const fileType = formData.get(form.FIELDS.fileType);
  const name = checkUploadFileName(formData.get(form.FIELDS.fileName), fileType);
  if (!name.ok) return name;
  // checkUploadFileName accepted the type
  const uploadFileType = fileType as UploadFileType;
  const pages = parseDeclaredPageCount(formData.get(form.FIELDS.pageCount), uploadFileType);
  if (!pages.ok) return pages;
  const part = formData.get(form.FIELDS.markdown);
  if (!(part instanceof Blob) || part.size === 0) {
    return failure(F.MISSING_FILE, 'No converted text was received.');
  }
  if (part.size > MARKDOWN_UPLOAD.MAX_MARKDOWN_BYTES) {
    return failure(
      MARKDOWN_VALIDATION_CODES.TOO_LARGE,
      `The converted text is ${part.size} bytes, more than the ${MARKDOWN_UPLOAD.MAX_MARKDOWN_BYTES} allowed.`
    );
  }
  const bytes = new Uint8Array(await part.arrayBuffer());
  return {
    ok: true,
    fileType: uploadFileType,
    fileName: name.fileName,
    pageCount: pages.pageCount,
    bytes,
  };
}

/** Insert via the locked RPC; removes the stored object again when the row is not created. */
async function insertOrRemove(
  deps: MarkdownUploadDeps,
  row: MarkdownDocumentRow,
  workspaceBudget: IngestBudget['workspace'],
  log: Log
): Promise<string> {
  let outcome: string;
  try {
    outcome = await deps.insertDocument(row, workspaceBudget);
  } catch (error) {
    await removeQuietly(deps.bucket, row.storage_path, log);
    throw error;
  }
  if (outcome !== MARKDOWN_UPLOAD_FORM.INSERT_RESULT.ok) {
    await removeQuietly(deps.bucket, row.storage_path, log);
  }
  return outcome;
}

async function removeQuietly(bucket: Pick<StorageBucket, 'remove'>, path: string, log: Log) {
  try {
    const { error } = await bucket.remove([path]);
    if (error) log(`Could not remove orphaned object ${path}:`, error);
  } catch (error) {
    log(`Could not remove orphaned object ${path}:`, error);
  }
}

function insertFailure(outcome: string): MarkdownUploadFailure {
  const { INSERT_RESULT } = MARKDOWN_UPLOAD_FORM;
  if (outcome === INSERT_RESULT.overBudget) {
    return failure(
      F.OVER_BUDGET,
      'This workspace has no indexing budget left for this document (another upload may have just used it).'
    );
  }
  if (outcome === INSERT_RESULT.workspaceNotFound) {
    return failure(F.WORKSPACE_NOT_FOUND, 'Workspace not found.');
  }
  return GENERIC_FAILURE;
}

// ---------------------------------------------------------------- RPCs (service role)

type InsertDocumentArgs = Database['public']['Functions']['insert_document_within_budget']['Args'];
type WorkspaceUsageArgs = Database['public']['Functions']['workspace_ingest_usage']['Args'];

/** insert_document_within_budget's arguments as the SQL takes them: p_page_count (DOCX / TXT) and p_chunk_estimate
 *  may be NULL (gen:types types every function argument as non-null). */
export type InsertDocumentRpcArgs = Omit<
  InsertDocumentArgs,
  'p_page_count' | 'p_chunk_estimate'
> & {
  p_page_count: number | null;
  p_chunk_estimate: number | null;
};

/**
 * RPC arguments for insert_document_within_budget (supabase/dev/sql/a1-3-functions.sql).
 * @param row the documents row built by handleMarkdownUpload
 * @param workspaceBudget deriveIngestBudget().workspace
 */
export function toInsertRpcArgs(
  row: MarkdownDocumentRow,
  workspaceBudget: IngestBudget['workspace']
): InsertDocumentRpcArgs {
  return {
    p_id: row.id,
    p_user_id: row.user_id,
    p_workspace_id: row.workspace_id,
    p_file_name: row.file_name,
    p_file_size: row.file_size,
    p_file_type: row.file_type,
    p_storage_path: row.storage_path,
    p_page_count: row.page_count,
    p_token_estimate: row.token_estimate,
    p_chunk_estimate: row.chunk_estimate,
    p_workspace_token_budget: workspaceBudget.tokens,
    p_workspace_chunk_budget: workspaceBudget.chunks,
  };
}

/** RPC arguments for workspace_ingest_usage. */
export function toUsageRpcArgs(workspaceId: string): WorkspaceUsageArgs {
  return { p_workspace_id: workspaceId };
}

/**
 * Estimated tokens / chunks a workspace holds (workspace_ingest_usage). The RPC is granted to the service role
 * only: call it after checking that the workspace belongs to the signed-in user.
 */
export async function getWorkspaceIngestUsage(
  serviceClient: ServiceClient,
  workspaceId: string
): Promise<WorkspaceIngestUsage> {
  const { data, error } = await serviceClient.rpc(
    'workspace_ingest_usage',
    toUsageRpcArgs(workspaceId)
  );
  if (error) throw error;
  const [usage] = data;
  return { usedTokens: usage.used_tokens, usedChunks: usage.used_chunks };
}

/** insert_document_within_budget with the service role; resolves to an INSERT_RESULT value. */
export async function insertDocumentWithinBudget(
  serviceClient: ServiceClient,
  row: MarkdownDocumentRow,
  workspaceBudget: IngestBudget['workspace']
): Promise<string> {
  // the nullable arguments are sent as NULL (the function has no defaults), so the generated non-null type is cast
  const args = toInsertRpcArgs(row, workspaceBudget) as InsertDocumentArgs;
  const { data, error } = await serviceClient.rpc('insert_document_within_budget', args);
  if (error) throw error;
  return data;
}
