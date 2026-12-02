import { createClient } from '@supabase/supabase-js';
import type { Database } from '@/database.types';

// Runs in the background outside the user's request context. Uses service role key to bypass RLS for protected db requests to go through.
export function createServiceClient() {
  return createClient<Database>(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    }
  );
}
