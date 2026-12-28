import Link from 'next/link';
import { ArrowLeft } from 'lucide-react';
import { paths } from '@/lib/paths';
import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Page not found',
};

/** Outline of the paper strip left along the spine: straight on the left, ripped on the right. */
const TORN_EDGE =
  'polygon(0 0, 74% 0, 68% 2%, 71% 4%, 80% 6%, 73% 9%, 66% 11%, 58% 13%, 63% 15%, 61% 18%, 70% 20%, 74% 23%, 86% 26%, 79% 28%, 76% 31%, 64% 34%, 66% 36%, 52% 39%, 59% 41%, 56% 44%, 64% 47%, 62% 49%, 72% 51%, 82% 54%, 74% 56%, 69% 59%, 73% 62%, 60% 65%, 56% 67%, 47% 70%, 58% 73%, 55% 76%, 59% 79%, 70% 82%, 65% 84%, 67% 87%, 78% 90%, 72% 92%, 66% 95%, 70% 98%, 68% 100%, 0 100%)';

/** An open book with a page torn out. Its book colors turn grey in Boring Mode, like the homepage. */
export default function NotFound() {
  return (
    <main className="bg-book-canvas text-book-ink flex min-h-svh items-center justify-center bg-[url('/textures/reviewr-library.svg')] px-6 py-10">
      <div className="relative flex min-h-130 w-full max-w-220 drop-shadow-2xl">
        {/* The cover and the page edges, behind both pages */}
        <div className="bg-book-cover absolute -inset-x-3.5 -top-2 -bottom-3 rounded-lg" />
        <div className="absolute -inset-x-1.5 top-1 -bottom-1.5 rounded-md bg-[repeating-linear-gradient(90deg,var(--color-book-line)_0_1px,var(--color-book-page)_1px_3px)]" />

        <div className="bg-book-page relative flex flex-1 flex-col rounded-l-md bg-[url('/textures/reviewr-paper.svg')] px-5.5 pt-7 pb-4.5 shadow-[inset_-28px_0_32px_-26px_rgb(0_0_0/0.4)] sm:px-11 sm:pt-9 sm:pb-5.5">
          <div className="flex flex-1 flex-col items-start justify-center">
            {/* The plain gold is too faint on cream, so it is mixed with the text color. */}
            <p className="text-xs font-semibold tracking-widest text-[color-mix(in_oklch,var(--color-book-accent),var(--color-book-ink)_35%)] uppercase">
              Chapter 404
            </p>
            <h1 className="mt-3.5 text-2xl leading-tight font-medium tracking-tight sm:text-3xl">
              This page seems to be missing.
            </h1>
            <p className="text-book-ink/85 mt-3.5 text-sm leading-relaxed italic">
              Someone may have torn it out, or it was never written...
            </p>
            <Link
              href={paths.home.url}
              className="bg-book-cover text-book-gold border-book-gold/40 hover:border-book-gold focus-visible:outline-book-accent mt-7 inline-flex items-center gap-2.5 rounded-md border px-4 py-2.5 text-sm font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2"
            >
              <ArrowLeft aria-hidden="true" className="size-4 shrink-0" />
              Return to the book
            </Link>
            <Link
              href={paths.workspaces.url}
              className="focus-visible:outline-book-accent mt-4 text-sm underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-2"
            >
              Go to your workspaces
            </Link>
          </div>
          <span aria-hidden="true" className="text-book-ink/85 text-xs tracking-widest">
            403
          </span>
        </div>

        {/* Page 405, seen behind the torn strip. On phones only its edge shows. */}
        <div
          aria-hidden="true"
          className="bg-book-page relative flex w-21 flex-col rounded-r-md bg-[url('/textures/reviewr-paper.svg')] pt-7 pr-3 pb-4.5 shadow-[inset_34px_0_34px_-20px_rgb(0_0_0/0.35)] sm:w-auto sm:flex-1 sm:px-11 sm:pt-9 sm:pb-5.5"
        >
          <div className="ml-11.5 flex-1 bg-[repeating-linear-gradient(transparent_0_27px,var(--color-book-line)_27px_28px)] opacity-75 sm:ml-11" />
          <span className="text-book-ink/85 mt-3.5 self-end text-xs tracking-widest">405</span>
          <div className="absolute inset-y-0 left-0 w-11 drop-shadow-[2px_1px_2px_rgb(0_0_0/0.35)] sm:w-15.5">
            {/* The paper fibers: a lighter copy of the strip, showing just past its edge */}
            <div
              className="absolute inset-0 translate-x-1 bg-[color-mix(in_oklch,var(--color-book-page),white_55%)] dark:bg-[color-mix(in_oklch,var(--color-book-page),white_28%)]"
              style={{ clipPath: TORN_EDGE }}
            />
            <div
              className="bg-book-page absolute inset-0 bg-linear-to-r from-black/30 to-transparent to-45%"
              style={{ clipPath: TORN_EDGE }}
            />
          </div>
        </div>
      </div>
    </main>
  );
}
