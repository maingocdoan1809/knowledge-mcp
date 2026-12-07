import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Pool } from 'pg';
import type { ExportSnapshot, IKnowledgeStore } from './repository.js';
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
import { cosineSimilarity, generateEmbedding, syncToQdrant } from './vector.js';

const DEFAULT_DATA_DIR = path.join(os.homedir(), '.knowledge-mcp');
const DEFAULT_DB_PATH = path.join(DEFAULT_DATA_DIR, 'knowledge.db');

export const DEFAULT_SETTINGS: AppSettings = {
  captureMode: 'ask',
  minImportance: 'high',
  autoLinkOnSave: true,
  dbProvider: 'sqlite',
  sqlitePath: DEFAULT_DB_PATH,
  postgresUrl: '',
  qdrantUrl: 'http://127.0.0.1:6333',
  qdrantCollection: 'knowledge_mcp',
  qdrantApiKey: '',
  embeddingEnabled: false,
  embeddingProvider: 'none',
  embeddingEndpoint: 'https://api.openai.com/v1',
  embeddingModel: 'text-embedding-3-small',
  embeddingApiKey: '',
  webPort: 3777
};

function toDisplayName(slug: string): string {
  return slug
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

function slugifyCategory(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\p{L}]+/gu, '-')
    .replace(/^-+|-+$/g, '');
}

const DEFAULT_CATEGORIES: Array<{
  name: string;
  display_name: string;
  description: string;
  color_token: string;
}> = [
  { name: 'architecture', display_name: 'Architecture', description: 'System architecture & structural decisions', color_token: 'primary' },
  { name: 'decision', display_name: 'Decision', description: 'Key technical or product trade-offs', color_token: 'accent' },
  { name: 'bugfix', display_name: 'Bug Fix', description: 'Root causes & non-obvious bug resolutions', color_token: 'danger' },
  { name: 'pattern', display_name: 'Reusable Pattern', description: 'Reusable patterns, conventions, idioms', color_token: 'success' },
  { name: 'workflow', display_name: 'Workflow', description: 'Build, deploy, CI/CD, and dev workflows', color_token: 'warning' },
  { name: 'domain', display_name: 'Domain Rule', description: 'Business rules & domain invariants', color_token: 'accent' },
  { name: 'tooling', display_name: 'Tooling', description: 'MCP, CLI, IDE, and environment setup', color_token: 'muted' }
];

const IMPORTANCE_RANK: Record<ImportanceLevel, number> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1
};

export function importanceMeetsThreshold(
  level: ImportanceLevel,
  threshold: ImportanceLevel
): boolean {
  return IMPORTANCE_RANK[level] >= IMPORTANCE_RANK[threshold];
}

export class KnowledgeStore implements IKnowledgeStore {
  private db: DatabaseSync;
  public readonly dbPath: string;

