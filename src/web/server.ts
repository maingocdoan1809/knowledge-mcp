#!/usr/bin/env node
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createActiveStore, writeBootstrapConfig } from '../db/factory.js';
import { migrateDatabase, type IKnowledgeStore } from '../db/repository.js';
import { generateEmbedding } from '../db/vector.js';
import type { AppSettings, DbProvider, ImportanceLevel, SourceAgent } from '../db/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, '../../web');

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png'
};

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PATCH, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
  });
  res.end(body);
}

async function readBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf-8').trim();
  if (!raw) return {};
  return JSON.parse(raw) as Record<string, unknown>;
}

export function createWebServer(initialStore: IKnowledgeStore): http.Server {
  let store = initialStore;
  return http.createServer(async (req, res) => {
    try {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, POST, PATCH, PUT, DELETE, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type'
        });
        res.end();
        return;
      }

      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = url.pathname;

      // ---------------- API Routes ----------------
      if (pathname === '/api/health' && req.method === 'GET') {
        return sendJson(res, 200, { ok: true, dbPath: store.dbPath });
      }

      if (pathname === '/api/graph' && req.method === 'GET') {
        return sendJson(res, 200, await store.getGraphData());
      }

      if (pathname === '/api/knowledge' && req.method === 'GET') {
        const results = await store.searchKnowledge({
          query: url.searchParams.get('q') || undefined,
          category: url.searchParams.get('category') || undefined,
          importance: (url.searchParams.get('importance') as ImportanceLevel) || undefined,
          source_agent: (url.searchParams.get('source_agent') as SourceAgent) || undefined,
          limit: Number(url.searchParams.get('limit') || 100)
        });
        return sendJson(
          res,
          200,
          results.map(({ embedding: _drop, ...rest }) => rest)
        );
      }

      if (pathname === '/api/knowledge' && req.method === 'POST') {
        const body = await readBody(req);
        const created = await store.createKnowledge({
          title: String(body.title || ''),
          summary: String(body.summary || ''),
          content: String(body.content || ''),
          category: String(body.category || 'architecture'),
          importance: (body.importance as ImportanceLevel) || 'high',
          tags: Array.isArray(body.tags) ? body.tags.map(String) : [],
          source_agent: (body.source_agent as SourceAgent) || 'manual',
          related_ids: Array.isArray(body.related_ids)
            ? (body.related_ids as Array<{ target_id: string; relation?: never; strength?: number }>)
            : undefined
        });
        const { embedding: _drop, ...safe } = created;
        return sendJson(res, 201, safe);
      }

      const knowledgeMatch = pathname.match(/^\/api\/knowledge\/([^/]+)$/);
      if (knowledgeMatch) {
        const id = decodeURIComponent(knowledgeMatch[1]);
        if (req.method === 'GET') {
          const item = await store.getKnowledge(id);
          if (!item) return sendJson(res, 404, { error: 'Not found' });
          const { embedding: _drop, ...safe } = item;
          const links = await store.getLinksForNode(id);
          return sendJson(res, 200, { knowledge: safe, links });
        }
        if (req.method === 'PATCH') {
          const body = await readBody(req);
          const updated = await store.updateKnowledge(id, {
            title: body.title !== undefined ? String(body.title) : undefined,
            summary: body.summary !== undefined ? String(body.summary) : undefined,
            content: body.content !== undefined ? String(body.content) : undefined,
            category: body.category !== undefined ? String(body.category) : undefined,
            importance: body.importance as ImportanceLevel | undefined,
            tags: Array.isArray(body.tags) ? body.tags.map(String) : undefined
          });
          if (!updated) return sendJson(res, 404, { error: 'Not found' });
          const { embedding: _drop, ...safe } = updated;
          return sendJson(res, 200, safe);
        }
        if (req.method === 'DELETE') {
          const deleted = await store.deleteKnowledge(id);
          return sendJson(res, deleted ? 200 : 404, { deleted });
        }
      }

      if (pathname === '/api/links' && req.method === 'POST') {
        const body = await readBody(req);
        const link = await store.createLink({
          source_id: String(body.source_id),
          target_id: String(body.target_id),
          relation: (body.relation as 'relates_to') || 'relates_to',
          strength: body.strength !== undefined ? Number(body.strength) : 0.75,
          note: body.note ? String(body.note) : null
        });
        return sendJson(res, 201, link);
      }

      const linkMatch = pathname.match(/^\/api\/links\/([^/]+)$/);
      if (linkMatch && req.method === 'DELETE') {
        const deleted = await store.deleteLink(decodeURIComponent(linkMatch[1]));
        return sendJson(res, deleted ? 200 : 404, { deleted });
      }

      if (pathname === '/api/categories' && req.method === 'GET') {
        return sendJson(res, 200, await store.listCategories());
      }

      if (pathname === '/api/categories' && req.method === 'POST') {
        const body = await readBody(req);
        const cat = await store.createCategory({
          name: String(body.name || body.display_name || ''),
          display_name: body.display_name ? String(body.display_name) : undefined,
          description: body.description ? String(body.description) : '',
          color_token: body.color_token ? String(body.color_token) : 'accent'
        });
        return sendJson(res, 201, cat);
      }

      const catMatch = pathname.match(/^\/api\/categories\/([^/]+)$/);
      if (catMatch) {
        const catId = decodeURIComponent(catMatch[1]);
        if (req.method === 'PATCH') {
          const body = await readBody(req);
          const updated = await store.updateCategory(catId, {
            name: body.name !== undefined ? String(body.name) : undefined,
            display_name: body.display_name !== undefined ? String(body.display_name) : undefined,
            description: body.description !== undefined ? String(body.description) : undefined,
            color_token: body.color_token !== undefined ? String(body.color_token) : undefined
          });
          return sendJson(res, updated ? 200 : 404, updated ?? { error: 'Not found' });
        }
        if (req.method === 'DELETE') {
          const deleted = await store.deleteCategory(catId);
          return sendJson(res, deleted ? 200 : 404, { deleted });
        }
      }

      if (pathname === '/api/settings' && req.method === 'GET') {
        return sendJson(res, 200, await store.getSettings());
      }

      if (pathname === '/api/settings' && req.method === 'PUT') {
        const body = await readBody(req) as Partial<AppSettings>;
        const prev = await store.getSettings();
        const updated = await store.updateSettings(body);
        writeBootstrapConfig(updated);

        // Hot-swap active store if database provider or target URL changed
        const providerChanged =
          (body.dbProvider && body.dbProvider !== prev.dbProvider) ||
          (updated.dbProvider === 'postgres' && body.postgresUrl && body.postgresUrl !== prev.postgresUrl) ||
          (updated.dbProvider === 'sqlite' && body.sqlitePath && body.sqlitePath !== prev.sqlitePath);

        if (providerChanged && (updated.dbProvider === 'sqlite' || updated.dbProvider === 'postgres')) {
          const nextStore = await createActiveStore({
            dbProvider: updated.dbProvider,
            sqlitePath: updated.sqlitePath,
            postgresUrl: updated.postgresUrl
          });
          await nextStore.updateSettings(updated);
          await store.close();
          store = nextStore;
        }
        return sendJson(res, 200, updated);
      }

      if (pathname === '/api/settings/migrate-db' && req.method === 'POST') {
        const body = await readBody(req) as Partial<AppSettings>;
        const targetProvider = (body.dbProvider || 'postgres') as DbProvider;
        if (targetProvider !== 'sqlite' && targetProvider !== 'postgres') {
          return sendJson(res, 400, { ok: false, message: 'Migration supports sqlite or postgres targets.' });
        }
        const targetStore = await createActiveStore({
          dbProvider: targetProvider,
          sqlitePath: body.sqlitePath,
          postgresUrl: body.postgresUrl
        });
        try {
          const counts = await migrateDatabase(store, targetStore);
          return sendJson(res, 200, {
            ok: true,
            message: `Migrated ${counts.categories} categories, ${counts.knowledge} knowledge items, ${counts.links} links to ${targetProvider}.`,
            counts
          });
        } finally {
          await targetStore.close();
        }
      }

      if (pathname === '/api/settings/test-db' && req.method === 'POST') {
        const body = await readBody(req);
        const result = await store.testDbConnection(body);
        return sendJson(res, 200, result);
      }

      if (pathname === '/api/settings/test-embed' && req.method === 'POST') {
        const body = await readBody(req);
        const merged = { ...(await store.getSettings()), ...body };
        if (!merged.embeddingEnabled || merged.embeddingProvider === 'none') {
          return sendJson(res, 200, {
            ok: true,
            message: 'Embedding is disabled (SQLite FTS5 mode active).'
          });
        }
        try {
          const vec = await generateEmbedding('Knowledge MCP embedding check', merged);
          if (!vec) {
            return sendJson(res, 200, { ok: false, message: 'No embedding vector returned.' });
          }
          return sendJson(res, 200, {
            ok: true,
            message: `Embedding OK (${vec.length} dimensions via ${merged.embeddingProvider}).`
          });
        } catch (err) {
          return sendJson(res, 200, {
            ok: false,
            message: err instanceof Error ? err.message : String(err)
          });
        }
      }

      // ---------------- Static Web Files ----------------
      const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      const fullPath = path.resolve(WEB_ROOT, relPath);
      if (!fullPath.startsWith(WEB_ROOT)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }

      if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
        const ext = path.extname(fullPath);
        res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
        fs.createReadStream(fullPath).pipe(res);
        return;
      }

      res.writeHead(404);
      res.end('Not Found');
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });
}

// Run standalone when executed directly
const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const store = await createActiveStore();
  const settings = await store.getSettings();
  const port = Number(process.env.KNOWLEDGE_WEB_PORT || settings.webPort || 3777);
  const server = createWebServer(store);
  server.listen(port, '127.0.0.1', () => {
    console.log(`Knowledge MCP Web UI listening at http://127.0.0.1:${port} (${settings.dbProvider})`);
  });
}
