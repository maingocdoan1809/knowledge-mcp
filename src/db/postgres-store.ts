import { Pool } from 'pg';
import { randomUUID } from 'node:crypto';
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
import type { ExportSnapshot, IKnowledgeStore } from './repository.js';
import { DEFAULT_SETTINGS } from './store.js';
import { cosineSimilarity, generateEmbedding } from './vector.js';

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

const DEFAULT_CATEGORIES = [
  { name: 'architecture', display_name: 'Architecture', description: 'System architecture & structural decisions', color_token: 'primary' },
  { name: 'decision', display_name: 'Decision', description: 'Key technical or product trade-offs', color_token: 'accent' },
  { name: 'bugfix', display_name: 'Bug Fix', description: 'Root causes & non-obvious bug resolutions', color_token: 'danger' },
  { name: 'pattern', display_name: 'Reusable Pattern', description: 'Reusable patterns, conventions, idioms', color_token: 'success' },
  { name: 'workflow', display_name: 'Workflow', description: 'Build, deploy, CI/CD, and dev workflows', color_token: 'warning' },
  { name: 'domain', display_name: 'Domain Rule', description: 'Business rules & domain invariants', color_token: 'accent' },
  { name: 'tooling', display_name: 'Tooling', description: 'MCP, CLI, IDE, and environment setup', color_token: 'muted' }
];

export class PostgresStore implements IKnowledgeStore {
  private pool: Pool;
  public readonly dbPath: string;
  private initialized = false;

  constructor(connectionString: string) {
    this.dbPath = connectionString;
    this.pool = new Pool({ connectionString });
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS categories (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL DEFAULT '',
        description TEXT NOT NULL DEFAULT '',
        color_token TEXT NOT NULL DEFAULT 'accent',
        created_at TIMESTAMPTZ NOT NULL
      );

      CREATE TABLE IF NOT EXISTS knowledge (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        content TEXT NOT NULL,
        category TEXT NOT NULL,
        project TEXT NOT NULL DEFAULT 'general',
        importance TEXT NOT NULL CHECK (importance IN ('critical','high','medium','low')),
        tags JSONB NOT NULL DEFAULT '[]'::jsonb,
        source_agent TEXT NOT NULL DEFAULT 'manual',
        source_session TEXT,
        embedding JSONB,
        created_at TIMESTAMPTZ NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL
      );

      ALTER TABLE knowledge ADD COLUMN IF NOT EXISTS project TEXT NOT NULL DEFAULT 'general';

      CREATE INDEX IF NOT EXISTS idx_knowledge_fts
        ON knowledge USING GIN (
          to_tsvector('simple', coalesce(title,'') || ' ' || coalesce(summary,'') || ' ' || coalesce(content,'') || ' ' || coalesce(category,''))
        );

      CREATE TABLE IF NOT EXISTS links (
        id TEXT PRIMARY KEY,
        source_id TEXT NOT NULL REFERENCES knowledge(id) ON DELETE CASCADE,
        target_id TEXT NOT NULL REFERENCES knowledge(id) ON DELETE CASCADE,
        relation TEXT NOT NULL CHECK (relation IN ('relates_to','builds_on','contradicts','supersedes','part_of')),
        strength DOUBLE PRECISION NOT NULL DEFAULT 0.7,
        note TEXT,
        created_at TIMESTAMPTZ NOT NULL,
        UNIQUE(source_id, target_id, relation)
      );

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value JSONB NOT NULL
      );

