import { cache } from 'react';
import { redirect } from 'next/navigation';
import { createClient } from '@/lib/supabase/server';
import { paths } from '@/lib/paths';
import type { Tables } from '@/database.types';
import type { User } from '@supabase/supabase-js';

export type UserProfile = Tables<'profiles'> & {
  email: User['email'];
};

/**
 * Fetches the current user + profile, deduplicated per request via React cache().
 * Safe to call multiple times in the same render tree — only one DB round-trip.
 *
 * Usage in Server Components:
 *   const user = await getUser();
 */
export const getUser = cache(async (): Promise<UserProfile | null> => {
  const supabase = await createClient();

  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser();

  if (authError || !user) return null;

  const { data: profile } = await supabase.from('profiles').select('*').eq('id', user.id).single();

  // signed in but no profile: logging in again can't fix it (almost never happens under normal circumstances: every account should have a
  // profile, so its row is missing or the database failed to load it), so explain it on the error page instead
  if (!profile) redirect(`${paths.auth.error.url}?error=Your profile could not be loaded`);

  return {
    ...profile,
    email: user.email,
  };
});

export async function getRequiredUser(): Promise<UserProfile> {
  const user = await getUser();
  // "expired" tells proxy.ts to show the login page even if the browser still has a valid-looking access token;
  // without it, the two could redirect to each other in a loop.
  if (!user) redirect(`${paths.auth.login.url}?expired=1`);
  return user;
}
