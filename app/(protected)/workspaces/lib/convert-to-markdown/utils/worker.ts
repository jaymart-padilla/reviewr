/**
 * Runs one file's conversion off the browser's main thread; convert-in-worker.ts creates and terminates it.
 *
 * - Imports legacy-polyfills first to install built-ins required by PDF.js.
 * - loadPdfjs: loads PDF.js only for PDFs, using globalThis.pdfjsWorker so its worker code runs
 *   inside this existing Web Worker.
 * - createProgressPoster: limits repeated progress messages while always reporting phase changes.
 * - The message handler receives CONVERT requests, passes file contents and budgets to convertDocument,
 *   and posts RESULT or a serialized ERROR.
 *   RESULT { markdown, pageCount, warnings, tokenEstimate, chunkEstimate } or ERROR { code, message }.
 *
 * Posts READY after registering its handler. Each file gets a separate Worker that is discarded afterward.
 */

import './legacy-polyfills'; // FIRST: builtins pdf.js legacy needs but does not polyfill (Safari/iOS < 27 ...)
import { convertDocument } from '@/app/(protected)/workspaces/lib/convert-to-markdown';
import {
  CONVERSION_PHASES,
  CONVERSION_WORKER,
  importConverterChunk,
  pickBudget,
  serializeConversionError,
  type ConversionPhase,
  type ConversionProgress,
  type ConvertMessage,
  type WorkerMessage,
} from '@/app/(protected)/workspaces/lib/convert-to-markdown/contract';

const { SOURCE, MESSAGE, PROGRESS_MIN_INTERVAL_MS } = CONVERSION_WORKER;

/**
 * CJK text needs pdf.js's CMap files (character tables): binary .bcmap data, not JS, so they can't be imported and
 * the bundler never ships them. postinstall copies them to public/pdfjs/cmaps/, and cMapUrl tells pdf.js where to
 * fetch them. Only CJK PDFs whose fonts aren't embedded (e.g. UniJIS-UCS2-H) need them; other PDFs fetch nothing.
 */
const PDF_CMAPS_PATH = '/pdfjs/cmaps/';

/** pdf.js looks for an already loaded worker module here (its fake-worker mode). */
const pdfjsScope = globalThis as typeof globalThis & { pdfjsWorker?: unknown };

/**
 * pdf.js LEGACY build in explicit fake-worker mode: its worker code runs on THIS thread (we already are off the
 * main thread | fake worker basically means the worker code runs on the same thread as the PDF.js caller). pdf.js's own workerSrc path reads window.location, which throws in a Worker, and only then falls
 * back to the same fake worker; setting globalThis.pdfjsWorker first makes that the intended path.
 */
async function loadPdfjs() {
  pdfjsScope.pdfjsWorker ??= await importConverterChunk(
    () => import('pdfjs-dist/legacy/build/pdf.worker.min.mjs')
  );
  return importConverterChunk(() => import('pdfjs-dist/legacy/build/pdf.mjs'));
}

const post = (message: WorkerMessage) => self.postMessage(message);

/** onProgress for the converters: at most one PROGRESS per phase per interval, phase changes always posted. */
function createProgressPoster() {
  let lastPhase: ConversionPhase | null = null;
  let lastPostedAt = -Infinity;
  return ({ phase, done = null, total = null }: ConversionProgress) => {
    const now = performance.now();
    if (phase === lastPhase && now - lastPostedAt < PROGRESS_MIN_INTERVAL_MS) return;
    lastPhase = phase;
    lastPostedAt = now;
    post({ source: SOURCE, type: MESSAGE.PROGRESS, phase, done, total });
  };
}

self.addEventListener('message', async (event: MessageEvent<ConvertMessage | null>) => {
  const data = event.data;
  if (data?.source !== SOURCE || data.type !== MESSAGE.CONVERT) return;
  const onProgress = createProgressPoster();
  try {
    onProgress({ phase: CONVERSION_PHASES.LOADING });
    const bytes = new Uint8Array(data.buffer);
    const pdfjs = data.fileType === 'pdf' ? await loadPdfjs() : undefined;
    // transferBytes: the buffer was transferred to this Worker and is not used again, so pdf.js may take it uncopied
    const result = await convertDocument(bytes, data.fileType, {
      ...pickBudget(data),
      pdfjs,
      // pdf.js fetches CMaps itself and needs an absolute URL; a Worker has no page URL to resolve against
      cMapUrl: new URL(PDF_CMAPS_PATH, self.location.origin).href,
      onProgress,
      transferBytes: true,
    });
    post({ source: SOURCE, type: MESSAGE.RESULT, ...result });
  } catch (error) {
    post({ source: SOURCE, type: MESSAGE.ERROR, ...serializeConversionError(error) });
  }
});

post({ source: SOURCE, type: MESSAGE.READY });
