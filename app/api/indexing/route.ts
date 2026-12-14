/**
 * Indexing trigger called by Supabase pg_cron through pg_net (refer: supabase/dev/sql/a3-1-indexing-cron.sql) while
 * unfinished documents exist. Answers right away and starts one indexing run after the response;
 * claim_document_indexing still decides whether it may run (one at a time, at most INDEXING.MAX_RUNS per document).
 */

import { createHash, timingSafeEqual } from 'crypto';
import { after } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service-client';
import { INDEXING, processDocument } from '@/app/(protected)/workspaces/ai/lib/process-document';

function isAuthorized(request: Request): boolean {
  const secret = process.env.INDEXING_CRON_SECRET;
  if (!secret) return false;
  // hashing gives both values the same length, which timingSafeEqual requires
  const expected = createHash('sha256').update(`Bearer ${secret}`).digest();
  const received = createHash('sha256')
    .update(request.headers.get('authorization') ?? '')
    .digest();
  return timingSafeEqual(expected, received);
}

export async function POST(request: Request) {
  if (!isAuthorized(request)) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { data: documents, error } = await createServiceClient()
    .from('documents')
    .select('id, status, resume_after, updated_at')
    .in('status', ['uploaded', 'processing'])
    .order('updated_at', { ascending: true });
  if (error) {
    console.error('Indexing cron could not list documents:', error);
    return Response.json({ error: 'Could not list documents' }, { status: 500 });
  }

  const now = Date.now();
  const staleBefore = now - INDEXING.LEASE_SECONDS * 1_000;
  let documentId: string | null = null;
  for (const d of documents) {
    // ready: status is 'uploaded', and either
    //   - resume_after is null: never paused, just waiting behind another document, or
    //   - resume_after <= now: paused for quota, and the pause time has passed
    const ready =
      d.status === 'uploaded' && (d.resume_after === null || Date.parse(d.resume_after) <= now);
    // interrupted: status is 'processing', but the row hasn't been updated in over 330 s (since staleBefore);
    // a live run can't last that long, so its run was killed (timeout, crash) before saving its final status
    const interrupted = d.status === 'processing' && Date.parse(d.updated_at) < staleBefore;
    if (ready || interrupted) {
      documentId = d.id;
      break;
    }
  }
  if (!documentId) return new Response(null, { status: 204 });

  const id = documentId;
  after(() => processDocument(id));
  return Response.json({ documentId: id }, { status: 202 });
}
