#!/usr/bin/env node
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import { createActiveStore, writeBootstrapConfig } from '../db/factory.js';
import { migrateDatabase, type IKnowledgeStore } from '../db/repository.js';
import { generateEmbedding } from '../db/vector.js';
import type { AppSettings, DbProvider, ImportanceLevel, SourceAgent } from '../db/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, '../../web');
const MCP_SERVER_DIST = path.resolve(__dirname, '../../dist/mcp/server.js');

function checkIntegrationsStatus() {
  const home = os.homedir();
  const readJson = (p: string): Record<string, unknown> => {
    try {
      return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf-8')) : {};
    } catch {
      return {};
    }
  };
  const claudeJson = readJson(path.join(home, '.claude.json')) as { mcpServers?: Record<string, unknown> };
  const claudeSettings = readJson(path.join(home, '.claude', 'settings.json')) as {
    hooks?: { Stop?: Array<{ hooks?: Array<{ command?: string }> }> };
  };
  const claudeHook = Boolean(
    claudeSettings.hooks?.Stop?.some((e) =>
      e.hooks?.some((h) => typeof h.command === 'string' && h.command.includes('claude-stop-hook'))
    )
  );
  const codexTomlPath = path.join(home, '.codex', 'config.toml');
  const codexToml = fs.existsSync(codexTomlPath) ? fs.readFileSync(codexTomlPath, 'utf-8') : '';
  const copilotMcp = readJson(path.join(home, '.copilot', 'mcp-config.json')) as {
    mcpServers?: Record<string, unknown>;
  };
  const agyMcp = readJson(path.join(home, '.gemini', 'config', 'mcp_config.json')) as {
    mcpServers?: Record<string, unknown>;
  };
  const agyHooks = readJson(path.join(home, '.agents', 'hooks.json')) as Record<
    string,
    { Stop?: Array<{ hooks?: Array<{ command?: string }> }> }
  >;
  const agyHook = Boolean(
    agyHooks['knowledge-capture']?.Stop?.some((e) =>
      e.hooks?.some((h) => typeof h.command === 'string' && h.command.includes('claude-stop-hook'))
    )
  );

  return {
    mcpBuilt: fs.existsSync(MCP_SERVER_DIST),
    mcpEntry: MCP_SERVER_DIST,
    clients: {
      antigravity: {
        mcp: Boolean(agyMcp.mcpServers?.['knowledge-mcp']),
        hook: agyHook,
        skill: fs.existsSync(path.join(home, '.agents', 'skills', 'knowledge-capture', 'SKILL.md'))
      },
      claude: {
        mcp: Boolean(claudeJson.mcpServers?.['knowledge-mcp']),
        hook: claudeHook,
        skill: fs.existsSync(path.join(home, '.claude', 'skills', 'knowledge-capture', 'SKILL.md'))
      },
      codex: {
        mcp: codexToml.includes('[mcp_servers.knowledge-mcp]'),
        skill: fs.existsSync(path.join(home, '.codex', 'skills', 'knowledge-capture', 'SKILL.md'))
      },
      copilot: {
        mcp: Boolean(copilotMcp.mcpServers?.['knowledge-mcp']),
        skill: fs.existsSync(path.join(home, '.copilot', 'skills', 'knowledge-capture', 'SKILL.md'))
      }
    }
  };
}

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
  const server = http.createServer(async (req, res) => {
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

      if (pathname === '/api/projects' && req.method === 'GET') {
        return sendJson(res, 200, await store.listProjects());
      }

      if (pathname === '/api/knowledge' && req.method === 'GET') {
        const results = await store.searchKnowledge({
          query: url.searchParams.get('q') || undefined,
          category: url.searchParams.get('category') || undefined,
          project: url.searchParams.get('project') || undefined,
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
          project: body.project ? String(body.project) : 'general',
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
            project: body.project !== undefined ? String(body.project) : undefined,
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

      if (pathname === '/api/mcp/status' && req.method === 'GET') {
        const settings = await store.getSettings();
        const integrations = checkIntegrationsStatus();
        return sendJson(res, 200, {
          ok: integrations.mcpBuilt,
          dbProvider: settings.dbProvider,
          dbPath: store.dbPath,
          captureMode: settings.captureMode,
          minImportance: settings.minImportance,
          embeddingEnabled: settings.embeddingEnabled,
          ...integrations
        });
      }

      if (pathname === '/api/mcp/logs' && req.method === 'GET') {
        const limit = Number(url.searchParams.get('limit') || 100);
        return sendJson(res, 200, await store.listLogs(limit));
      }

      if (pathname === '/api/mcp/logs' && req.method === 'DELETE') {
        await store.clearLogs();
        return sendJson(res, 200, { cleared: true });
      }

      if (pathname === '/api/mcp/self-test' && req.method === 'POST') {
        const t0 = Date.now();
        if (!fs.existsSync(MCP_SERVER_DIST)) {
          return sendJson(res, 200, {
            ok: false,
            message: 'dist/mcp/server.js not found. Run npm run build first.'
          });
        }
        try {
          const tools = await new Promise<string[]>((resolve, reject) => {
            const child = spawn('node', [MCP_SERVER_DIST], {
              stdio: ['pipe', 'pipe', 'pipe']
            });
            let buf = '';
            const timer = setTimeout(() => {
              child.kill();
              reject(new Error('MCP self-test timeout'));
            }, 4000);

            child.stdout.on('data', (chunk) => {
              buf += chunk.toString('utf-8');
              const lines = buf.split('\n');
              buf = lines.pop() || '';
              for (const line of lines) {
                if (!line.trim()) continue;
                try {
                  const msg = JSON.parse(line);
                  if (msg.id === 2 && msg.result?.tools) {
                    clearTimeout(timer);
                    child.kill();
                    resolve(msg.result.tools.map((t: { name: string }) => t.name));
                  }
                } catch {
                  // ignore partial
                }
              }
            });
            child.on('error', (err) => {
              clearTimeout(timer);
              reject(err);
            });
            child.stdin.write(
              JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                method: 'initialize',
                params: {
                  protocolVersion: '2024-11-05',
                  capabilities: {},
                  clientInfo: { name: 'web-self-test', version: '1.0.0' }
                }
              }) + '\n'
            );
            setTimeout(() => {
              child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
              child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
            }, 250);
          });
          const duration_ms = Date.now() - t0;
          await store.logEvent({
            source: 'system',
            agent: 'web-ui',
            tool_name: 'mcp_self_test',
            status: 'ok',
            summary: `MCP stdio handshake OK (${tools.length} tools ready)`,
            duration_ms
          });
          return sendJson(res, 200, {
            ok: true,
            toolsCount: tools.length,
            tools,
            duration_ms,
            message: `MCP stdio handshake OK — ${tools.length} tools in ${duration_ms}ms`
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          await store.logEvent({
            source: 'system',
            agent: 'web-ui',
            tool_name: 'mcp_self_test',
            status: 'error',
            summary: msg,
            duration_ms: Date.now() - t0
          });
          return sendJson(res, 200, { ok: false, message: msg });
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
    } finally {
      if (req.method && ['POST', 'PATCH', 'PUT', 'DELETE'].includes(req.method) && res.statusCode < 400) {
        broadcastSync(req.url || 'mutation');
      }
    }
  });

  const wss = new WebSocketServer({ server, path: '/ws' });
  const broadcastSync = (reason: string) => {
    const msg = JSON.stringify({ type: 'sync', reason, timestamp: Date.now() });
    for (const client of wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(msg);
      }
    }
  };

  // Watch SQLite DB & WAL file so external MCP servers/hooks trigger instant WS push
  let dbWatcher: fs.FSWatcher | null = null;
  let watchTimer: NodeJS.Timeout | null = null;
  const setupDbWatcher = () => {
    if (dbWatcher) {
      dbWatcher.close();
      dbWatcher = null;
    }
    if (store.dbPath.startsWith('postgres')) return;
    try {
      const dir = path.dirname(store.dbPath);
      const base = path.basename(store.dbPath);
      if (fs.existsSync(dir)) {
        dbWatcher = fs.watch(dir, (_event, filename) => {
          if (filename && filename.startsWith(base)) {
            if (watchTimer) clearTimeout(watchTimer);
            watchTimer = setTimeout(() => broadcastSync('external_db_write'), 150);
          }
        });
      }
    } catch {
      // Ignore watcher errors on unsupported FS
    }
  };
  setupDbWatcher();

  server.on('close', () => {
    if (watchTimer) clearTimeout(watchTimer);
    if (dbWatcher) dbWatcher.close();
    wss.close();
  });

  return server;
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
