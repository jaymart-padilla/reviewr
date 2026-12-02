'use client';

// Viewer for documents stored as markdown. Rendering a whole 4 MB document in one task froze the page
// (react-markdown: 177 KB 310 ms, 883 KB 1.16 s, 3.9 MB 5.2 s), so the document is cut into segments
// (lib/file-viewer/split-segments.ts: whole pages for PDF/PPTX, heading/block groups for DOCX/TXT) and:
// - the first paint mounts only about initialChars of markdown (from the start, or from the cited page);
// - every other segment is an empty placeholder with an estimated height, mounted when it comes near the
//   viewport (IntersectionObserver), inside startTransition so React renders it in time slices;
// - mounted segments keep content-visibility: auto, so the browser skips layout and paint off screen.
// Mount the view once per document (the dialog keys ViewerBody by doc.id). Known limit: the browser's
// find-in-page only sees mounted segments.
import { memo, startTransition, useEffect, useMemo, useRef, useState } from 'react';
import Markdown from 'react-markdown';
import {
  estimateSegmentHeight,
  findSegmentForPage,
  initialSegmentIndexes,
  splitViewerSegments,
  type ViewerSegment,
} from '@/app/(protected)/workspaces/lib/file-viewer/split-segments';
import {
  createViewerProps,
  segmentClobberPrefix,
} from '@/app/(protected)/workspaces/lib/file-viewer/viewer-props';
import { cn } from '@/lib/utils';
import type { DocumentType } from '@/app/(protected)/workspaces/constants';

const MARKDOWN_VIEW = {
  /** Placeholders start mounting this far outside the visible area (IntersectionObserver rootMargin). */
  mountAheadMargin: '200% 0px',
  /** Page divider ids are '<prefix>N' (scroll target for a cited page). */
  pageIdPrefix: 'md-page-',
  /** Segment wrappers carry their index in data-segment. */
  segmentSelector: '[data-segment]',
} as const;

// Classes emitted by the viewer plugins (page dividers, wide tables, image alt text, inert raw HTML).
const ARTICLE_CLASSES = cn(
  'prose prose-sm dark:prose-invert mx-auto max-w-3xl px-6 py-4',
  '[&_.page-marker]:text-muted-foreground [&_.page-marker]:my-6 [&_.page-marker]:border-t [&_.page-marker]:pt-2 [&_.page-marker]:text-xs',
  '[&_.md-table-wrap]:overflow-x-auto',
  '[&_.md-image-alt]:text-muted-foreground [&_.md-image-alt]:italic',
  '[&_.md-raw-html]:font-mono [&_.md-raw-html]:text-xs [&_.md-raw-html]:whitespace-pre-wrap'
);

const SegmentMarkdown = memo(function SegmentMarkdown({
  segment,
  fileType,
}: {
  segment: ViewerSegment;
  fileType: DocumentType;
}) {
  const viewerProps = useMemo(
    () =>
      createViewerProps({
        fileType,
        clobberPrefix: segmentClobberPrefix(segment), // unique footnote ids per segment
        pageMarkerOptions: { idPrefix: MARKDOWN_VIEW.pageIdPrefix },
      }),
    [segment, fileType]
  );
  return <Markdown {...viewerProps}>{segment.markdown}</Markdown>;
});

export function MarkdownDocumentView({
  markdown,
  fileType,
  initialPage = null,
}: {
  markdown: string;
  fileType: DocumentType;
  /** Page/slide to open at (e.g. from a citation); the start of the document when null. */
  initialPage?: number | null;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const segments = useMemo(() => splitViewerSegments(markdown, { fileType }), [markdown, fileType]);
  const heights = useMemo(
    () => segments.map((segment) => estimateSegmentHeight(segment)),
    [segments]
  );
  const [mounted, setMounted] = useState(() => {
    const start = initialPage === null ? 0 : findSegmentForPage(segments, initialPage);
    return new Set(initialSegmentIndexes(segments, start));
  });

  // Mount placeholders that come near the viewport (time-sliced: a fast scroll never blocks the page).
  useEffect(() => {
    const root = scrollRef.current;
    if (!root) return;
    const observer = new IntersectionObserver(
      (entries) => {
        const nearby = entries.filter((entry) => entry.isIntersecting).map((entry) => entry.target);
        if (nearby.length === 0) return;
        nearby.forEach((element) => observer.unobserve(element));
        const indexes = nearby.map((element) => Number((element as HTMLElement).dataset.segment));
        startTransition(() => {
          setMounted((previous) =>
            indexes.every((index) => previous.has(index))
              ? previous
              : new Set([...previous, ...indexes])
          );
        });
      },
      { root, rootMargin: MARKDOWN_VIEW.mountAheadMargin }
    );
    root
      .querySelectorAll(MARKDOWN_VIEW.segmentSelector)
      .forEach((element) => observer.observe(element));
    return () => observer.disconnect();
  }, [segments]);

  // Open at the cited page (its segment is part of the first paint). Not scrollIntoView: Firefox and WebKit ignore
  // it inside a content-visibility: auto segment that has not been laid out yet (measured), while reading the rect
  // forces that layout in every engine; this also moves only the viewer's own scroller, never the dialog/page.
  useEffect(() => {
    const scroller = scrollRef.current;
    const marker =
      initialPage === null
        ? null
        : document.getElementById(`${MARKDOWN_VIEW.pageIdPrefix}${initialPage}`);
    if (!scroller || !marker) return;
    scroller.scrollTop += marker.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
  }, [initialPage]);

  return (
    <div ref={scrollRef} className="h-full overflow-auto">
      <article className={ARTICLE_CLASSES}>
        {segments.map((segment, index) => {
          const isMounted = mounted.has(index);
          return (
            <section
              key={segment.key}
              data-segment={index}
              aria-busy={!isMounted}
              // an empty placeholder only reserves its estimated height; content-visibility (which makes the
              // browser track the element's distance to the viewport) is kept for segments with content
              style={
                isMounted
                  ? { contentVisibility: 'auto', containIntrinsicSize: `auto ${heights[index]}px` }
                  : { height: heights[index] }
              }
            >
              {isMounted && <SegmentMarkdown segment={segment} fileType={fileType} />}
            </section>
          );
        })}
      </article>
    </div>
  );
}