  constructor(customPath?: string) {
    this.dbPath = customPath || process.env.KNOWLEDGE_MCP_DB_PATH || DEFAULT_DB_PATH;
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS categories (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL DEFAULT '',
        description TEXT NOT NULL DEFAULT '',
        color_token TEXT NOT NULL DEFAULT 'accent',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS knowledge (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        content TEXT NOT NULL,
        category TEXT NOT NULL,
        project TEXT NOT NULL DEFAULT 'general',
        importance TEXT NOT NULL CHECK (importance IN ('critical','high','medium','low')),
        tags TEXT NOT NULL DEFAULT '[]',
        source_agent TEXT NOT NULL DEFAULT 'manual',
        source_session TEXT,
        embedding TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS links (
        id TEXT PRIMARY KEY,
        source_id TEXT NOT NULL REFERENCES knowledge(id) ON DELETE CASCADE,
        target_id TEXT NOT NULL REFERENCES knowledge(id) ON DELETE CASCADE,
        relation TEXT NOT NULL CHECK (relation IN ('relates_to','builds_on','contradicts','supersedes','part_of')),
        strength REAL NOT NULL DEFAULT 0.7,
        note TEXT,
        created_at TEXT NOT NULL,
        UNIQUE(source_id, target_id, relation)
      );

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS mcp_logs (
        id TEXT PRIMARY KEY,
        timestamp TEXT NOT NULL,
        source TEXT NOT NULL,
        agent TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        status TEXT NOT NULL,
        summary TEXT NOT NULL,
        duration_ms INTEGER NOT NULL DEFAULT 0
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_fts USING fts5(
        id UNINDEXED,
        title,
        summary,
        content,
        tags,
        category
      );
    `);

    // Safe migration for existing DBs without display_name / project
    const cols = this.db.prepare('PRAGMA table_info(categories)').all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'display_name')) {
      this.db.exec("ALTER TABLE categories ADD COLUMN display_name TEXT NOT NULL DEFAULT ''");
    }
    const kCols = this.db.prepare('PRAGMA table_info(knowledge)').all() as Array<{ name: string }>;
    if (!kCols.some((c) => c.name === 'project')) {
      this.db.exec("ALTER TABLE knowledge ADD COLUMN project TEXT NOT NULL DEFAULT 'general'");
    }

    const now = new Date().toISOString();
    const catCount = this.db.prepare('SELECT COUNT(*) as c FROM categories').get() as { c: number };
    if (catCount.c === 0) {
      const insertCat = this.db.prepare(
        'INSERT INTO categories (id, name, display_name, description, color_token, created_at) VALUES (?, ?, ?, ?, ?, ?)'
      );
      for (const cat of DEFAULT_CATEGORIES) {
        insertCat.run(randomUUID(), cat.name, cat.display_name, cat.description, cat.color_token, now);
      }
    } else {
      const defaultDisplay = new Map(DEFAULT_CATEGORIES.map((c) => [c.name, c.display_name]));
      const emptyRows = this.db
        .prepare("SELECT id, name FROM categories WHERE display_name = '' OR display_name IS NULL")
        .all() as Array<{ id: string; name: string }>;
      const upd = this.db.prepare('UPDATE categories SET display_name = ? WHERE id = ?');
      for (const r of emptyRows) {
        upd.run(defaultDisplay.get(r.name) ?? toDisplayName(r.name), r.id);
      }
    }

    const insertSetting = this.db.prepare(
      'INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)'
    );
    for (const [key, val] of Object.entries(DEFAULT_SETTINGS)) {
      insertSetting.run(key, JSON.stringify(val));
    }
  }

  close(): void {
    this.db.close();
  }

  // ---------------- Settings ----------------

  getSettings(): AppSettings {
    const rows = this.db.prepare('SELECT key, value FROM settings').all() as Array<{
      key: string;
      value: string;
    }>;
    const result: Record<string, unknown> = { ...DEFAULT_SETTINGS };
    for (const row of rows) {
      try {
        result[row.key] = JSON.parse(row.value);
      } catch {
        result[row.key] = row.value;
      }
    }
    return result as unknown as AppSettings;
  }

  updateSettings(partial: Partial<AppSettings>): AppSettings {
    const upsert = this.db.prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    );
    for (const [key, val] of Object.entries(partial)) {
      if (val !== undefined && key in DEFAULT_SETTINGS) {
        upsert.run(key, JSON.stringify(val));
      }
    }
    return this.getSettings();
  }

  // ---------------- Categories ----------------

  listCategories(): CategoryItem[] {
    const rows = this.db
      .prepare(
        `SELECT c.*, COUNT(k.id) as count
         FROM categories c
         LEFT JOIN knowledge k ON k.category = c.name
         GROUP BY c.id
         ORDER BY COALESCE(NULLIF(c.display_name, ''), c.name) ASC`
      )
      .all() as unknown as CategoryItem[];
    return rows.map((r) => ({
      ...r,
      display_name: r.display_name || toDisplayName(r.name)
    }));
  }

  createCategory(input: {
    name: string;
    display_name?: string;
    description?: string;
    color_token?: string;
  }): CategoryItem {
    const id = randomUUID();
    const now = new Date().toISOString();
    const rawDisplay = (input.display_name || input.name).trim();
    const name = slugifyCategory(input.name) || slugifyCategory(rawDisplay) || 'general';
    const display_name = rawDisplay || toDisplayName(name);
    this.db
      .prepare(
        'INSERT INTO categories (id, name, display_name, description, color_token, created_at) VALUES (?, ?, ?, ?, ?, ?)'
      )
      .run(id, name, display_name, input.description?.trim() ?? '', input.color_token ?? 'accent', now);
    return {
      id,
      name,
      display_name,
      description: input.description?.trim() ?? '',
      color_token: input.color_token ?? 'accent',
      created_at: now,
      count: 0
    };
  }

  deleteCategory(id: string): boolean {
    const res = this.db.prepare('DELETE FROM categories WHERE id = ?').run(id);
    return res.changes > 0;
  }

  updateCategory(
    id: string,
    patch: Partial<{ name: string; display_name: string; description: string; color_token: string }>
  ): CategoryItem | null {
    const existing = this.db
      .prepare('SELECT * FROM categories WHERE id = ?')
      .get(id) as CategoryItem | undefined;
    if (!existing) return null;

    const nextDisplay =
      patch.display_name !== undefined && patch.display_name.trim()
        ? patch.display_name.trim()
        : existing.display_name || toDisplayName(existing.name);
    const nextName =
      patch.name !== undefined && patch.name.trim()
        ? slugifyCategory(patch.name)
        : patch.display_name !== undefined && patch.display_name.trim()
          ? slugifyCategory(patch.display_name)
          : existing.name;
    const nextDesc =
      patch.description !== undefined ? patch.description.trim() : existing.description;
    const nextColor =
      patch.color_token !== undefined ? patch.color_token : existing.color_token;

    this.db
      .prepare(
        'UPDATE categories SET name = ?, display_name = ?, description = ?, color_token = ? WHERE id = ?'
      )
      .run(nextName, nextDisplay, nextDesc, nextColor, id);

    if (nextName !== existing.name) {
      this.db
        .prepare('UPDATE knowledge SET category = ? WHERE category = ?')
        .run(nextName, existing.name);
      this.db
        .prepare('UPDATE knowledge_fts SET category = ? WHERE category = ?')
        .run(nextName, existing.name);
    }

    const updated = this.listCategories().find((c) => c.id === id);
    return (
      updated ?? {
        ...existing,
        name: nextName,
        display_name: nextDisplay,
        description: nextDesc,
        color_token: nextColor
      }
    );
  }

  private ensureCategoryExists(name: string): void {
    const normalized = name.trim().toLowerCase() || 'architecture';
    const existing = this.db
      .prepare('SELECT id FROM categories WHERE name = ?')
      .get(normalized) as { id: string } | undefined;
    if (!existing) {
      this.createCategory({ name: normalized, description: 'Auto-created category', color_token: 'accent' });
    }
  }

  // ---------------- Knowledge CRUD ----------------

  private rowToKnowledge(row: Record<string, unknown>): KnowledgeItem {
    let tags: string[] = [];
    try {
      tags = JSON.parse(String(row.tags || '[]'));
    } catch {
      tags = [];
    }
    let embedding: number[] | null = null;
    if (row.embedding) {
      try {
        embedding = JSON.parse(String(row.embedding));
      } catch {
        embedding = null;
      }
    }
    return {
      id: String(row.id),
      title: String(row.title),
      summary: String(row.summary),
      content: String(row.content),
      category: String(row.category),
      project: row.project ? String(row.project) : 'general',
      importance: row.importance as ImportanceLevel,
      tags,
      source_agent: (row.source_agent as SourceAgent) || 'manual',
      source_session: row.source_session ? String(row.source_session) : null,
      embedding,
      created_at: String(row.created_at),
      updated_at: String(row.updated_at)
    };
  }

  private syncFts(item: KnowledgeItem): void {
    this.db.prepare('DELETE FROM knowledge_fts WHERE id = ?').run(item.id);
    this.db
      .prepare(
        'INSERT INTO knowledge_fts (id, title, summary, content, tags, category) VALUES (?, ?, ?, ?, ?, ?)'
      )
      .run(item.id, item.title, item.summary, item.content, item.tags.join(' '), item.category);
  }

  async createKnowledge(input: {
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
  }): Promise<KnowledgeItem> {
    const id = randomUUID();
    const now = new Date().toISOString();
    const category = input.category.trim().toLowerCase() || 'architecture';
    const project = (input.project || 'general').trim() || 'general';
    this.ensureCategoryExists(category);

    const tags = Array.from(new Set((input.tags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean)));
    const settings = this.getSettings();

    let embedding: number[] | null = null;
    if (settings.embeddingEnabled && settings.embeddingProvider !== 'none') {
      try {
        embedding = await generateEmbedding(
          `${input.title}\n${input.summary}\n${input.content}\n${tags.join(', ')}`,
          settings
        );
      } catch {
        embedding = null;
      }
    }

    const item: KnowledgeItem = {
      id,
      title: input.title.trim(),
      summary: input.summary.trim(),
      content: input.content.trim(),
      category,
      project,
      importance: input.importance,
      tags,
      source_agent: input.source_agent ?? 'manual',
      source_session: input.source_session ?? null,
      embedding,
      created_at: now,
      updated_at: now
    };

    this.db
      .prepare(
        `INSERT INTO knowledge
         (id, title, summary, content, category, project, importance, tags, source_agent, source_session, embedding, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        item.id,
        item.title,
        item.summary,
        item.content,
        item.category,
        item.project,
        item.importance,
        JSON.stringify(item.tags),
        item.source_agent,
        item.source_session,
        item.embedding ? JSON.stringify(item.embedding) : null,
        item.created_at,
        item.updated_at
      );

    this.syncFts(item);

    // Explicit links provided by AI or user
    if (input.related_ids?.length) {
      for (const rel of input.related_ids) {
        if (rel.target_id !== item.id) {
          try {
            this.createLink({
              source_id: item.id,
              target_id: rel.target_id,
              relation: rel.relation ?? 'relates_to',
              strength: rel.strength ?? 0.75,
              note: rel.note
            });
          } catch {
            // Ignore missing target or duplicate link
          }
        }
      }
    }

    // Optional auto-link via vector similarity if enabled & no explicit links
    if (settings.autoLinkOnSave && item.embedding && (!input.related_ids || input.related_ids.length === 0)) {
      const candidates = this.listAllWithEmbeddings(item.id);
      for (const cand of candidates) {
        if (!cand.embedding) continue;
        const sim = cosineSimilarity(item.embedding, cand.embedding);
        if (sim >= 0.78) {
          try {
            this.createLink({
              source_id: item.id,
              target_id: cand.id,
              relation: 'relates_to',
              strength: Math.min(1, Number(sim.toFixed(2))),
              note: 'Auto-linked by semantic similarity'
            });
          } catch {
            // Ignore
          }
        }
      }
    }

    // Optional Qdrant sync
    if (settings.dbProvider === 'qdrant' && item.embedding) {
      await syncToQdrant('upsert', settings, {
        id: item.id,
        vector: item.embedding,
        metadata: {
          title: item.title,
          category: item.category,
          importance: item.importance,
          tags: item.tags
        }
      });
    }

    return item;
  }

  private listAllWithEmbeddings(excludeId?: string): KnowledgeItem[] {
    const rows = (
      excludeId
        ? this.db.prepare('SELECT * FROM knowledge WHERE embedding IS NOT NULL AND id != ?').all(excludeId)
        : this.db.prepare('SELECT * FROM knowledge WHERE embedding IS NOT NULL').all()
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => this.rowToKnowledge(r));
  }

  getKnowledge(id: string): KnowledgeItem | null {
    const row = this.db.prepare('SELECT * FROM knowledge WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.rowToKnowledge(row) : null;
  }

  async updateKnowledge(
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
  ): Promise<KnowledgeItem | null> {
    const existing = this.getKnowledge(id);
    if (!existing) return null;

    const updated: KnowledgeItem = {
      ...existing,
      title: patch.title !== undefined ? patch.title.trim() : existing.title,
      summary: patch.summary !== undefined ? patch.summary.trim() : existing.summary,
      content: patch.content !== undefined ? patch.content.trim() : existing.content,
      category:
        patch.category !== undefined ? patch.category.trim().toLowerCase() : existing.category,
      project:
        patch.project !== undefined ? patch.project.trim() || 'general' : existing.project,
      importance: patch.importance ?? existing.importance,
      tags:
        patch.tags !== undefined
          ? Array.from(new Set(patch.tags.map((t) => t.trim().toLowerCase()).filter(Boolean)))
          : existing.tags,
      updated_at: new Date().toISOString()
    };

    this.ensureCategoryExists(updated.category);

    const settings = this.getSettings();
    if (
      settings.embeddingEnabled &&
      settings.embeddingProvider !== 'none' &&
      (patch.title !== undefined || patch.summary !== undefined || patch.content !== undefined)
    ) {
      try {
        updated.embedding = await generateEmbedding(
          `${updated.title}\n${updated.summary}\n${updated.content}\n${updated.tags.join(', ')}`,
          settings
        );
      } catch {
        // Keep old embedding on failure
      }
    }

    this.db
      .prepare(
        `UPDATE knowledge
         SET title = ?, summary = ?, content = ?, category = ?, project = ?, importance = ?, tags = ?, embedding = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        updated.title,
        updated.summary,
        updated.content,
        updated.category,
        updated.project,
        updated.importance,
        JSON.stringify(updated.tags),
        updated.embedding ? JSON.stringify(updated.embedding) : null,
        updated.updated_at,
        id
      );

    this.syncFts(updated);
    return updated;
  }

  async deleteKnowledge(id: string): Promise<boolean> {
    const settings = this.getSettings();
    this.db.prepare('DELETE FROM knowledge_fts WHERE id = ?').run(id);
    const res = this.db.prepare('DELETE FROM knowledge WHERE id = ?').run(id);
    if (res.changes > 0 && settings.dbProvider === 'qdrant') {
      await syncToQdrant('delete', settings, { id, vector: [], metadata: {} });
    }
    return res.changes > 0;
  }

  async searchKnowledge(params: {
    query?: string;
    category?: string;
    project?: string;
    importance?: ImportanceLevel;
    source_agent?: SourceAgent;
    limit?: number;
  }): Promise<KnowledgeSearchResult[]> {
    const limit = Math.min(Math.max(params.limit ?? 30, 1), 200);
    const q = params.query?.trim() ?? '';

    const whereClauses: string[] = [];
    const bindParams: Array<string | number> = [];

    if (params.category) {
      whereClauses.push('k.category = ?');
      bindParams.push(params.category.trim().toLowerCase());
    }
    if (params.project) {
      whereClauses.push('k.project = ?');
      bindParams.push(params.project.trim());
    }
    if (params.importance) {
      whereClauses.push('k.importance = ?');
      bindParams.push(params.importance);
    }
    if (params.source_agent) {
      whereClauses.push('k.source_agent = ?');
      bindParams.push(params.source_agent);
    }

    const whereSql = whereClauses.length ? `WHERE ${whereClauses.join(' AND ')}` : '';

    if (!q) {
      const rows = this.db
        .prepare(`SELECT k.* FROM knowledge k ${whereSql} ORDER BY k.updated_at DESC LIMIT ?`)
        .all(...bindParams, limit) as Array<Record<string, unknown>>;
      return rows.map((r) => ({
        ...this.rowToKnowledge(r),
        score: 1,
        matchType: 'filter'
      }));
    }

    // FTS5 query (escape special chars into OR tokens)
    const tokens = q
      .replace(/["'*:^(){}[\]]/g, ' ')
      .split(/\s+/)
      .filter((t) => t.length >= 2);
    const ftsScores = new Map<string, number>();

    if (tokens.length > 0) {
      const ftsQuery = tokens.map((t) => `"${t}"*`).join(' OR ');
      try {
        const ftsRows = this.db
          .prepare(
            `SELECT id, bm25(knowledge_fts) as rank
             FROM knowledge_fts
             WHERE knowledge_fts MATCH ?
             ORDER BY rank
             LIMIT ?`
          )
          .all(ftsQuery, limit * 2) as Array<{ id: string; rank: number }>;
        for (const r of ftsRows) {
          // bm25 returns negative values (more negative = better match)
          ftsScores.set(r.id, Math.max(0.1, 1 / (1 + Math.abs(r.rank))));
        }
      } catch {
        // Fallback if FTS syntax fails
      }
    }

    // Optional vector similarity
    const settings = this.getSettings();
    const vectorScores = new Map<string, number>();
    if (settings.embeddingEnabled && settings.embeddingProvider !== 'none') {
      try {
        const queryVec = await generateEmbedding(q, settings);
        if (queryVec) {
          for (const item of this.listAllWithEmbeddings()) {
            if (item.embedding) {
              const sim = cosineSimilarity(queryVec, item.embedding);
              if (sim > 0.25) vectorScores.set(item.id, sim);
            }
          }
        }
      } catch {
        // Ignore embedding query errors and rely on FTS
      }
    }

    const allRows = this.db
      .prepare(`SELECT k.* FROM knowledge k ${whereSql} ORDER BY k.updated_at DESC`)
      .all(...bindParams) as Array<Record<string, unknown>>;

    const lowerQ = q.toLowerCase();
    const results: KnowledgeSearchResult[] = [];

    for (const row of allRows) {
      const item = this.rowToKnowledge(row);
      const fScore = ftsScores.get(item.id) ?? 0;
      const vScore = vectorScores.get(item.id) ?? 0;
      const substringHit =
        item.title.toLowerCase().includes(lowerQ) ||
        item.summary.toLowerCase().includes(lowerQ) ||
        item.content.toLowerCase().includes(lowerQ) ||
        item.tags.some((t) => t.includes(lowerQ))
          ? 0.45
          : 0;

      const combined = Math.max(fScore, substringHit) * 0.6 + vScore * 0.8;
      if (combined > 0 || fScore > 0 || vScore > 0) {
        results.push({
          ...item,
          score: Number(combined.toFixed(3)),
          matchType: fScore > 0 && vScore > 0 ? 'hybrid' : vScore > 0 ? 'vector' : 'fts'
        });
      }
    }

    results.sort((a, b) => b.score - a.score);
    return results.slice(0, limit);
  }

  // ---------------- Links / Graph ----------------

  createLink(input: {
    source_id: string;
    target_id: string;
    relation?: RelationType;
    strength?: number;
    note?: string | null;
  }): KnowledgeLink {
    if (input.source_id === input.target_id) {
      throw new Error('Cannot link a knowledge node to itself');
    }
    const id = randomUUID();
    const now = new Date().toISOString();
    const relation = input.relation ?? 'relates_to';
    const strength = Math.min(1, Math.max(0.1, input.strength ?? 0.7));

    this.db
      .prepare(
        `INSERT INTO links (id, source_id, target_id, relation, strength, note, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(source_id, target_id, relation)
         DO UPDATE SET strength = excluded.strength, note = COALESCE(excluded.note, links.note)`
      )
      .run(id, input.source_id, input.target_id, relation, strength, input.note ?? null, now);

    const row = this.db
      .prepare('SELECT * FROM links WHERE source_id = ? AND target_id = ? AND relation = ?')
      .get(input.source_id, input.target_id, relation) as unknown as KnowledgeLink;
    return row;
  }

  deleteLink(id: string): boolean {
    const res = this.db.prepare('DELETE FROM links WHERE id = ?').run(id);
    return res.changes > 0;
  }

  getLinksForNode(nodeId: string): KnowledgeLink[] {
    return this.db
      .prepare('SELECT * FROM links WHERE source_id = ? OR target_id = ? ORDER BY strength DESC')
      .all(nodeId, nodeId) as unknown as KnowledgeLink[];
  }

  getGraphData(): GraphData {
    const rows = this.db
      .prepare('SELECT * FROM knowledge ORDER BY updated_at DESC')
      .all() as Array<Record<string, unknown>>;
    const edges = this.db
      .prepare('SELECT * FROM links ORDER BY created_at DESC')
      .all() as unknown as KnowledgeLink[];

    const linkCounts = new Map<string, number>();
    for (const e of edges) {
      linkCounts.set(e.source_id, (linkCounts.get(e.source_id) ?? 0) + 1);
      linkCounts.set(e.target_id, (linkCounts.get(e.target_id) ?? 0) + 1);
    }

    const nodes = rows.map((r) => {
      const item = this.rowToKnowledge(r);
      const { embedding: _drop, ...rest } = item;
      return {
        ...rest,
        linkCount: linkCounts.get(item.id) ?? 0
      };
    });

    return {
      nodes,
      edges,
      categories: this.listCategories()
    };
  }

  // ---------------- Connection Diagnostics ----------------

  async testDbConnection(candidate: Partial<AppSettings>): Promise<{ ok: boolean; message: string }> {
    const merged = { ...this.getSettings(), ...candidate };

    if (merged.dbProvider === 'sqlite') {
      try {
        const target = merged.sqlitePath || this.dbPath;
        fs.mkdirSync(path.dirname(target), { recursive: true });
        const testDb = new DatabaseSync(target);
        testDb.exec('SELECT 1');
        testDb.close();
        return { ok: true, message: `SQLite OK: ${target}` };
      } catch (err) {
        return { ok: false, message: err instanceof Error ? err.message : String(err) };
      }
    }

    if (merged.dbProvider === 'qdrant') {
      return syncToQdrant('test', merged);
    }

    if (merged.dbProvider === 'postgres') {
      if (!merged.postgresUrl) {
        return { ok: false, message: 'Postgres connection URL is empty' };
      }
      const testPool = new Pool({ connectionString: merged.postgresUrl, connectionTimeoutMillis: 3000 });
      try {
        await testPool.query('SELECT 1');
        return { ok: true, message: 'PostgreSQL query SELECT 1 OK' };
      } catch (err) {
        return { ok: false, message: err instanceof Error ? err.message : String(err) };
      } finally {
        await testPool.end().catch(() => {});
      }
    }

    return { ok: false, message: `Unsupported provider: ${merged.dbProvider}` };
  }

  exportSnapshot(): ExportSnapshot {
    const categories = this.listCategories();
    const kRows = this.db.prepare('SELECT * FROM knowledge').all() as Array<Record<string, unknown>>;
    const lRows = this.db.prepare('SELECT * FROM links').all() as unknown as KnowledgeLink[];
    return {
      categories,
      knowledge: kRows.map((r) => this.rowToKnowledge(r)),
      links: lRows,
      settings: this.getSettings()
    };
  }

  importSnapshot(snapshot: ExportSnapshot): { categories: number; knowledge: number; links: number } {
    for (const c of snapshot.categories) {
      this.db
        .prepare(
          `INSERT INTO categories (id, name, display_name, description, color_token, created_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(name) DO UPDATE SET display_name = excluded.display_name, description = excluded.description`
        )
        .run(c.id, c.name, c.display_name || toDisplayName(c.name), c.description ?? '', c.color_token ?? 'accent', c.created_at);
    }
    for (const k of snapshot.knowledge) {
      this.db
        .prepare(
          `INSERT OR IGNORE INTO knowledge
           (id, title, summary, content, category, importance, tags, source_agent, source_session, embedding, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          k.id,
          k.title,
          k.summary,
          k.content,
          k.category,
          k.importance,
          JSON.stringify(k.tags ?? []),
          k.source_agent,
          k.source_session,
          k.embedding ? JSON.stringify(k.embedding) : null,
          k.created_at,
          k.updated_at
        );
      this.syncFts(k);
    }
    for (const l of snapshot.links) {
      this.db
        .prepare(
          `INSERT OR IGNORE INTO links (id, source_id, target_id, relation, strength, note, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .run(l.id, l.source_id, l.target_id, l.relation, l.strength, l.note ?? null, l.created_at);
    }
    return {
      categories: snapshot.categories.length,
      knowledge: snapshot.knowledge.length,
      links: snapshot.links.length
    };
  }

  listProjects(): Array<{ name: string; count: number }> {
    return this.db
      .prepare(
        `SELECT project as name, COUNT(*) as count
         FROM knowledge
         GROUP BY project
         ORDER BY project ASC`
      )
      .all() as unknown as Array<{ name: string; count: number }>;
  }

  // ---------------- MCP & Hook Logs ----------------

  logEvent(entry: Omit<McpLogEntry, 'id' | 'timestamp'>): void {
    const id = randomUUID();
    const timestamp = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO mcp_logs (id, timestamp, source, agent, tool_name, status, summary, duration_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(id, timestamp, entry.source, entry.agent, entry.tool_name, entry.status, entry.summary, Math.round(entry.duration_ms || 0));

    // Keep latest 500 entries
    this.db
      .prepare(
        `DELETE FROM mcp_logs WHERE id NOT IN (
           SELECT id FROM mcp_logs ORDER BY timestamp DESC LIMIT 500
         )`
      )
      .run();
  }

  listLogs(limit = 100): McpLogEntry[] {
    const safeLimit = Math.min(Math.max(limit, 1), 500);
    return this.db
      .prepare('SELECT * FROM mcp_logs ORDER BY timestamp DESC LIMIT ?')
      .all(safeLimit) as unknown as McpLogEntry[];
  }

  clearLogs(): void {
    this.db.prepare('DELETE FROM mcp_logs').run();
  }
}
