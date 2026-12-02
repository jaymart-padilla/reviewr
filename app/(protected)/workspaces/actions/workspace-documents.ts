/**
 * Server actions for saving, resuming indexing, and deleting workspace documents.
 *
 * - saveWorkspaceDocumentAction: authenticates the user and delegates Markdown validation,
 *   ownership/budget checks, storage, document insertion, and processing scheduling.
 * - scheduleProcessing: runs document indexing after the response is sent.
 * - resumeDocumentProcessing: checks document ID and ownership, then schedules another attempt;
 *   the indexing claim (RPC | claim_document_indexing) decides whether processing may start.
 * - deleteWorkspaceDocumentAction: removes owned documents' Markdown objects, then database records.
 *
 * Save and delete actions refresh workspace data. Upload success does not mean indexing is complete.
 */

'use server';

import { after } from 'next/server';
import { revalidatePath } from 'next/cache';
import { createClient } from '@/lib/supabase/server';
import { createServiceClient } from '@/lib/supabase/service-client';
import { randomUUID } from 'crypto';
import { DEFAULT_ERR_MESSAGE } from '@/lib/constants';
import { WORKSPACE_DOCUMENTS_BUCKET } from '@/app/(protected)/workspaces/constants';
import { paths } from '@/lib/paths';
import { getRequiredUser } from '@/lib/auth/get-user';
import { processDocument } from '@/app/(protected)/workspaces/ai/lib/process-document';
import {
  ACTIVE_CHUNK_CONFIG,
  ACTIVE_INGEST_BUDGET,
} from '@/app/(protected)/workspaces/ai/model-limits';
import { DOCUMENT_STORAGE } from '@/app/(protected)/workspaces/lib/document-storage';
import {
  getWorkspaceIngestUsage,
  handleMarkdownUpload,
  insertDocumentWithinBudget,
} from '@/app/(protected)/workspaces/lib/upload-markdown';
import type { BaseServerActionResponse } from '@/components/types';

interface WorkspaceDocumentUploadResponse extends BaseServerActionResponse {
  /** failure code (validation, file name, budget, ...): the upload dialog picks its hint by it */
  code?: string;
  /** the page is outdated (deploy skew): the upload dialog offers a reload */
  reload?: boolean;
  documentId?: string;
  /** what the new document adds to the workspace's indexing usage */
  tokenEstimate?: number;
  chunkEstimate?: number | null;
}

// Runs after the response is sent — the user sees "upload successful" immediately, and chunking/embedding happens
// in the background. processDocument never throws: every outcome is written to the documents row.
// TODO: rather than running this through "after()", scale with job queue/worker | reason: after() depends on the server that this was requested to -- server stop/dies - process stop
function scheduleProcessing(documentId: string) {
  after(() => processDocument(documentId));
}

/**
 * Stores ONE converted document: the page converts each file to markdown in the browser and sends the markdown
 * with its original name, type and page count (handleMarkdownUpload re-validates everything before storing it).
 */
