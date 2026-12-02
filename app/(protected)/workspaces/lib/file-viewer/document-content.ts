/**
 * Loads saved Markdown for the document viewer and caches up to X (MAX_CACHED_DOCUMENTS) documents in memory.
 *
 * - fetchDocument: requests an ownership-checked signed URL and downloads Markdown.
 * - peekDocument: returns completed cached content immediately, without starting a download.
 * - loadDocument: shares ongoing/completed downloads, retries after failures, and evicts oldest entries.
 * - keyOf / evictDocument: identify entries by document ID and storage path, and clear deleted documents.
 *
 * The server verifies which storage object may be opened. This file loads content; rendering happens elsewhere.
 */
import { getWorkspaceDocumentUrl } from '@/app/(protected)/workspaces/lib/file-viewer/utils/get-workspace-document-url';
import type { LoadedWorkspaceDocument } from '@/app/(protected)/workspaces/constants';
import type { Tables } from '@/database.types';

const MAX_CACHED_DOCUMENTS = 8;

async function fetchDocument(doc: Tables<'documents'>): Promise<LoadedWorkspaceDocument> {
  const signed = await getWorkspaceDocumentUrl(doc.id);
  if (!signed.success) throw new Error(signed.error);

  const res = await fetch(signed.url);
  if (!res.ok) throw new Error(`Could not load the file (${res.status}).`);

  // the stored markdown is already size-capped and validated by the upload action (never truncated here)
  return { kind: 'markdown', markdown: await res.text(), fileType: doc.file_type };
}

/* ------------------------------ cache ------------------------------ */

type Entry = { promise: Promise<LoadedWorkspaceDocument>; value?: LoadedWorkspaceDocument };

// Map keeps insertion order, so the first key is always the least recently used.
const cache = new Map<string, Entry>();

// storage_path is part of the key so a replaced file never serves stale content.
const keyOf = (doc: Tables<'documents'>) => `${doc.id}:${doc.storage_path}`;

/** Returns already-loaded content synchronously (no spinner on reopen), or undefined. */
export function peekDocument(doc: Tables<'documents'>): LoadedWorkspaceDocument | undefined {
  return cache.get(keyOf(doc))?.value;
}

/**
 * Loads a document once. Reopening, React strict-mode double effects, and concurrent
 * callers all share the same promise: one server action call, one download.
 */
export function loadDocument(doc: Tables<'documents'>): Promise<LoadedWorkspaceDocument> {
  const key = keyOf(doc);

  // Move cache hits to the end so exceeding the cache limit evicts the least recently used document.
  const hit = cache.get(key);
  if (hit) {
    cache.delete(key); // re-insert to mark as most recently used
    cache.set(key, hit);
    return hit.promise;
  }

  const entry: Entry = { promise: fetchDocument(doc) };
  cache.set(key, entry);

  entry.promise.then(
    (value) => {
      if (cache.get(key) === entry) entry.value = value;
    },
    () => {
      // Never cache failures, so the next open retries.
      if (cache.get(key) === entry) cache.delete(key);
    }
  );

  while (cache.size > MAX_CACHED_DOCUMENTS) {
    cache.delete(cache.keys().next().value as string);
  }

  return entry.promise;
}

/** Call after deleting a document so its content is freed. */
export function evictDocument(documentId: string) {
  for (const key of Array.from(cache.keys())) {
    if (key.startsWith(`${documentId}:`)) cache.delete(key);
  }
}
