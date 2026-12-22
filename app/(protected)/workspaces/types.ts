import type { Tables } from '@/database.types';

export type WorkspaceWithDocumentCount = Tables<'workspaces'> & {
  document_count: number;
};

/** Refer to supabase > `match_document_chunks` and `sample_document_chunks` RPCs. */
export interface DocumentChunkMatch {
  id: string;
  document_id: string;
  content: string;
  /** Page/slide the chunk starts on; null for DOCX/TXT. */
  page_number: number | null;
  /** Last page/slide of a chunk merged from several pages/slides; null otherwise. */
  page_end: number | null;
  /** Heading path or citation location such as "Chapter > Topic", "Topic A – Topic B", or "Part 2 of 5"; null when the chunk has none. */
  section: string | null;
  file_name: string;
  file_type: Tables<'documents'>['file_type'];
}

// chat
export type ChatMode = Tables<'chat_sessions'>['mode'];
export type ChatMessage = Tables<'chat_messages'> & {
  _status?: 'sending' | 'failed';
  _retryContent?: string; // for failed llm response
  _retryUserMessageId?: string; // persisted user message that the failed response belongs to
  _error?: string;
};
export interface ModeState {
  sessionId: string | null;
  messages: ChatMessage[];
  loaded: boolean;
}

/**
 * One cited chunk in chat_messages.sources and the X-Sources header (chat/lib/format-sources.ts > toSourceRef).
 * page_end and section are omitted when empty (never null).
 * A type alias, not an interface, so a SourceRef[] stays assignable to the Json column type. refer (Json definition - database.types.ts) [`Type` aliases cannot be reopened or declaration-merged; `interface`s can]
 */
export type SourceRef = {
  file_name: string;
  page_number: number | null;
  file_type: Tables<'documents'>['file_type'];
  document_id: string;
  page_end?: number;
  section?: string;
};
