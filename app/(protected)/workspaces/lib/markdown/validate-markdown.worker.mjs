// worker_threads entry for the parse phase of the upload check (validateMarkdownSyntax).
// One message in ({ markdown }), one message out ({ failure }: null = valid), then the thread ends. Started and timed
// by validate-in-worker.ts, which terminates it at its wall-clock limit.
// Plain .mjs, relative imports only: started by path and loaded unbundled (see validate-in-worker.ts).
import { parentPort } from 'node:worker_threads';
import { validateMarkdownSyntax } from './validate-markdown.mjs';

parentPort.once('message', ({ markdown }) => {
  /**
   * validateMarkdownSyntax already maps a RangeError (stack overflow) to TOO_COMPLEX;
   * anything else is a server bug and surfaces as the worker's 'error' event | run markdown syntax validation in a separate server thread.
   */
  parentPort.postMessage({ failure: validateMarkdownSyntax(markdown) });
});
