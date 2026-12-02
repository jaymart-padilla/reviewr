'use server';

/**
 * Creates a 10-minute viewing URL for a document's saved Markdown.
 *
 * Document ID → authenticate → verify ownership → rebuild and check storage path
 * → sign the URL with the service client → return URL or user-safe error.
 *
 * Privileged signing uses the verified workspace/document path, never storage_path alone.
 */
import { createClient } from '@/lib/supabase/server';
import { createServiceClient } from '@/lib/supabase/service-client';
import { getRequiredUser } from '@/lib/auth/get-user';
import { WORKSPACE_DOCUMENTS_BUCKET } from '@/app/(protected)/workspaces/constants';
import { resolveDocumentObjectPath } from '@/app/(protected)/workspaces/lib/document-storage';

const URL_TTL_SECONDS = 60 * 10;

type UrlResult = { success: true; url: string } | { success: false; error: string };

export async function getWorkspaceDocumentUrl(documentId: string): Promise<UrlResult> {
  const supabase = await createClient();
  const user = await getRequiredUser();

  // Scoping by user_id on top of RLS so a guessed id never resolves to someone else's file.
  const { data: doc, error } = await supabase
    .from('documents')
    .select('id, workspace_id, storage_path')
    .eq('id', documentId)
    .eq('user_id', user.id)
    .single();

  if (error || !doc) return { success: false, error: 'Document not found.' };

  let objectPath: string;
  try {
    objectPath = resolveDocumentObjectPath(doc);
  } catch (pathError) {
    console.error('Document storage path rejected:', pathError);
    return { success: false, error: 'Could not open this document.' };
  }

  const { data, error: signError } = await createServiceClient()
    .storage.from(WORKSPACE_DOCUMENTS_BUCKET)
    .createSignedUrl(objectPath, URL_TTL_SECONDS);

  if (signError || !data) return { success: false, error: 'Could not open this document.' };

  return { success: true, url: data.signedUrl };
}
