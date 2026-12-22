// Each model's limits (rate limits, input size, embedding behaviour) live in AI_MODEL_LIMITS | refer: app\(protected)\workspaces\ai\model-limits.ts | for limits - refer: https://aistudio.google.com/rate-limit
const AI_MODELS = {
  embedding: 'gemini-embedding-001',
  contentGeneration: 'gemini-3.5-flash-lite',
  // queryReformulation: 'gemini-3.5-flash',
  // contentGeneration: 'gemini-3.1-flash-lite',
  queryReformulation: 'gemini-3.1-flash-lite',
  // contentGeneration and queryReformulation are each other's fallback | refer: chat route > withModelFallback
} as const;

const VECTOR_SIMILARITY_SEARCH_MATCH_LIMIT = 5;
// user queries now use RETRIEVAL_QUERY, while chunks use RETRIEVAL_DOCUMENT. | resulting in a lower similarity scores - query mode ↔ document mode
// similarity score on avg: relevant query ≈ 0.78 | unrelated ≈ 0.47
const VECTOR_SIMILARITY_SEARCH_MATCH_THRESHOLD = 0.6;

// max chunks for requests about whole files or the whole workspace (e.g., "make an exam from all my files"), shared by the files
// 60 x 960 chunkTokens = 57,600 of the 250,000 generation TPM that all users share
const DOCUMENT_SAMPLE_CHUNK_LIMIT = 60;

// last N messages | max number of recent messages included as conversation context
const RECENT_TURN_HISTORY_LIMIT = 8;

export {
  VECTOR_SIMILARITY_SEARCH_MATCH_LIMIT,
  VECTOR_SIMILARITY_SEARCH_MATCH_THRESHOLD,
  DOCUMENT_SAMPLE_CHUNK_LIMIT,
  RECENT_TURN_HISTORY_LIMIT,
  AI_MODELS,
};
