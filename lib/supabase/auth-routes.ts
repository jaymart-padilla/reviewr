import { paths } from '@/lib/paths';

// addresses under PROTECTED_ROUTES that work without a signed-in user
export const PROTECTED_ROUTE_EXCEPTIONS: string[] = [
  '/api/indexing', // authenticates with its own secret (INDEXING_CRON_SECRET), not a user session
];
export const GUEST_ROUTES: string[] = [
  paths.auth.login.url,
  paths.auth.signup.url,
  paths.auth.forgotPassword.url,
];
export const PROTECTED_ROUTES: string[] = [
  paths.workspaces.url,
  paths.auth.updatePassword.url,
  '/api',
];

export function isProtectedRouteException(pathname: string) {
  const normalizedPath = pathname.toLowerCase();
  const normalizedExceptions = PROTECTED_ROUTE_EXCEPTIONS.map((route) => route.toLowerCase());

  if (normalizedExceptions.includes(normalizedPath)) return true;

  return false;
}

export function isGuestRoute(pathname: string) {
  const normalizedPath = pathname.toLowerCase();
  const normalizedGuestRoutes = GUEST_ROUTES.map((route) => route.toLowerCase());

  return normalizedGuestRoutes.some((route) => normalizedPath.startsWith(route));
}

export function isProtectedRoute(pathname: string) {
  const normalizedPath = pathname.toLowerCase();

  return PROTECTED_ROUTES.some(
    (route) => normalizedPath === route || normalizedPath.startsWith(`${route}/`)
  );
}
