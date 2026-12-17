import { parseCompleteLines } from '@/app/(protected)/workspaces/chat/lib/parse-structured';
import { parseSourcesHeader } from '@/app/(protected)/workspaces/chat/lib/format-sources';
import {
  isStructuredMode,
  type StructuredLine,
} from '@/app/(protected)/workspaces/chat/lib/structured-schemas';
import { paths } from '@/lib/paths';
import type { Tables } from '@/database.types';
import type { ChatMode, SourceRef } from '@/app/(protected)/workspaces/types';

/** Shown in the failed reply bubble when the server sent no message, or the stream broke mid-answer. */
const REPLY_ERRORS = Object.freeze({
  FAILED: 'Could not get a response.',
  INTERRUPTED: 'The answer was cut off. Retry.',
});

async function streamAssistantReply({
  workspace,
  sessionId,
  userMessageId,
  mode,
  message,
  onToken,
  onItem,
}: {
  workspace: Tables<'workspaces'>;
  sessionId: string;
  userMessageId: string;
  mode: ChatMode;
  message: string;
  onToken: (chunk: string) => void;
  onItem?: (item: StructuredLine) => void;
}): Promise<{ fullText: string; sources: SourceRef[] }> {
  const { id: workspaceId } = workspace;
  const res = await fetch(`/api${paths.workspaces.url}/${workspaceId}/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      workspaceId,
      sessionId,
      userMessageId,
      mode,
      content: message,
    }),
  });

  if (!res.ok || !res.body) {
    const body: unknown = await res.json().catch(() => null);
    const message = (body as { error?: unknown } | null)?.error;
    throw new Error(typeof message === 'string' ? message : REPLY_ERRORS.FAILED);
  }

  // if the source header cannot be read, display the answer without source chips (use empty sources list []) instead of failing the reply.
  const sources = parseSourcesHeader(res.headers.get('X-Sources'));

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let fullText = '';
  let buffer = '';
  const structured = isStructuredMode(mode);

  while (true) {
    const { done, value } = await reader.read().catch(() => {
      // the connection dropped mid-answer: a plain message instead of the browser's raw error
      throw new Error(REPLY_ERRORS.INTERRUPTED);
    });
    if (done) break;
    const chunk = decoder.decode(value, { stream: true });
    fullText += chunk;

    if (structured) {
      buffer += chunk;
      const { items, remainder } = parseCompleteLines(buffer);
      buffer = remainder;
      items.forEach((item) => onItem?.(item));
    } else {
      onToken(chunk); // unchanged path for tutor/summary
    }
  }

  return { fullText, sources };
}

export { streamAssistantReply };
