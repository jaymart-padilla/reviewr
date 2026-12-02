/**
 * Page-side controller for converting one file through a fresh worker.ts instance.
 *
 * Workflow (manages a conversion Worker’s lifetime from the browser page):
 * → File → size check → read contents → start Worker
 * → READY → send CONVERT → receive PROGRESS → receive RESULT
 * → terminate Worker → return result
 *
 * - convertInWorker / readFile: checks cancellation and source size before reading the file.
 * - startWorker: creates a module Worker; conversion waits for READY before transferring the file buffer.
 * - Message handlers forward progress and return results or conversion errors.
 * - Startup, inactivity, and overall timers detect stalled work; progress resets the inactivity timer.
 * - finish: clears timers, removes the abort listener, and terminates the Worker on completion or failure.
 *
 * Contains no converter code. Callers should process files sequentially because each conversion holds
 * a whole file in memory; this function does not enforce that sequencing.
 * UI rule: convert and upload ONE file at a time (each Worker holds a whole file in memory).
 */

import type { UploadFileType } from '@/app/(protected)/workspaces/lib/markdown/validate-markdown.mjs';
import {
  CONVERSION_ERROR_CODES as CODES,
  CONVERSION_MESSAGES as MSG,
  CONVERSION_WORKER,
  ConversionError,
  assertSourceSize,
  pickBudget,
  type ConversionBudget,
  type ConversionErrorCode,
  type ConversionResult,
  type ConvertMessage,
  type WorkerMessage,
  type WorkerProgress,
} from '@/app/(protected)/workspaces/lib/convert-to-markdown/contract';

const { SOURCE, MESSAGE, READY_TIMEOUT_MS, INACTIVITY_TIMEOUT_MS, MAX_CONVERSION_MS } =
  CONVERSION_WORKER;

/** Budget fields absent = no check (as on the server). */
export interface ConvertInWorkerOptions extends ConversionBudget {
  fileType: UploadFileType;
  signal?: AbortSignal;
  onProgress?: (progress: WorkerProgress) => void;
}

/**
 * Converts a file to validated Markdown in a Web Worker, reporting progress and supporting cancellation.
 * Returns Markdown, estimates, page count, and warnings; terminates the Worker after success or failure.
 */
export async function convertInWorker(
  file: Blob,
  { fileType, signal, onProgress, ...budgetOptions }: ConvertInWorkerOptions
): Promise<ConversionResult> {
  const budget = pickBudget(budgetOptions);
  signal?.throwIfAborted();
  assertSourceSize(file.size, fileType);
  const buffer = await readFile(file);
  signal?.throwIfAborted();
  const worker = startWorker();
  return new Promise((resolve, reject) => {
    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    let settled = false;
    const finish = (error: unknown, result?: ConversionResult) => {
      if (settled) return;
      settled = true;
      timers.forEach(clearTimeout);
      signal?.removeEventListener('abort', onAbort);
      worker.terminate();
      if (error) reject(error);
      else resolve(result as ConversionResult);
    };
    const failWith = (code: ConversionErrorCode, message: string) => () =>
      finish(new ConversionError(code, message));
    const restartTimer = (name: string, ms: number, onTimeout: () => void) => {
      clearTimeout(timers.get(name));
      timers.set(name, setTimeout(onTimeout, ms));
    };
    const onAbort = () => finish(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    signal?.addEventListener('abort', onAbort, { once: true });

    restartTimer('ready', READY_TIMEOUT_MS, failWith(CODES.WORKER_UNAVAILABLE, MSG.RELOAD));
    worker.addEventListener('error', (event) => {
      event.preventDefault();
      finish(new ConversionError(CODES.WORKER_UNAVAILABLE, MSG.CRASHED));
    });
    worker.addEventListener('messageerror', failWith(CODES.WORKER_UNAVAILABLE, MSG.CRASHED));
    worker.addEventListener('message', ({ data }: MessageEvent<WorkerMessage | null>) => {
      if (settled || data?.source !== SOURCE) return;
      if (data.type === MESSAGE.READY) {
        clearTimeout(timers.get('ready'));
        restartTimer('total', MAX_CONVERSION_MS, failWith(CODES.TIMEOUT, MSG.TOO_SLOW));
        restartTimer('idle', INACTIVITY_TIMEOUT_MS, failWith(CODES.TIMEOUT, MSG.INACTIVE));
        const message: ConvertMessage = {
          source: SOURCE,
          type: MESSAGE.CONVERT,
          fileType,
          buffer,
          ...budget,
        };
        worker.postMessage(message, [buffer]);
      } else if (data.type === MESSAGE.PROGRESS) {
        restartTimer('idle', INACTIVITY_TIMEOUT_MS, failWith(CODES.TIMEOUT, MSG.INACTIVE));
        onProgress?.({ phase: data.phase, done: data.done, total: data.total });
      } else if (data.type === MESSAGE.RESULT) {
        const { source: _source, type: _type, ...result } = data;
        finish(null, result);
      } else if (data.type === MESSAGE.ERROR) {
        finish(new ConversionError(data.code, data.message));
      }
    });
  });
}

/** A synchronous throw here (no module Workers before Firefox 114, CSP worker-src, no Worker at all) is typed. */
function startWorker(): Worker {
  try {
    return new Worker(new URL('./utils/worker.ts', import.meta.url), { type: 'module' });
  } catch (error) {
    throw new ConversionError(CODES.WORKER_UNAVAILABLE, MSG.UNSUPPORTED_BROWSER, { cause: error });
  }
}

async function readFile(file: Blob): Promise<ArrayBuffer> {
  try {
    return await file.arrayBuffer();
  } catch (error) {
    throw new ConversionError(CODES.FILE_UNREADABLE, MSG.UNREADABLE, { cause: error });
  }
}
