import type { AppSettings } from './types.js';

/**
 * Compute cosine similarity between two equal-length vectors.
 */
export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

/**
 * Generate an embedding vector using the configured provider when enabled.
 * Returns null if embeddings are disabled or provider is 'none'.
 */
export async function generateEmbedding(
  text: string,
  settings: AppSettings
): Promise<number[] | null> {
  if (!settings.embeddingEnabled || settings.embeddingProvider === 'none') {
    return null;
  }

  const trimmed = text.trim();
  if (!trimmed) return null;

  if (settings.embeddingProvider === 'ollama') {
    const base = (settings.embeddingEndpoint || 'http://127.0.0.1:11434').replace(/\/+$/, '');
    const res = await fetch(`${base}/api/embeddings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: settings.embeddingModel || 'nomic-embed-text',
        prompt: trimmed
      })
    });
    if (!res.ok) {
      throw new Error(`Ollama embedding failed (${res.status}): ${await res.text()}`);
    }
    const data = (await res.json()) as { embedding?: number[] };
    return Array.isArray(data.embedding) ? data.embedding : null;
  }

  // OpenAI or OpenAI-compatible custom endpoint
  const base = (settings.embeddingEndpoint || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const url = base.endsWith('/embeddings') ? base : `${base}/embeddings`;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json'
  };
  if (settings.embeddingApiKey) {
    headers['Authorization'] = `Bearer ${settings.embeddingApiKey}`;
  }

  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: settings.embeddingModel || 'text-embedding-3-small',
      input: trimmed
    })
  });
  if (!res.ok) {
    throw new Error(`Embedding API failed (${res.status}): ${await res.text()}`);
  }
  const data = (await res.json()) as { data?: Array<{ embedding?: number[] }> };
  return data.data?.[0]?.embedding ?? null;
}

/**
 * Optional Qdrant vector upsert/search helper when dbProvider === 'qdrant'.
 */
export async function syncToQdrant(
  action: 'upsert' | 'delete' | 'test',
  settings: AppSettings,
  payload?: { id: string; vector: number[]; metadata: Record<string, unknown> }
): Promise<{ ok: boolean; message: string }> {
  const base = (settings.qdrantUrl || 'http://127.0.0.1:6333').replace(/\/+$/, '');
  const collection = settings.qdrantCollection || 'knowledge_mcp';
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (settings.qdrantApiKey) {
    headers['api-key'] = settings.qdrantApiKey;
  }

  try {
    if (action === 'test') {
      const res = await fetch(`${base}/collections`, { headers });
      if (!res.ok) return { ok: false, message: `Qdrant returned ${res.status}` };
      return { ok: true, message: `Connected to Qdrant at ${base}` };
    }
    if (action === 'upsert' && payload) {
      const res = await fetch(`${base}/collections/${encodeURIComponent(collection)}/points?wait=true`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({
          points: [{ id: payload.id, vector: payload.vector, payload: payload.metadata }]
        })
      });
      if (!res.ok) return { ok: false, message: `Qdrant upsert failed (${res.status})` };
      return { ok: true, message: 'Synced to Qdrant' };
    }
    if (action === 'delete' && payload) {
      const res = await fetch(`${base}/collections/${encodeURIComponent(collection)}/points/delete?wait=true`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ points: [payload.id] })
      });
      if (!res.ok) return { ok: false, message: `Qdrant delete failed (${res.status})` };
      return { ok: true, message: 'Deleted from Qdrant' };
    }
    return { ok: true, message: 'No-op' };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
}