export async function saveWorkspaceDocumentAction(
  workspaceId: string | null,
  formData: FormData
): Promise<WorkspaceDocumentUploadResponse> {
  if (!workspaceId) {
    return {
      success: false,
      error: 'Missing workspace.',
    };
  }
  const supabase = await createClient();
  const user = await getRequiredUser();
  // workspace_ingest_usage / insert_document_within_budget and the markdown objects are service-role only; the
  // ownership check below (user client, explicit user_id filter) runs before any of them
  const serviceClient = createServiceClient();

  const result = await handleMarkdownUpload(
    { formData, workspaceId, userId: user.id },
    {
      // Confirm the workspace belongs to the signed-in user before uploading anything into it
      isOwnedWorkspace: async (id, userId) => {
        const { data: workspace, error } = await supabase
          .from('workspaces')
          .select('id')
          .eq('id', id)
          .eq('user_id', userId)
          .maybeSingle();
        if (error) throw error;
        return workspace !== null;
      },
      getWorkspaceUsage: (id) => getWorkspaceIngestUsage(serviceClient, id),
      limits: { chunkConfig: ACTIVE_CHUNK_CONFIG, ingestBudget: ACTIVE_INGEST_BUDGET },
      bucket: serviceClient.storage.from(WORKSPACE_DOCUMENTS_BUCKET),
      insertDocument: (row, workspaceBudget) =>
        insertDocumentWithinBudget(serviceClient, row, workspaceBudget),
      newId: randomUUID,
      scheduleProcessing,
    }
  );

  if (!result.ok) {
    // user-safe texts only: raw db/storage errors stay in the server log
    return {
      success: false,
      error: result.message,
      code: result.code,
      reload: 'reload' in result && result.reload === true,
    };
  }

  revalidatePath('/workspaces', 'layout');
  return {
    success: true,
    error: null,
    documentId: result.documentId,
    tokenEstimate: result.tokenEstimate,
    chunkEstimate: result.chunkEstimate,
  };
}

/**
 * Starts another indexing run of a converted document the document list found paused (status 'uploaded' whose
 * resume_after has passed) or left 'processing' by a run that was killed. claim_document_indexing decides whether a
 * run actually starts (one run at a time, at most INDEXING.MAX_RUNS per document).
 */
export async function resumeDocumentProcessing(
  documentId: string
): Promise<BaseServerActionResponse> {
  if (typeof documentId !== 'string' || !DOCUMENT_STORAGE.UUID_PATTERN.test(documentId)) {
    return {
      success: false,
      error: 'Document not found.',
    };
  }
  const supabase = await createClient();
  const user = await getRequiredUser();

  // Scoping by user_id on top of RLS
  const { data: document, error } = await supabase
    .from('documents')
    .select('id')
    .eq('id', documentId)
    .eq('user_id', user.id)
    .maybeSingle();

  if (error) {
    console.error(`${paths.workspaces.text} Action Error: ${error}`);
    return {
      success: false,
      error: DEFAULT_ERR_MESSAGE,
    };
  }
  if (!document) {
    return {
      success: false,
      error: 'Document not found.',
    };
  }

  scheduleProcessing(document.id);
  return {
    success: true,
    error: null,
  };
}

export async function deleteWorkspaceDocumentAction(
  workspaceDocumentsId: string[] | null,
  prevState: BaseServerActionResponse
): Promise<BaseServerActionResponse> {
  if (!workspaceDocumentsId || workspaceDocumentsId.length === 0) {
    return {
      success: false,
      error: 'No workspace document selected for deletion.',
    };
  }

  const supabase = await createClient();
  const userId = (await getRequiredUser()).id;

  try {
    const { data: workspaceDocuments, error: selectError } = await supabase
      .from('documents')
      .select('*')
      .in('id', workspaceDocumentsId)
      .eq('user_id', userId);

    if (selectError) throw selectError;

    if (workspaceDocuments && workspaceDocuments.length > 0) {
      // delete in storage
      const toBeDeletedWorkspaceDocuments = workspaceDocuments.map((wd) => wd.storage_path);
      const { error: storageDeleteError } = await supabase.storage
        .from(WORKSPACE_DOCUMENTS_BUCKET)
        .remove(toBeDeletedWorkspaceDocuments);
      if (storageDeleteError) throw storageDeleteError;

      // delete db record
      const { error: recordDeleteError } = await supabase
        .from('documents')
        .delete()
        .in('id', workspaceDocumentsId)
        .eq('user_id', userId);
      if (recordDeleteError) throw recordDeleteError;
    }

    revalidatePath('/workspaces', 'layout');
    return {
      success: true,
      error: null,
    };
  } catch (error: unknown) {
    console.error(`${paths.workspaces.text} Action Error: ${error}`);
    return {
      success: false,
      error: DEFAULT_ERR_MESSAGE, // raw db/storage errors (table/policy names) stay in the server log
    };
  }
}
