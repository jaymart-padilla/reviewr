import z from 'zod';
import { createClient } from '@/lib/supabase/server';
import { createServiceClient } from '@/lib/supabase/service-client';
import {
  asPgVector,
  embedQuery,
  httpStatusOf,
  isDailyRateLimit,
  isRetryableEmbeddingError,
} from '@/app/(protected)/workspaces/ai/lib/embeddings';
import {
  AI_MODELS,
  DOCUMENT_SAMPLE_CHUNK_LIMIT,
  RECENT_TURN_HISTORY_LIMIT,
  VECTOR_SIMILARITY_SEARCH_MATCH_LIMIT,
  VECTOR_SIMILARITY_SEARCH_MATCH_THRESHOLD,
} from '@/app/(protected)/workspaces/ai/constants';
import { ai } from '@/app/(protected)/workspaces/ai/lib/gemini-client';
import { baseMessageFields, CHAT_MODE_VALUES } from '@/app/(protected)/workspaces/chat/constants';
import {
  buildSourcesPayload,
  formatContextHeader,
} from '@/app/(protected)/workspaces/chat/lib/format-sources';
import { buildSystemPrompt } from '@/app/(protected)/workspaces/lib/build-system-prompt';
import {
  buildReformulateQueryPrompt,
  searchPlanSchema,
} from '@/app/(protected)/workspaces/lib/build-reformulate-query-prompt';
import type { Content } from '@google/genai';
import type { DocumentChunkMatch } from '@/app/(protected)/workspaces/types';

const chatRequestSchema = z.object({
  workspaceId: z.uuid(),
  userMessageId: z.uuid(),
  mode: z.enum(CHAT_MODE_VALUES),
  ...baseMessageFields,
});

/** User-facing messages for failed Gemini calls (raw API errors stay in the server log). */
const CHAT_ERRORS = Object.freeze({
  DAILY_LIMIT:
    'The AI has reached its daily limit. It resets at midnight Pacific Time, try again after that.',
  RATE_LIMIT: 'Too many requests right now. Wait a minute, then retry.',
  BUSY: 'The AI service is busy right now. Retry in a moment.',
  FAILED: 'Something went wrong while answering. Retry in a moment.',
});

/** Put before the passages when a request about whole files got the maximum number of chunks. */
const SAMPLE_NOTE =
  '(These passages are a sample of the requested files, not their full text. If your output format allows prose, tell the user briefly that the result is based on a sample.)';

/** A Gemini model that no longer exists (retired): another model can still answer. */
const MODEL_NOT_FOUND_STATUS = 404;
const RATE_LIMITED_STATUS = 429;

/** Planning normally takes about 1s: a hung request must not hold up the reply. Applies per model, so 20 s at worst. */
const SEARCH_PLAN_TIMEOUT_MS = 10_000;

/** Longest wait for new answer text. Restarts with every chunk, so long answers are never cut off. */
const ANSWER_SILENCE_TIMEOUT_MS = 30_000;

/** request() with `model`, then once with `fallback` when another model could succeed. */
async function withModelFallback<T>(
  model: string,
  fallback: string,
  request: (model: string) => Promise<T>
): Promise<T> {
  try {
    return await request(model);
  } catch (error: unknown) {
    const canFallBack =
      isRetryableEmbeddingError(error) || httpStatusOf(error) === MODEL_NOT_FOUND_STATUS;
    if (!canFallBack) throw error;
    console.warn(`${model} failed, retrying with ${fallback}:`, error);
    return request(fallback);
  }
}

/**
 * Streams the AI's answer piece by piece.
 * The timer restarts with every chunk, so long answers are never cut off.
 * Throws an AbortError if no new chunk arrives within ANSWER_SILENCE_TIMEOUT_MS.
 * Example: yields "Osmosis is", then " the movement of water", then ends (done: true).
 */
