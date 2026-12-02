import { cache } from 'react';
import { redirect } from 'next/navigation';
import { createClient } from '@/lib/supabase/server';
import { getRequiredUser } from '@/lib/auth/get-user';
import { paths } from '@/lib/paths';
import type { Tables } from '@/database.types';

const getWorkspaceById = cache(async (id: string): Promise<Tables<'workspaces'>> => {
  const supabase = await createClient();
  const user = await getRequiredUser();

  const { data: workspace, error } = await supabase
    .from('workspaces')
    .select('*')
    .eq('id', id)
    .eq('user_id', user.id)
    .single();

  if (error || !workspace) {
    redirect(paths.workspaces.url);
  }

  return workspace;
});

export { getWorkspaceById };
