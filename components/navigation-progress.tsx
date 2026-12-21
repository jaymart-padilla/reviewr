'use client';

import { useEffect, useRef, useState } from 'react';
import { usePathname } from 'next/navigation';

// A navigation that ends on the page it started from (e.g. redirected back here) never changes the pathname, so the
// bar would never stop: hide it after this long.
const MAX_PENDING_MS = 10_000;

/**
 * Slim sliding bar at the top of the screen, from an internal link click until the new page shows | the user can still see the current page and its content while waiting for the next page to load
 * Next has no "navigation started" event, so link clicks are watched directly;
 * router.push calls (the auth forms | e.g., after a successful login) aren't covered and show their own button state instead (e.g., "Logging in...")
 */
export function NavigationProgress() {
  const pathname = usePathname();
  // Recreate the bar when the page changes to reset its loading state | not a state update on page change: that
  // runs while React is still building the new page in the background and makes React skip the timer's stop update.
  return <Bar key={pathname} />;
}

function Bar() {
  const [pending, setPending] = useState(false);
  const timer = useRef<number>(undefined);

  useEffect(() => {
    function onClick(event: MouseEvent) {
      // Only handle normal left-clicks on page elements | Ex: ctrl + clicking a link opens a new tab, so the current page doesn't need a loading bar.
      const modified = event.metaKey || event.ctrlKey || event.shiftKey || event.altKey;
      if (event.button !== 0 || modified || !(event.target instanceof Element)) return;

      const link = event.target.closest('a');
      if (!link?.href || link.hasAttribute('download')) return;
      if (link.target && link.target !== '_self') return;

      // Other sites, and links to this same page (e.g. #anchors), don't load a new page.
      const url = new URL(link.href);
      if (url.origin !== location.origin || url.pathname === location.pathname) return;

      setPending(true);
      clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setPending(false), MAX_PENDING_MS);
    }

    // Detect link clicks (capture - true) before Next.js handles navigation (and calls preventDefault())
    document.addEventListener('click', onClick, true);
    return () => {
      document.removeEventListener('click', onClick, true);
      clearTimeout(timer.current);
    };
  }, []);

  if (!pending) return null;

  return (
    <div
      role="status"
      className="pointer-events-none fixed inset-x-0 top-0 z-50 h-0.5 overflow-hidden"
    >
      <div className="bg-primary animate-navigation-progress h-full w-1/3 motion-reduce:w-full motion-reduce:animate-none" />
      <span className="sr-only">Loading…</span>
    </div>
  );
}