      CREATE TABLE IF NOT EXISTS mcp_logs (
        id TEXT PRIMARY KEY,
        timestamp TIMESTAMPTZ NOT NULL,
        source TEXT NOT NULL,
        agent TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        status TEXT NOT NULL,
        summary TEXT NOT NULL,
        duration_ms INTEGER NOT NULL DEFAULT 0
      );
    `);

    const now = new Date().toISOString();
    const { rows } = await this.pool.query('SELECT COUNT(*)::int AS c FROM categories');
    if ((rows[0]?.c ?? 0) === 0) {
      for (const cat of DEFAULT_CATEGORIES) {
        await this.pool.query(
          'INSERT INTO categories (id, name, display_name, description, color_token, created_at) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (name) DO NOTHING',
          [randomUUID(), cat.name, cat.display_name, cat.description, cat.color_token, now]
        );
      }
    }

    for (const [key, val] of Object.entries(DEFAULT_SETTINGS)) {
      await this.pool.query(
        'INSERT INTO settings (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO NOTHING',
        [key, JSON.stringify(val)]
      );
    }

    this.initialized = true;
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  async getSettings(): Promise<AppSettings> {
    await this.init();
    const { rows } = await this.pool.query('SELECT key, value FROM settings');
    const result: Record<string, unknown> = { ...DEFAULT_SETTINGS, dbProvider: 'postgres', postgresUrl: this.dbPath };
    for (const row of rows) {
      result[row.key] = row.value;
    }
    return result as unknown as AppSettings;
  }

  async updateSettings(partial: Partial<AppSettings>): Promise<AppSettings> {
    await this.init();
    for (const [key, val] of Object.entries(partial)) {
      if (val !== undefined && key in DEFAULT_SETTINGS) {
        await this.pool.query(
          'INSERT INTO settings (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
          [key, JSON.stringify(val)]
        );
      }
    }
    return this.getSettings();
  }

  async listCategories(): Promise<CategoryItem[]> {
    await this.init();
    const { rows } = await this.pool.query(`
      SELECT c.id, c.name, c.display_name, c.description, c.color_token, c.created_at, COUNT(k.id)::int AS count
      FROM categories c
      LEFT JOIN knowledge k ON k.category = c.name
      GROUP BY c.id
      ORDER BY COALESCE(NULLIF(c.display_name, ''), c.name) ASC
    `);
    return rows.map((r) => ({
      ...r,
      created_at: new Date(r.created_at).toISOString(),
      display_name: r.display_name || toDisplayName(r.name)
    }));
  }

  async createCategory(input: {
    name: string;
    display_name?: string;
    description?: string;
    color_token?: string;
  }): Promise<CategoryItem> {
    await this.init();
    const id = randomUUID();
    const now = new Date().toISOString();
    const rawDisplay = (input.display_name || input.name).trim();
    const name = slugifyCategory(input.name) || slugifyCategory(rawDisplay) || 'general';
    const display_name = rawDisplay || toDisplayName(name);
    await this.pool.query(
      'INSERT INTO categories (id, name, display_name, description, color_token, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
      [id, name, display_name, input.description?.trim() ?? '', input.color_token ?? 'accent', now]
    );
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

  async updateCategory(
    id: string,
    patch: Partial<{ name: string; display_name: string; description: string; color_token: string }>
  ): Promise<CategoryItem | null> {
    await this.init();
    const { rows } = await this.pool.query('SELECT * FROM categories WHERE id = $1', [id]);
    const existing = rows[0];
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
    const nextDesc = patch.description !== undefined ? patch.description.trim() : existing.description;
    const nextColor = patch.color_token !== undefined ? patch.color_token : existing.color_token;

    await this.pool.query(
      'UPDATE categories SET name = $1, display_name = $2, description = $3, color_token = $4 WHERE id = $5',
      [nextName, nextDisplay, nextDesc, nextColor, id]
    );
    if (nextName !== existing.name) {
      await this.pool.query('UPDATE knowledge SET category = $1 WHERE category = $2', [nextName, existing.name]);
    }
    const cats = await this.listCategories();
    return cats.find((c) => c.id === id) ?? null;
  }

  async deleteCategory(id: string): Promise<boolean> {
    await this.init();
    const res = await this.pool.query('DELETE FROM categories WHERE id = $1', [id]);
    return (res.rowCount ?? 0) > 0;
  }

  private async ensureCategoryExists(name: string): Promise<void> {
    const normalized = slugifyCategory(name) || 'architecture';
    const { rows } = await this.pool.query('SELECT id FROM categories WHERE name = $1', [normalized]);
    if (rows.length === 0) {
      await this.createCategory({
        name: normalized,
        display_name: toDisplayName(normalized),
        description: 'Auto-created category',
        color_token: 'accent'
      });
    }
  }

  private rowToKnowledge(row: Record<string, unknown>): KnowledgeItem {
    return {
      id: String(row.id),
      title: String(row.title),
      summary: String(row.summary),
      content: String(row.content),
      category: String(row.category),
      project: row.project ? String(row.project) : 'general',
      importance: row.importance as ImportanceLevel,
      tags: Array.isArray(row.tags) ? (row.tags as string[]) : [],
      source_agent: (row.source_agent as SourceAgent) || 'manual',
      source_session: row.source_session ? String(row.source_session) : null,
      embedding: Array.isArray(row.embedding) ? (row.embedding as number[]) : null,
      created_at: new Date(String(row.created_at)).toISOString(),
      updated_at: new Date(String(row.updated_at)).toISOString()
    };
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
    await this.init();
    const id = randomUUID();
    const now = new Date().toISOString();
    const category = slugifyCategory(input.category) || 'architecture';
    const project = (input.project || 'general').trim() || 'general';
    await this.ensureCategoryExists(category);

    const tags = Array.from(new Set((input.tags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean)));
    const settings = await this.getSettings();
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

    await this.pool.query(
      `INSERT INTO knowledge
       (id, title, summary, content, category, project, importance, tags, source_agent, source_session, embedding, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11::jsonb,$12,$13)`,
      [
        id,
        input.title.trim(),
        input.summary.trim(),
        input.content.trim(),
        category,
        project,
        input.importance,
        JSON.stringify(tags),
        input.source_agent ?? 'manual',
        input.source_session ?? null,
        embedding ? JSON.stringify(embedding) : null,
        now,
        now
      ]
    );

    if (input.related_ids?.length) {
      for (const rel of input.related_ids) {
        if (rel.target_id !== id) {
          try {
            await this.createLink({
              source_id: id,
              target_id: rel.target_id,
              relation: rel.relation ?? 'relates_to',
              strength: rel.strength ?? 0.75,
              note: rel.note
            });
          } catch {
            // Ignore
          }
        }
      }
    }

    return (await this.getKnowledge(id))!;
  }

  async getKnowledge(id: string): Promise<KnowledgeItem | null> {
    await this.init();
    const { rows } = await this.pool.query('SELECT * FROM knowledge WHERE id = $1', [id]);
    return rows[0] ? this.rowToKnowledge(rows[0]) : null;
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
    const existing = await this.getKnowledge(id);
    if (!existing) return null;

    const category =
      patch.category !== undefined ? slugifyCategory(patch.category) || existing.category : existing.category;
    await this.ensureCategoryExists(category);

    const updated: KnowledgeItem = {
      ...existing,
      title: patch.title !== undefined ? patch.title.trim() : existing.title,
      summary: patch.summary !== undefined ? patch.summary.trim() : existing.summary,
      content: patch.content !== undefined ? patch.content.trim() : existing.content,
      category,
      project: patch.project !== undefined ? patch.project.trim() || 'general' : existing.project,
      importance: patch.importance ?? existing.importance,
      tags:
        patch.tags !== undefined
          ? Array.from(new Set(patch.tags.map((t) => t.trim().toLowerCase()).filter(Boolean)))
          : existing.tags,
      updated_at: new Date().toISOString()
    };

    await this.pool.query(
      `UPDATE knowledge
       SET title = $1, summary = $2, content = $3, category = $4, project = $5, importance = $6, tags = $7::jsonb, updated_at = $8
       WHERE id = $9`,
      [
        updated.title,
        updated.summary,
        updated.content,
        updated.category,
        updated.project,
        updated.importance,
        JSON.stringify(updated.tags),
        updated.updated_at,
        id
      ]
    );

    return updated;
  }

  async deleteKnowledge(id: string): Promise<boolean> {
    await this.init();
    const res = await this.pool.query('DELETE FROM knowledge WHERE id = $1', [id]);
    return (res.rowCount ?? 0) > 0;
  }

  async searchKnowledge(params: {
    query?: string;
    category?: string;
    project?: string;
    importance?: ImportanceLevel;
    source_agent?: SourceAgent;
    limit?: number;
  }): Promise<KnowledgeSearchResult[]> {
    await this.init();
    const limit = Math.min(Math.max(params.limit ?? 30, 1), 200);
    const clauses: string[] = [];
    const values: unknown[] = [];

    if (params.category) {
      values.push(slugifyCategory(params.category));
      clauses.push(`category = $${values.length}`);
    }
    if (params.project) {
      values.push(params.project.trim());
      clauses.push(`project = $${values.length}`);
    }
    if (params.importance) {
      values.push(params.importance);
      clauses.push(`importance = $${values.length}`);
    }
    if (params.source_agent) {
      values.push(params.source_agent);
      clauses.push(`source_agent = $${values.length}`);
    }

    const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const { rows } = await this.pool.query(
      `SELECT * FROM knowledge ${whereSql} ORDER BY updated_at DESC`,
      values
    );

    const items = rows.map((r) => this.rowToKnowledge(r));
    const q = params.query?.trim().toLowerCase() ?? '';
    if (!q) {
      return items.slice(0, limit).map((item) => ({ ...item, score: 1, matchType: 'filter' }));
    }

    const settings = await this.getSettings();
    let queryVec: number[] | null = null;
    if (settings.embeddingEnabled && settings.embeddingProvider !== 'none') {
      try {
        queryVec = await generateEmbedding(q, settings);
      } catch {
        queryVec = null;
      }
    }

    const results: KnowledgeSearchResult[] = [];
    for (const item of items) {
      const hay = `${item.title} ${item.summary} ${item.content} ${item.tags.join(' ')}`.toLowerCase();
      const textHit = hay.includes(q) ? 0.65 : 0;
      const vScore = queryVec && item.embedding ? cosineSimilarity(queryVec, item.embedding) : 0;
      const combined = Math.max(textHit, vScore);
      if (combined > 0.25) {
        results.push({
          ...item,
          score: Number(combined.toFixed(3)),
          matchType: textHit > 0 && vScore > 0 ? 'hybrid' : vScore > 0 ? 'vector' : 'fts'
        });
      }
    }
    results.sort((a, b) => b.score - a.score);
    return results.slice(0, limit);
  }

  async createLink(input: {
    source_id: string;
    target_id: string;
    relation?: RelationType;
    strength?: number;
    note?: string | null;
  }): Promise<KnowledgeLink> {
    await this.init();
    if (input.source_id === input.target_id) {
      throw new Error('Cannot link a knowledge node to itself');
    }
    const id = randomUUID();
    const now = new Date().toISOString();
    const relation = input.relation ?? 'relates_to';
    const strength = Math.min(1, Math.max(0.1, input.strength ?? 0.7));

    await this.pool.query(
      `INSERT INTO links (id, source_id, target_id, relation, strength, note, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (source_id, target_id, relation)
       DO UPDATE SET strength = EXCLUDED.strength, note = COALESCE(EXCLUDED.note, links.note)`,
      [id, input.source_id, input.target_id, relation, strength, input.note ?? null, now]
    );

    const { rows } = await this.pool.query(
      'SELECT * FROM links WHERE source_id = $1 AND target_id = $2 AND relation = $3',
      [input.source_id, input.target_id, relation]
    );
    return { ...rows[0], created_at: new Date(rows[0].created_at).toISOString() };
  }

  async deleteLink(id: string): Promise<boolean> {
    await this.init();
    const res = await this.pool.query('DELETE FROM links WHERE id = $1', [id]);
    return (res.rowCount ?? 0) > 0;
  }

  async getLinksForNode(nodeId: string): Promise<KnowledgeLink[]> {
    await this.init();
    const { rows } = await this.pool.query(
      'SELECT * FROM links WHERE source_id = $1 OR target_id = $1 ORDER BY strength DESC',
      [nodeId]
    );
    return rows.map((r) => ({ ...r, created_at: new Date(r.created_at).toISOString() }));
  }

  async getGraphData(): Promise<GraphData> {
    await this.init();
    const { rows: kRows } = await this.pool.query('SELECT * FROM knowledge ORDER BY updated_at DESC');
    const { rows: eRows } = await this.pool.query('SELECT * FROM links ORDER BY created_at DESC');

    const edges: KnowledgeLink[] = eRows.map((r) => ({
      ...r,
      created_at: new Date(r.created_at).toISOString()
    }));

    const linkCounts = new Map<string, number>();
    for (const e of edges) {
      linkCounts.set(e.source_id, (linkCounts.get(e.source_id) ?? 0) + 1);
      linkCounts.set(e.target_id, (linkCounts.get(e.target_id) ?? 0) + 1);
    }

    const nodes = kRows.map((r) => {
      const item = this.rowToKnowledge(r);
      const { embedding: _drop, ...rest } = item;
      return { ...rest, linkCount: linkCounts.get(item.id) ?? 0 };
    });

    return {
      nodes,
      edges,
      categories: await this.listCategories()
    };
  }

  async testDbConnection(candidate: Partial<AppSettings>): Promise<{ ok: boolean; message: string }> {
    const url = candidate.postgresUrl || this.dbPath;
    if (!url) return { ok: false, message: 'PostgreSQL URL is empty' };
    const testPool = new Pool({ connectionString: url, connectionTimeoutMillis: 3000 });
    try {
      await testPool.query('SELECT 1');
      return { ok: true, message: 'PostgreSQL query SELECT 1 OK' };
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) };
    } finally {
      await testPool.end().catch(() => {});
    }
  }

  async exportSnapshot(): Promise<ExportSnapshot> {
    await this.init();
    const categories = await this.listCategories();
    const { rows: kRows } = await this.pool.query('SELECT * FROM knowledge');
    const { rows: lRows } = await this.pool.query('SELECT * FROM links');
    const settings = await this.getSettings();
    return {
      categories,
      knowledge: kRows.map((r) => this.rowToKnowledge(r)),
      links: lRows.map((r) => ({ ...r, created_at: new Date(r.created_at).toISOString() })),
      settings
    };
  }

  async importSnapshot(snapshot: ExportSnapshot): Promise<{ categories: number; knowledge: number; links: number }> {
    await this.init();
    for (const c of snapshot.categories) {
      await this.pool.query(
        `INSERT INTO categories (id, name, display_name, description, color_token, created_at)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (name) DO UPDATE SET display_name = EXCLUDED.display_name, description = EXCLUDED.description`,
        [c.id, c.name, c.display_name || toDisplayName(c.name), c.description ?? '', c.color_token ?? 'accent', c.created_at]
      );
    }
    for (const k of snapshot.knowledge) {
      await this.pool.query(
        `INSERT INTO knowledge
         (id, title, summary, content, category, importance, tags, source_agent, source_session, embedding, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10::jsonb,$11,$12)
         ON CONFLICT (id) DO NOTHING`,
        [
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
        ]
      );
    }
    for (const l of snapshot.links) {
      await this.pool.query(
        `INSERT INTO links (id, source_id, target_id, relation, strength, note, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (source_id, target_id, relation) DO NOTHING`,
        [l.id, l.source_id, l.target_id, l.relation, l.strength, l.note, l.created_at]
      );
    }
    return {
      categories: snapshot.categories.length,
      knowledge: snapshot.knowledge.length,
      links: snapshot.links.length
    };
  }

  async listProjects(): Promise<Array<{ name: string; count: number }>> {
    await this.init();
    const { rows } = await this.pool.query(
      'SELECT project AS name, COUNT(*)::int AS count FROM knowledge GROUP BY project ORDER BY project ASC'
    );
    return rows;
  }

  async logEvent(entry: Omit<McpLogEntry, 'id' | 'timestamp'>): Promise<void> {
    await this.init();
    const id = randomUUID();
    const timestamp = new Date().toISOString();
    await this.pool.query(
      `INSERT INTO mcp_logs (id, timestamp, source, agent, tool_name, status, summary, duration_ms)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [id, timestamp, entry.source, entry.agent, entry.tool_name, entry.status, entry.summary, Math.round(entry.duration_ms || 0)]
    );
  }

  async listLogs(limit = 100): Promise<McpLogEntry[]> {
    await this.init();
    const safeLimit = Math.min(Math.max(limit, 1), 500);
    const { rows } = await this.pool.query('SELECT * FROM mcp_logs ORDER BY timestamp DESC LIMIT $1', [safeLimit]);
    return rows.map((r) => ({ ...r, timestamp: new Date(r.timestamp).toISOString() }));
  }

  async clearLogs(): Promise<void> {
    await this.init();
    await this.pool.query('DELETE FROM mcp_logs');
  }
}