async function* streamAnswer(model: string, contents: Content[], systemInstruction: string) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ANSWER_SILENCE_TIMEOUT_MS);
  try {
    const stream = await ai.models.generateContentStream({
      model,
      contents,
      config: { systemInstruction, abortSignal: controller.signal },
    });
    for await (const chunk of stream) {
      timer.refresh();
      if (chunk.text) yield chunk.text;
    }
  } finally {
    clearTimeout(timer);
  }
}

/** A failed embedding/generation call as a JSON error the chat bubble shows. */
function chatErrorResponse(error: unknown): Response {
  if (isDailyRateLimit(error)) {
    return Response.json({ error: CHAT_ERRORS.DAILY_LIMIT }, { status: RATE_LIMITED_STATUS });
  }
  if (httpStatusOf(error) === RATE_LIMITED_STATUS) {
    return Response.json({ error: CHAT_ERRORS.RATE_LIMIT }, { status: RATE_LIMITED_STATUS });
  }
  if (isRetryableEmbeddingError(error)) {
    return Response.json({ error: CHAT_ERRORS.BUSY }, { status: 503 });
  }
  return Response.json({ error: CHAT_ERRORS.FAILED }, { status: 500 });
}

// vectorize user prompt/query > generate context > feed context to llm > stream response | save to db
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  // 1. Validate the request fields and confirm the workspace matches the URL.
  const { id: routeWorkspaceId } = await params;
  const body = await req.json().catch(() => null);
  const parsed = chatRequestSchema.safeParse(body);

  if (!parsed.success) {
    return Response.json(
      {
        error: 'Invalid request',
        issues: z.treeifyError(parsed.error),
      },
      { status: 400 }
    );
  }

  const { workspaceId, sessionId, userMessageId, mode, content } = parsed.data;

  if (workspaceId !== routeWorkspaceId) {
    return Response.json({ error: 'Workspace mismatch' }, { status: 400 });
  }

  // 2. Authenticate the user before accessing workspace or chat data.
  // The service client below bypasses RLS, so ownership is verified first with the user's own session.
  // The README is read from the db (not trusted from the request body).
  const userClient = await createClient();
  const {
    data: { user },
  } = await userClient.auth.getUser();
  if (!user) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  // 3. Verify workspace/session ownership and load saved README instructions and chat mode.
  const [{ data: workspace }, { data: session }] = await Promise.all([
    userClient
      .from('workspaces')
      .select('is_readme_enabled, readme_content')
      .eq('id', workspaceId)
      .eq('user_id', user.id)
      .maybeSingle(),
    userClient
      .from('chat_sessions')
      .select('id, mode')
      .eq('id', sessionId)
      .eq('workspace_id', workspaceId)
      .eq('user_id', user.id)
      .maybeSingle(),
  ]);
  if (!workspace || !session) {
    return Response.json({ error: 'Workspace or chat session not found' }, { status: 404 });
  }

  /**
   * Reject outdated browser requests when their mode differs from the session's saved mode.
   * Example scenario:
   * → The same chat session is open in two tabs.
   * → Tab A changes the session’s mode to quiz.
   * → Tab B still holds the old mode, tutor, and sends a message.
   * → The server detects the mismatch and rejects it.
   */
  if (session.mode !== mode) {
    return Response.json(
      { error: 'Chat mode changed. Reload the page and try again.' },
      { status: 409 }
    );
  }

  // 4. Load the ready documents and recent chat messages (excluding the current user message, in conversation order), then plan the search:
  // a standalone search query, and whether the message is about a topic, whole files or the whole workspace.
  const supabase = createServiceClient();

  const [{ data: history }, { data: readyDocuments }] = await Promise.all([
    supabase
      .from('chat_messages')
      .select('role, content')
      .eq('session_id', sessionId)
      .neq('id', userMessageId)
      .order('created_at', { ascending: false })
      .limit(RECENT_TURN_HISTORY_LIMIT),
    supabase
      .from('documents')
      .select('id, file_name')
      .eq('workspace_id', workspaceId)
      .eq('status', 'ready')
      .order('created_at'),
  ]);
  const recentTurns = (history ?? []).reverse();
  const documents = readyDocuments ?? [];

  let searchQuery = content;
  let wholeDocumentIds: string[] = []; // stays empty for questions about a topic
  let namesFiles = false;

  const historyText = recentTurns
    .map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content}`)
    .join('\n');

  try {
    const response = await withModelFallback(
      AI_MODELS.queryReformulation,
      AI_MODELS.contentGeneration,
      (model) =>
        ai.models.generateContent({
          model,
          contents: [
            {
              role: 'user',
              parts: [{ text: content }],
            },
          ],
          config: {
            systemInstruction: buildReformulateQueryPrompt(
              historyText,
              documents.map((d) => d.file_name)
            ),
            responseMimeType: 'application/json',
            responseJsonSchema: z.toJSONSchema(searchPlanSchema),
            abortSignal: AbortSignal.timeout(SEARCH_PLAN_TIMEOUT_MS),
          },
        })
    );
    const plan = searchPlanSchema.parse(JSON.parse(response.text ?? ''));

    // without history there is nothing to resolve: search with the user's own words
    if (recentTurns.length > 0) searchQuery = plan.query.trim() || content;

    if (plan.scope === 'workspace') {
      wholeDocumentIds = documents.map((d) => d.id);
    } else if (plan.scope === 'files') {
      namesFiles = true;
      wholeDocumentIds = documents
        .filter((_, i) => plan.fileNumbers.includes(i + 1))
        .map((d) => d.id);
    }
  } catch (error: unknown) {
    // the original message still searches the documents, only without the history's context
    console.error(
      `Search planning failed (session ${sessionId}), searching with the original message:`,
      error
    );
  }

  // generated rpc types can't express nullable columns: page_number, page_end and section are null
  // for chunks without them (docx/txt pages, single-page chunks)
  let matches: DocumentChunkMatch[] = [];

  // 5. Whole files or workspace: read chunks spread evenly over them | ref: db functions > `sample_document_chunks`
  if (wholeDocumentIds.length > 0) {
    const { data, error } = await supabase.rpc('sample_document_chunks', {
      match_workspace_id: workspaceId,
      match_document_ids: wholeDocumentIds,
      match_count: DOCUMENT_SAMPLE_CHUNK_LIMIT,
    });
    if (error) throw error;
    matches = data;
  }
  const isSample = matches.length === DOCUMENT_SAMPLE_CHUNK_LIMIT;

  // 6. Topic questions: retrieve the chunks most similar to the search query.
  // Workspace-wide requests rely on sampling for broad coverage of learning materials (ex: "Quiz me on all files").
  // Named-file requests may target specific content, so supplement sampled files with
  // vector search to recover relevant passages that sampling may have skipped (namesFiles && isSample).
  if (wholeDocumentIds.length === 0 || (namesFiles && isSample)) {
    // queries and documents use their own task types (asymmetric retrieval): embedQuery embeds as
    // RETRIEVAL_QUERY, clipped to the model's input limit
    let queryEmbedding: number[];
    try {
      queryEmbedding = await embedQuery(searchQuery);
    } catch (error: unknown) {
      console.error(`Query embedding failed (session ${sessionId}):`, error);
      return chatErrorResponse(error);
    }

    // vector similarity search | ref: db functions > `match_document_chunks`
    const { data, error } = await supabase.rpc('match_document_chunks', {
      query_embedding: asPgVector(queryEmbedding),
      match_workspace_id: workspaceId,
      // the search covers every file: ask for more, so the named files' best chunks are among them
      match_count: isSample ? DOCUMENT_SAMPLE_CHUNK_LIMIT : VECTOR_SIMILARITY_SEARCH_MATCH_LIMIT,
      match_threshold: VECTOR_SIMILARITY_SEARCH_MATCH_THRESHOLD,
    });
    if (error) throw error;

    if (!data) throw new Error('No matches returned');

    if (isSample) {
      // For sampled named files, prepend up to 5 relevant vector matches to the existing sampled chunks, removing duplicates.
      const bestMatches = data
        .filter((m) => wholeDocumentIds.includes(m.document_id))
        .slice(0, VECTOR_SIMILARITY_SEARCH_MATCH_LIMIT);
      const bestIds = bestMatches.map((m) => m.id);
      // best matches first: sources that don't fit the header are dropped from the end
      matches = [...bestMatches, ...matches.filter((m) => !bestIds.includes(m.id))];
    } else {
      // For regular topic questions, use the vector search results directly.
      matches = data;
    }
  }

  // 7. Label each retrieved passage with its source filename and location so the AI
  // can cite it accurately, then build the mode-specific system prompt.
  const passages = matches.map((m) => `${formatContextHeader(m)}\n${m.content}`);
  const context = (isSample ? [SAMPLE_NOTE, ...passages] : passages).join('\n\n');

  const systemPrompt = buildSystemPrompt(
    context,
    mode,
    documents.map((d) => d.file_name),
    {
      isReadmeEnabled: workspace.is_readme_enabled,
      content: workspace.readme_content,
    }
  );

  // 8. Prepare recent conversation turns and the original user message for the answering AI.
  const contents = [
    ...recentTurns.map((m) => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.content }],
    })),
    { role: 'user', parts: [{ text: content }] },
  ];

  // 9. Request a streamed answer using the document context and conversation.
  // stream from the LLM | waits for the first text: HTTP errors (429, 503, ...) and timeouts are thrown here, so the fallback can still switch models
  let answer: {
    first: IteratorResult<string, void>;
    chunks: ReturnType<typeof streamAnswer>;
  };
  try {
    answer = await withModelFallback(
      AI_MODELS.contentGeneration,
      AI_MODELS.queryReformulation,
      async (model) => {
        // Get only the first text: receiving it means the streaming has started, so step 11 can loop through the rest until it's done.
        // If it times out or hits a temporary error before that, withModelFallback tries the second model.
        const chunks = streamAnswer(model, contents, systemPrompt);
        return { first: await chunks.next(), chunks };
      }
    );
  } catch (error: unknown) {
    console.error(`Answer generation failed (session ${sessionId}):`, error);
    return chatErrorResponse(error);
  }

  // 10. Prepare retrieved-source references for citation chips, response headers, and message storage.
  // one entry per document + location (several chunks from the same place would otherwise repeat
  // it), built before the stream starts (for citations); the same list is streamed (ASCII-only
  // JSON, size-capped) and persisted, so live and reloaded citations match
  const { sources, header: sourcesHeader } = buildSourcesPayload(matches);
  const headers = {
    'Content-Type': 'text/plain; charset=utf-8',
    'X-Sources': sourcesHeader,
  };

  // 11. Forward generated text to the browser while collecting the full answer | saves the full answer and sources before stream closes
  const encoder = new TextEncoder();
  let fullText = '';

  // prepare a ReadableStream (to be sent as HTTP response)
  const readable = new ReadableStream({
    async start(controller) {
      try {
        // Send the first text (already received in step 9), then each next one until the answer ends (done: true).
        // If the AI goes silent midway, next() throws and the catch below ends the reply without saving it.
        for (let next = answer.first; !next.done; next = await answer.chunks.next()) {
          fullText += next.value;
          controller.enqueue(encoder.encode(next.value));
        }
      } catch (streamError) {
        console.error(`Chat stream failed (session ${sessionId}):`, streamError);
        controller.error(streamError);
        return;
      }

      // Await the message save before closing the stream; once the response ends, the platform may stop
      // execution before a pending write finishes (and interrupt an unfinished database write), leaving the displayed reply unsaved (nothing like after()/waitUntil keeps it alive here)
      if (fullText.trim()) {
        const { error: insertError } = await supabase.from('chat_messages').insert({
          session_id: sessionId,
          role: 'assistant',
          content: fullText,
          sources,
        });
        if (insertError) {
          console.error(`Failed to save assistant message (session ${sessionId}):`, insertError);
        }
      }
      controller.close();
    },
  });

  return new Response(readable, { headers });
}
