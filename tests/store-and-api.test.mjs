import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { KnowledgeStore, importanceMeetsThreshold } from '../dist/db/store.js';
import { createWebServer } from '../dist/web/server.js';

function tempDbPath() {
  return path.join(os.tmpdir(), `knowledge-mcp-test-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
}

test('KnowledgeStore CRUD, FTS5 search, links, and threshold evaluation', async () => {
  const dbPath = tempDbPath();
  const store = new KnowledgeStore(dbPath);

  try {
    // Threshold check
    assert.equal(importanceMeetsThreshold('critical', 'high'), true);
    assert.equal(importanceMeetsThreshold('high', 'high'), true);
    assert.equal(importanceMeetsThreshold('medium', 'high'), false);

    // Create two knowledge items
    const k1 = await store.createKnowledge({
      title: 'SQLite WAL mode for concurrent MCP and Web UI',
      summary: 'Enable WAL mode so MCP server and Web UI never lock each other.',
      content: 'Using PRAGMA journal_mode = WAL allows concurrent reads and non-blocking writes.',
      category: 'architecture',
      importance: 'critical',
      tags: ['sqlite', 'wal', 'concurrency'],
      source_agent: 'claude'
    });

    const k2 = await store.createKnowledge({
      title: 'Minimal Tonal UI Midnight Violet tokens',
      summary: 'Use flat tonal surfaces and semantic color tokens.',
      content: 'Canvas #0E1015, Surface #181B22, Elevated #232733, Primary #7247EA.',
      category: 'pattern',
      importance: 'high',
      tags: ['ui', 'tokens'],
      source_agent: 'codex',
      related_ids: [{ target_id: k1.id, relation: 'relates_to', strength: 0.8 }]
    });

    // FTS5 search
    const found = await store.searchKnowledge({ query: 'WAL concurrent' });
    assert.equal(found.length, 1);
    assert.equal(found[0].id, k1.id);

    // Graph data
    const graph = store.getGraphData();
    assert.equal(graph.nodes.length, 2);
    assert.equal(graph.edges.length, 1);
    assert.equal(graph.edges[0].source_id, k2.id);
    assert.equal(graph.edges[0].target_id, k1.id);

    // Update & settings
    const updated = await store.updateKnowledge(k2.id, { importance: 'critical' });
    assert.equal(updated?.importance, 'critical');

    const newSettings = store.updateSettings({ captureMode: 'auto', embeddingEnabled: false });
    assert.equal(newSettings.captureMode, 'auto');
    assert.equal(newSettings.embeddingEnabled, false);

    // Delete
    const deleted = await store.deleteKnowledge(k1.id);
    assert.equal(deleted, true);
    assert.equal(store.getGraphData().edges.length, 0);
  } finally {
    store.close();
    fs.rmSync(dbPath, { force: true });
    fs.rmSync(`${dbPath}-wal`, { force: true });
    fs.rmSync(`${dbPath}-shm`, { force: true });
  }
});

test('Web HTTP API serves UI and handles CRUD + diagnostics', async () => {
  const dbPath = tempDbPath();
  const store = new KnowledgeStore(dbPath);
  const server = createWebServer(store);

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('Knowledge MCP'));

    const createRes = await fetch(`${baseUrl}/api/knowledge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'API Test Milestone',
        summary: 'Verified REST endpoint',
        content: 'Full details of API test milestone.',
        category: 'tooling',
        importance: 'high',
        tags: ['test']
      })
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.ok(created.id);

    const testDbRes = await fetch(`${baseUrl}/api/settings/test-db`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dbProvider: 'sqlite', sqlitePath: dbPath })
    });
    const dbCheck = await testDbRes.json();
    assert.equal(dbCheck.ok, true);

    const testEmbedRes = await fetch(`${baseUrl}/api/settings/test-embed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ embeddingEnabled: false })
    });
    const embedCheck = await testEmbedRes.json();
    assert.equal(embedCheck.ok, true);

    // Quick-edit category rename cascades to knowledge
    const cats = await (await fetch(`${baseUrl}/api/categories`)).json();
    const toolingCat = cats.find((c) => c.name === 'tooling');
    assert.ok(toolingCat);
    const patchCatRes = await fetch(`${baseUrl}/api/categories/${toolingCat.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'devtools', description: 'Developer tooling' })
    });
    assert.equal(patchCatRes.status, 200);
    const updatedItem = await (await fetch(`${baseUrl}/api/knowledge/${created.id}`)).json();
    assert.equal(updatedItem.knowledge.category, 'devtools');

    // Database migration endpoint copies categories & knowledge cleanly
    const targetDb = tempDbPath();
    const migRes = await fetch(`${baseUrl}/api/settings/migrate-db`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dbProvider: 'sqlite', sqlitePath: targetDb })
    });
    const migJson = await migRes.json();
    assert.equal(migJson.ok, true);
    assert.ok(migJson.counts.knowledge >= 1);
    fs.rmSync(targetDb, { force: true });
    fs.rmSync(`${targetDb}-wal`, { force: true });
    fs.rmSync(`${targetDb}-shm`, { force: true });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    store.close();
    fs.rmSync(dbPath, { force: true });
    fs.rmSync(`${dbPath}-wal`, { force: true });
    fs.rmSync(`${dbPath}-shm`, { force: true });
  }
});

test('MCP stdio server lists tools and evaluates session knowledge', async () => {
  const dbPath = tempDbPath();
  const serverPath = path.resolve('dist/mcp/server.js');
  const child = spawn('node', [serverPath], {
    env: { ...process.env, KNOWLEDGE_MCP_DB_PATH: dbPath },
    stdio: ['pipe', 'pipe', 'pipe']
  });

  const responses = [];
  let buffer = '';
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf-8');
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';
    for (const line of lines) {
      if (line.trim()) responses.push(JSON.parse(line));
    }
  });

  function send(msg) {
    child.stdin.write(JSON.stringify(msg) + '\n');
  }

  try {
    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'test-client', version: '1.0.0' }
      }
    });

    await new Promise((r) => setTimeout(r, 400));
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    send({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'evaluate_session_knowledge',
        arguments: {
          candidate_title: 'Use MCP stdio transport',
          candidate_summary: 'Verified stdio handshake works cleanly.',
          candidate_category: 'tooling',
          candidate_importance: 'high',
          reasoning: 'Important integration verification'
        }
      }
    });

    await new Promise((r) => setTimeout(r, 500));

    const toolsResp = responses.find((r) => r.id === 2);
    assert.ok(toolsResp, 'Expected tools/list response');
    const toolNames = toolsResp.result.tools.map((t) => t.name);
    assert.ok(toolNames.includes('evaluate_session_knowledge'));
    assert.ok(toolNames.includes('save_knowledge'));
    assert.ok(toolNames.includes('link_knowledge'));

    const evalResp = responses.find((r) => r.id === 3);
    assert.ok(evalResp, 'Expected evaluate_session_knowledge response');
    const parsedEval = JSON.parse(evalResp.result.content[0].text);
    assert.equal(parsedEval.action, 'ask_user');
  } finally {
    const exitPromise = new Promise((resolve) => child.once('exit', resolve));
    child.kill();
    await exitPromise;
    fs.rmSync(dbPath, { force: true });
    fs.rmSync(`${dbPath}-wal`, { force: true });
    fs.rmSync(`${dbPath}-shm`, { force: true });
  }
});
