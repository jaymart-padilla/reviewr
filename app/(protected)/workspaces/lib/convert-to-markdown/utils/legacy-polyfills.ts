/**
 * Adds missing browser features required by the legacy pdf.js build.
 * Import before pdf.js in the conversion worker. Existing features are preserved;
 * the buffer-transfer fallback copies bytes without detaching the source.
 *
 * Runs automatically/immediately when imported (refer: worker.ts), before PDF conversion starts.
 */

/** The DOM typings in use leave out ReadableStream's async iterator, so the detection reads it through this view. */
type AsyncIterableHost = { [Symbol.asyncIterator]?: unknown };

/** Lets pdf.js read stream chunks with for await when the browser lacks support. */
if (
  typeof ReadableStream === 'function' &&
  typeof (ReadableStream.prototype as AsyncIterableHost)[Symbol.asyncIterator] !== 'function'
) {
  const values = function values(this: ReadableStream, { preventCancel = false } = {}) {
    const reader = this.getReader();
    return {
      async next() {
        try {
          const result = await reader.read();
          if (result.done) reader.releaseLock();
          return result;
        } catch (error) {
          reader.releaseLock();
          throw error;
        }
      },
      async return(value?: unknown) {
        if (preventCancel) {
          reader.releaseLock();
        } else {
          const cancelled = reader.cancel(value);
          reader.releaseLock();
          await cancelled;
        }
        return { done: true, value };
      },
      [Symbol.asyncIterator]() {
        return this;
      },
    };
  };
  Object.defineProperty(ReadableStream.prototype, 'values', {
    configurable: true,
    writable: true,
    value: values,
  });
  Object.defineProperty(ReadableStream.prototype, Symbol.asyncIterator, {
    configurable: true,
    writable: true,
    value: values,
  });
}

/** Adds the promise helper pdf.js uses to create pending work and resolve or reject it later. */
if (typeof Promise.withResolvers !== 'function') {
  Object.defineProperty(Promise, 'withResolvers', {
    configurable: true,
    writable: true,
    value: function withResolvers(this: PromiseConstructor) {
      let resolve!: (value: unknown) => void;
      let reject!: (reason?: unknown) => void;
      const promise = new this((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    },
  });
}

/** Adds the buffer-copying fallback pdf.js needs for font export; leaves the source buffer usable. */
if (typeof ArrayBuffer.prototype.transferToFixedLength !== 'function') {
  Object.defineProperty(ArrayBuffer.prototype, 'transferToFixedLength', {
    configurable: true,
    writable: true,
    // Copy instead of transfer: the source is not detached (pdf.js only uses the returned buffer).
    value: function transferToFixedLength(this: ArrayBuffer, newLength = this.byteLength) {
      const out = new ArrayBuffer(newLength);
      new Uint8Array(out).set(new Uint8Array(this, 0, Math.min(newLength, this.byteLength)));
      return out;
    },
  });
}

export {};
