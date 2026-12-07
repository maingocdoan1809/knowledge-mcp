export type ImportanceLevel = 'critical' | 'high' | 'medium' | 'low';
export type RelationType = 'relates_to' | 'builds_on' | 'contradicts' | 'supersedes' | 'part_of';
export type SourceAgent = 'claude' | 'codex' | 'copilot' | 'antigravity' | 'manual';
export type CaptureMode = 'ask' | 'auto' | 'off';
export type DbProvider = 'sqlite' | 'postgres' | 'qdrant';
export type EmbeddingProvider = 'none' | 'openai' | 'ollama' | 'custom';

export interface KnowledgeItem {
  id: string;
  title: string;
  summary: string;
  content: string;
  category: string;
  project: string;
  importance: ImportanceLevel;
  tags: string[];
  source_agent: SourceAgent;
  source_session: string | null;
  embedding: number[] | null;
  created_at: string;
  updated_at: string;
}

export interface KnowledgeLink {
  id: string;
  source_id: string;
  target_id: string;
  relation: RelationType;
  strength: number;
  note: string | null;
  created_at: string;
}

export interface CategoryItem {
  id: string;
  name: string;
  display_name: string;
  description: string;
  color_token: string;
  created_at: string;
  count?: number;
}

export interface AppSettings {
  captureMode: CaptureMode;
  minImportance: ImportanceLevel;
  autoLinkOnSave: boolean;
  dbProvider: DbProvider;
  sqlitePath: string;
  postgresUrl: string;
  qdrantUrl: string;
  qdrantCollection: string;
  qdrantApiKey: string;
  embeddingEnabled: boolean;
  embeddingProvider: EmbeddingProvider;
  embeddingEndpoint: string;
  embeddingModel: string;
  embeddingApiKey: string;
  webPort: number;
}

export interface KnowledgeSearchResult extends KnowledgeItem {
  score: number;
  matchType: 'fts' | 'vector' | 'hybrid' | 'filter';
}

export interface GraphData {
  nodes: Array<Omit<KnowledgeItem, 'embedding'> & { linkCount: number }>;
  edges: KnowledgeLink[];
  categories: CategoryItem[];
}

export interface McpLogEntry {
  id: string;
  timestamp: string;
  source: 'mcp' | 'hook' | 'system';
  agent: string;
  tool_name: string;
  status: 'ok' | 'skip' | 'ask' | 'auto' | 'error';
  summary: string;
  duration_ms: number;
}
