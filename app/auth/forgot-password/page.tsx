import { ForgotPasswordForm } from '@/components/auth/forgot-password-form';
import { paths } from '@/lib/paths';
import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: paths.auth.forgotPassword.text,
};

export default function Page() {
  return (
    <div className="colorful-auth flex min-h-svh w-full items-center justify-center p-6 md:p-10">
      <div className="w-full max-w-sm">
        <ForgotPasswordForm />
      </div>
    </div>
  );
}
