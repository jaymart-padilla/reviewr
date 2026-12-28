import { LogoutButton } from '@/components/auth/logout-button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { createClient } from '@/lib/supabase/server';
import { paths } from '@/lib/paths';
import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: paths.auth.error.text,
};

export default async function Page({ searchParams }: { searchParams: Promise<{ error: string }> }) {
  const params = await searchParams;
  const supabase = await createClient();
  const { data } = await supabase.auth.getClaims();

  return (
    <div className="colorful-auth flex min-h-svh w-full items-center justify-center p-6 md:p-10">
      <div className="w-full max-w-sm">
        <div className="flex flex-col gap-6">
          <Card>
            <CardHeader>
              <CardTitle className="text-2xl">Sorry, something went wrong.</CardTitle>
            </CardHeader>
            <CardContent className="flex flex-col gap-4">
              {params?.error ? (
                <p className="text-muted-foreground text-sm">Code error: {params.error}</p>
              ) : (
                <p className="text-muted-foreground text-sm">An unspecified error occurred.</p>
              )}
              {/* the only way out for a signed-in user without a profile (refer: get-user.ts > getUser): the login, sign-up and
                  forgot password pages send signed-in users back to /workspaces, which leads here again */}
              {data?.claims && <LogoutButton />}
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  );
}
