/*
 * The server's authoritative check of an uploaded .md, with hard limits.
 *
 * Phase 1 (prevalidateMarkdown: size, UTF-8, type, page markers, budgets, complexity pre-scan) runs inline: it is
 * linear and never parses. Phase 2 (validateMarkdownSyntax: normalizer fixpoint + raw-HTML check, i.e. micromark
 * parses) runs in a worker thread with a wall-clock limit (scaled by size) and a heap limit, so a shape the pre-scan
 * misses costs at most those limits; a timeout or heap exhaustion is reported as TOO_COMPLEX, never thrown.
 * Concurrent validations in one server instance are capped (each worker may use up to its heap limit).
 *
 * Turbopack does not bundle a node:worker_threads entry: the worker (validate-markdown.worker.mjs) and the modules
 * it imports stay plain .mjs files, started by path from the project root. next.config.ts keeps micromark & co.
 * external (serverExternalPackages) and ships the .mjs files with the upload route (outputFileTracingIncludes).
 * Measured overhead: ~250 ms per validation (worker start).
 *
 * > Manage server-side Markdown validation: run preliminary checks directly,
 * > then check syntax in a worker with time and memory limits.
 * > Allow X (MAX_CONCURRENT) workers at once per server instance; queue the rest.
 */
import 'server-only';
import { Worker } from 'node:worker_threads';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  MARKDOWN_VALIDATION_CODES as V,
  prevalidateMarkdown,
  validationFailure,
  type ValidationFailure,
  type ValidationMeta,
  type ValidationResult,
} from './validate-markdown.mjs';

const MB = 1024 * 1024;
const MS_PER_SECOND = 1_000;

export const VALIDATION_WORKER = Object.freeze({
  /** Wall-clock limit = BASE + PER_MB x markdown MB (worker start-up included: ~0.24 s warm, ~0.48 s cold).
   *  Measured on a loaded desktop: plain parse ~1-2 s per MB (a 3.8 MB one-page DOCX 7.8 s, a 3.9 MB 1,300-page
   *  PDF 3.9 s) + at most ~4 s for the pre-scan's inline-cost budget, so 4 MB gets 25 s (~2x margin); the
   *  Server Action itself may run 300 s. */
  BASE_TIMEOUT_MS: 5_000,
  TIMEOUT_MS_PER_MB: 5_000, // Add 5 seconds per MB of Markdown: 4 MB gets 25 seconds total.
  /** V8 old-generation heap of one worker. A 3.8 MB ONE-page document (parsed in one piece) needs 192-256 MB
   *  (fails at 192, passes at 256 but GC-bound); a 3.9 MB paged PDF passes at 64 MB. */
  MAX_OLD_GENERATION_MB: 512,
  /** Default 4 MB thread stack; the pre-scan caps nesting at MARKDOWN_UPLOAD.MAX_CONTAINER_DEPTH anyway. */
  STACK_SIZE_MB: 4,
  /** Validations running at once per server instance (Fluid compute shares an instance between requests). */
  MAX_CONCURRENT: 2,
});

type ValidationWorkerLimits = typeof VALIDATION_WORKER;

interface ValidationWorkerOptions {
  limits?: ValidationWorkerLimits;
  /** Tests only: another worker entry. */
  workerUrl?: URL;
}

/** The worker entry, by path from the project root (the server's working directory, locally and on Vercel). */
const WORKER_URL = pathToFileURL(
  join(process.cwd(), 'app/(protected)/workspaces/lib/markdown/validate-markdown.worker.mjs')
);
// Worker memory-limit error code; handled as TOO_COMPLEX.
const OUT_OF_MEMORY = 'ERR_WORKER_OUT_OF_MEMORY';

/** Wall-clock limit for the parse phase of `byteLength` bytes of markdown. | calculate the worker's timeout: 5 seconds plus 5 seconds per MB. */
export function validationTimeoutMs(byteLength: number, limits = VALIDATION_WORKER): number {
  return Math.round(limits.BASE_TIMEOUT_MS + (byteLength / MB) * limits.TIMEOUT_MS_PER_MB);
}

/**
 * Full server check: phase 1 inline, phase 2 in a worker thread. Same result shape as validateMarkdown.
 * Run preliminary upload checks, then check Markdown syntax in a timed worker.
 * Return the first validation error, or the checked Markdown and estimates.
 * @param input the uploaded bytes (strict UTF-8 is enforced) or text
 */
export async function validateUploadedMarkdown(
  input: string | Uint8Array,
  meta: ValidationMeta,
  options: ValidationWorkerOptions = {}
): Promise<ValidationResult> {
  const linear = prevalidateMarkdown(input, meta);
  if (!linear.ok) return linear;
  const limits = options.limits ?? VALIDATION_WORKER;
  const timeoutMs = validationTimeoutMs(linear.byteLength, limits);
  const failure = await validateSyntaxInWorker(linear.markdown, { ...options, limits, timeoutMs });
  return failure ?? linear;
}

