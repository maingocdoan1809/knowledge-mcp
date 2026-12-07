import type {
  AppSettings,
  CategoryItem,
  GraphData,
  ImportanceLevel,
  KnowledgeItem,
  KnowledgeLink,
  KnowledgeSearchResult,
  McpLogEntry,
  RelationType,
  SourceAgent
} from './types.js';

export type MaybePromise<T> = T | Promise<T>;

export interface ExportSnapshot {
  categories: CategoryItem[];
  knowledge: KnowledgeItem[];
  links: KnowledgeLink[];
  settings: Partial<AppSettings>;
}

export interface IKnowledgeStore {
  readonly dbPath: string;
  init?(): Promise<void>;
  close(): MaybePromise<void>;

  // Settings
  getSettings(): MaybePromise<AppSettings>;
  updateSettings(partial: Partial<AppSettings>): MaybePromise<AppSettings>;

  // Categories
  listCategories(): MaybePromise<CategoryItem[]>;
  createCategory(input: {
    name: string;
    display_name?: string;
    description?: string;
    color_token?: string;
  }): MaybePromise<CategoryItem>;
  updateCategory(
    id: string,
    patch: Partial<{ name: string; display_name: string; description: string; color_token: string }>
  ): MaybePromise<CategoryItem | null>;
  deleteCategory(id: string): MaybePromise<boolean>;

  // Knowledge CRUD & Search
  createKnowledge(input: {
    title: string;
    summary: string;
    content: string;
    category: string;
    project?: string;
    importance: ImportanceLevel;
    tags?: string[];
    source_agent?: SourceAgent;
    source_session?: string | null;
    related_ids?: Array<{ target_id: string; relation?: RelationType; strength?: number; note?: string }>;
  }): Promise<KnowledgeItem>;
  getKnowledge(id: string): MaybePromise<KnowledgeItem | null>;
  updateKnowledge(
    id: string,
    patch: Partial<{
      title: string;
      summary: string;
      content: string;
      category: string;
      project: string;
      importance: ImportanceLevel;
      tags: string[];
    }>
  ): Promise<KnowledgeItem | null>;
  deleteKnowledge(id: string): Promise<boolean>;
  searchKnowledge(params: {
    query?: string;
    category?: string;
    project?: string;
    importance?: ImportanceLevel;
    source_agent?: SourceAgent;
    limit?: number;
  }): Promise<KnowledgeSearchResult[]>;
  listProjects(): MaybePromise<Array<{ name: string; count: number }>>;

  // Links & Graph
  createLink(input: {
    source_id: string;
    target_id: string;
    relation?: RelationType;
    strength?: number;
    note?: string | null;
  }): MaybePromise<KnowledgeLink>;
  deleteLink(id: string): MaybePromise<boolean>;
  getLinksForNode(nodeId: string): MaybePromise<KnowledgeLink[]>;
  getGraphData(): MaybePromise<GraphData>;

  // Diagnostics & Migration
  testDbConnection(candidate: Partial<AppSettings>): Promise<{ ok: boolean; message: string }>;
  exportSnapshot(): MaybePromise<ExportSnapshot>;
  importSnapshot(snapshot: ExportSnapshot): MaybePromise<{ categories: number; knowledge: number; links: number }>;

  // MCP & Hook Logs
  logEvent(entry: Omit<McpLogEntry, 'id' | 'timestamp'>): MaybePromise<void>;
  listLogs(limit?: number): MaybePromise<McpLogEntry[]>;
  clearLogs(): MaybePromise<void>;
}

export async function migrateDatabase(
  source: IKnowledgeStore,
  target: IKnowledgeStore
): Promise<{ categories: number; knowledge: number; links: number }> {
  if (target.init) await target.init();
  const snapshot = await source.exportSnapshot();
  return target.importSnapshot(snapshot);
}
