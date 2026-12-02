/**
 * Server actions for creating, editing, deleting, and changing workspace README settings.
 *
 * - saveWorkspaceAction: validates form fields, then creates a workspace or updates an owned one.
 * - deleteWorkspaceAction: removes owned workspaces' stored document files before deleting workspace records.
 * - toggleReadmeEnabledWorkspaceAction: changes an owned workspace's README enabled flag.
 *
 * Successful changes refresh cached data. Database errors are logged and returned as generic messages.
 */

'use server';

import z from 'zod';
import { firstZodFlattenFieldErrors } from '@/lib/errors';
import { revalidatePath } from 'next/cache';
import { createClient } from '@/lib/supabase/server';
import { getRequiredUser } from '@/lib/auth/get-user';
import { DEFAULT_ERR_MESSAGE } from '@/lib/constants';
import {
  DESCRIPTION_LIMIT,
  README_LIMIT,
  WORKSPACE_DOCUMENTS_BUCKET,
} from '@/app/(protected)/workspaces/constants';
import { paths } from '@/lib/paths';
import type { BaseServerActionResponse } from '@/components/types';

const workspaceFormSchema = z.object({
  title: z.string().trim().min(1, 'Title is required').max(128),
  description: z.string().trim().max(DESCRIPTION_LIMIT),
  readmeContent: z.string().trim().max(README_LIMIT),
});

interface WorkspaceFormState extends BaseServerActionResponse {
  fieldErrors?: Partial<Record<keyof z.infer<typeof workspaceFormSchema>, string>>;
}

export async function saveWorkspaceAction(
  workspaceId: string | null,
  _prevState: WorkspaceFormState,
  formData: FormData
): Promise<WorkspaceFormState> {
  const supabase = await createClient();
  const user = await getRequiredUser();

  const raw = {
    title: formData.get('title'),
    description: formData.get('description'),
    readmeContent: formData.get('readmeContent'),
  };

  const parsed = workspaceFormSchema.safeParse(raw);

  if (!parsed.success) {
    return {
      success: false,
      error: 'Please fix the errors below.',
      fieldErrors: firstZodFlattenFieldErrors(parsed.error),
    };
  }

  const { title, description, readmeContent } = parsed.data;
  const payload = { title, description, readme_content: readmeContent };

  try {
    if (workspaceId) {
      const { data: updated, error } = await supabase
        .from('workspaces')
        .update(payload)
        .eq('id', workspaceId)
        .eq('user_id', user.id)
        .select('id');

      if (error) throw error;
      if (!updated?.length) return { success: false, error: 'Workspace not found.' };
    } else {
      const { error } = await supabase.from('workspaces').insert(payload);

      if (error) throw error;
    }

    revalidatePath('/');
    return { success: true, error: null };
  } catch (error: unknown) {
    console.error(`${paths.workspaces.text} Action Error: ${error}`);
    return {
      success: false,
      error: DEFAULT_ERR_MESSAGE,
    };
  }
}

export async function deleteWorkspaceAction(
  workspaceId: string[] | null,
  _prevState: BaseServerActionResponse
): Promise<BaseServerActionResponse> {
  if (!workspaceId || workspaceId.length === 0) {
    return {
      success: false,
      error: 'No workspace selected for deletion.',
    };
  }

  const supabase = await createClient();
  const user = await getRequiredUser();

  try {
    const { data: documents, error: selectError } = await supabase
      .from('documents')
      .select('storage_path, workspaces!inner(user_id)')
      .in('workspace_id', workspaceId)
      .eq('workspaces.user_id', user.id);
    if (selectError) throw selectError;

    if (documents.length > 0) {
      const { error: storageDeleteError } = await supabase.storage
        .from(WORKSPACE_DOCUMENTS_BUCKET)
        .remove(documents.map((d) => d.storage_path));
      if (storageDeleteError) throw storageDeleteError;
    }

    const { data: deleted, error } = await supabase
      .from('workspaces')
      .delete()
      .in('id', workspaceId)
      .eq('user_id', user.id)
      .select('id');

    if (error) throw error;
    if (!deleted?.length) return { success: false, error: 'Workspace not found.' };

    revalidatePath('/');
    return { success: true, error: null };
  } catch (error: unknown) {
    console.error(`${paths.workspaces.text} Action Error: ${error}`);
    console.error(`${paths.workspaces.text} Action Error:`, JSON.stringify(error, null, 2));
    return {
      success: false,
      error: DEFAULT_ERR_MESSAGE,
    };
  }
}

const toggleReadmeSchema = z.object({
  isReadmeEnabled: z.boolean(),
});

export async function toggleReadmeEnabledWorkspaceAction(
  workspaceId: string | null,
  isReadmeEnabled: boolean
): Promise<BaseServerActionResponse> {
  if (!workspaceId) {
    return {
      success: false,
      error: 'No workspace selected for update.',
    };
  }

  const parsed = toggleReadmeSchema.safeParse({
    isReadmeEnabled,
  });

  if (!parsed.success) {
    return { success: false, error: 'Invalid value.' };
  }

  const supabase = await createClient();
  const user = await getRequiredUser();

  try {
    const { data: updated, error } = await supabase
      .from('workspaces')
      .update({
        is_readme_enabled: parsed.data.isReadmeEnabled,
      })
      .eq('id', workspaceId)
      .eq('user_id', user.id)
      .select('id');

    if (error) throw error;
    if (!updated?.length) return { success: false, error: 'Workspace not found.' };

    revalidatePath('/');

    return { success: true, error: null };
  } catch (error) {
    console.error(`${paths.workspaces.text} Action Error:`, error);

    return {
      success: false,
      error: DEFAULT_ERR_MESSAGE,
    };
  }
}