/**
 * Phase 2 in a worker thread. Resolves null (valid) or a validation failure; TOO_COMPLEX on timeout / heap limit.
 * Rejects only on a server fault (the worker crashed or could not start).
 * @param markdown text that passed prevalidateMarkdown
 */
export async function validateSyntaxInWorker(
  markdown: string,
  {
    timeoutMs,
    limits = VALIDATION_WORKER,
    workerUrl = WORKER_URL,
  }: ValidationWorkerOptions & { timeoutMs: number }
): Promise<ValidationFailure | null> {
  const release = await acquireSlot(limits.MAX_CONCURRENT);
  try {
    return await runWorker(markdown, timeoutMs, limits, workerUrl);
  } finally {
    release();
  }
}

/*
 * Two-way communication with validate-markdown.worker.mjs:
 * 1. Start the worker and register listeners for its reply or errors.
 * 2. Send { markdown }; the worker receives it and runs validateMarkdownSyntax().
 * 3. The worker replies with { failure }; our message listener resolves that value.
 * 4. Stop the worker and clear the timer after an outcome.
 *
 * A null failure means valid; a validation error means rejected.
 * Timeout/memory exhaustion resolves TOO_COMPLEX; unexpected worker faults reject.
 *
 * Input sent: { markdown: "Hello" }
 * Reply received: { failure: null } → runWorker() resolves null, not the Markdown.
 */
function runWorker(
  markdown: string,
  timeoutMs: number,
  limits: ValidationWorkerLimits,
  workerUrl: URL
): Promise<ValidationFailure | null> {
  return new Promise((resolve, reject) => {
    // 1. Start validate-markdown.worker.mjs; listens for { markdown }.
    const worker = new Worker(workerUrl, {
      resourceLimits: {
        maxOldGenerationSizeMb: limits.MAX_OLD_GENERATION_MB,
        stackSizeMb: limits.STACK_SIZE_MB,
      },
    });
    // Finish only once: cancel the timer, stop the worker, and deliver the outcome.
    let settled = false;
    const settle = (finish: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker.terminate().catch(() => {});
      finish();
    };
    // Return TOO_COMPLEX if the worker takes too long to reply.
    const timer = setTimeout(() => {
      const seconds = Math.round(timeoutMs / MS_PER_SECOND);
      settle(() =>
        resolve(
          validationFailure(
            V.TOO_COMPLEX,
            `The converted text took too long to check (over ${seconds} s); it is too complex to process safely.`
          )
        )
      );
    }, timeoutMs);
    // 2. Listen for the worker's (validate-markdown.worker.mjs > message event listener) reply: { failure: null } means the Markdown passed.
    worker.once('message', (message: { failure: ValidationFailure | null }) =>
      settle(() => resolve(message.failure))
    );
    // Handle worker errors: memory exhaustion becomes TOO_COMPLEX; other faults reject.
    worker.once('error', (error: Error & { code?: string }) => {
      if (error?.code === OUT_OF_MEMORY) {
        settle(() =>
          resolve(
            validationFailure(
              V.TOO_COMPLEX,
              'The converted text needs too much memory to check; it is too complex to process safely.'
            )
          )
        );
      } else settle(() => reject(error));
    });
    // Reject if the worker exits without replying; ignore if already settled.
    worker.once('exit', (code: number) =>
      settle(() =>
        reject(new Error(`The validation worker exited (code ${code}) without a result.`))
      )
    );
    // 3. Send { markdown }; the worker checks it and replies to message listener above.
    worker.postMessage({ markdown });
  });
}

// ---------------------------------------------------------------- concurrency cap (per server instance)

// Shared by validations in this server instance: occupied slots and waiting callers.
let running = 0;
const waiting: Array<() => void> = [];

/*
 * Control when the caller may start runWorker().
 * If a slot is free, resolve immediately with the releaseSlot function.
 * Otherwise, leave the Promise pending: the caller pauses at await acquireSlot()
 * and cannot reach runWorker() until releaseSlot() admits it.
 *
 * Example: two slots occupied → third caller waits → one finishes (finally executes) → third starts (releaseSlot > next()).
 */
function acquireSlot(maxConcurrent: number): Promise<() => void> {
  if (running < maxConcurrent) {
    running++;
    return Promise.resolve(releaseSlot);
  }
  return new Promise((resolve) => waiting.push(() => resolve(releaseSlot)));
}

/*
 * Called in the caller's finally block after its worker check finishes or fails.
 * Resolve the oldest waiting caller's Promise so it can proceed to runWorker().
 * If nobody is waiting, decrease running instead.
 *
 * Input: running = 2, one waiting → Output: waiting caller proceeds; running stays 2.
 */
function releaseSlot() {
  const next = waiting.shift();
  if (next) next();
  else running--;
}
