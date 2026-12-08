#!/usr/bin/env node
/**
 * Search benchmark for knowledge-mcp (latency + recall).
 *
 * Usage:
 *   node scripts/bench.mjs [--sizes 1000,5000,20000] [--dim 768] [--queries 100] [--json out.json]
 *
 * What it measures
 *  - latency: p50 / p95 of searchKnowledge() over N seeded nodes, FTS-only and hybrid.
 *  - recall@5 / MRR on a synthetic eval set where queries use synonyms of the words in the
 *    target node (so pure keyword search is expected to struggle).
 *
 * IMPORTANT: the embedder here is a local fake (concept bag + noise), served on a loopback
 * HTTP endpoint that mimics Ollama /api/embeddings. It validates plumbing, ranking fusion
 * and latency. It says NOTHING about the quality of a real embedding model.
 */
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import { KnowledgeStore } from '../dist/db/store.js';

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, cur, i, arr) => {
    if (cur.startsWith('--')) acc.push([cur.slice(2), arr[i + 1] && !arr[i + 1].startsWith('--') ? arr[i + 1] : 'true']);
    return acc;
  }, [])
);
const SIZES = (args.sizes || '1000,5000,20000').split(',').map(Number);
const DIM = Number(args.dim || 768);
const NQ = Number(args.queries || 100);
const NOISE = Number(args.noise || 0.6);
const CONCEPTS = 80;
const FORMS = ['a', 'b', 'c']; // node text uses a|b, queries use c (+ one overlapping word)

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s |= 0;
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function gauss(r) {
  return Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r());
}

// concept vectors (shared by fake embedder)
const conceptVec = Array.from({ length: CONCEPTS }, (_, i) => {
  const r = rng(1000 + i);
  return Float32Array.from({ length: DIM }, () => gauss(r));
});
const wordToConcept = new Map();
for (let i = 0; i < CONCEPTS; i++) for (const f of FORMS) wordToConcept.set(`kw${i}${f}`, i);

function embedText(text, seed) {
  const v = new Float32Array(DIM);
  for (const w of text.toLowerCase().split(/[^a-z0-9]+/)) {
    const c = wordToConcept.get(w);
    if (c !== undefined) for (let d = 0; d < DIM; d++) v[d] += conceptVec[c][d];
  }
  const r = rng(seed);
  let n = 0;
  for (let d = 0; d < DIM; d++) n += v[d] * v[d];
  n = Math.sqrt(n) || 1;
  for (let d = 0; d < DIM; d++) v[d] = v[d] / n + (NOISE / Math.sqrt(DIM)) * gauss(r);
  return Array.from(v);
}
function hashStr(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

function startFakeEmbedder() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const j = JSON.parse(body || '{}');
        const text = String(j.prompt ?? j.input ?? '');
        const emb = embedText(text, hashStr(text));
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ embedding: emb, data: [{ embedding: emb }] }));
      });
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
  });
}

function buildCorpus(n) {
  const r = rng(42);
  const filler = Array.from({ length: 200 }, (_, i) => `filler${i}`);
  const nodes = [];
  const now = new Date().toISOString();
  for (let i = 0; i < n; i++) {
    const picks = new Set();
    while (picks.size < 4) picks.add(Math.floor(r() * CONCEPTS));
    const concepts = [...picks];
    const words = concepts.map((c) => `kw${c}${r() < 0.5 ? 'a' : 'b'}`);
    const fill = Array.from({ length: 12 }, () => filler[Math.floor(r() * filler.length)]);
    const text = [...words, ...fill].sort(() => r() - 0.5).join(' ');
    nodes.push({ i, concepts, words, text });
  }
  return nodes.map((n) => ({
    meta: n,
    item: {
      id: `bench-${n.i}`,
      title: `Note ${n.i}`,
      summary: n.text.slice(0, 80),
      content: n.text,
      category: 'architecture',
      project: 'general',
      importance: 'medium',
      tags: [],
      source_agent: 'manual',
      source_session: null,
      embedding: null,
      created_at: now,
      updated_at: now
    }
  }));
}

function buildQueries(corpus, count) {
  const r = rng(7);
  const out = [];
  for (let q = 0; q < count; q++) {
    const target = corpus[Math.floor(r() * corpus.length)].meta;
    const pick = [...target.concepts].sort(() => r() - 0.5).slice(0, 3);
    // 2 concepts via synonym form c (no lexical overlap), 1 via original word
    const text = [`kw${pick[0]}c`, `kw${pick[1]}c`, target.words[target.concepts.indexOf(pick[2])]].join(' ');
    out.push({ query: text, expect: `bench-${target.i}` });
  }
  return out;
}

function pct(arr, p) {
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
}

async function evalMode(store, queries, limit = 5) {
  let hit = 0;
  let rr = 0;
  const lat = [];
  for (const { query, expect } of queries) {
    const t0 = performance.now();
    const res = await store.searchKnowledge({ query, limit });
    lat.push(performance.now() - t0);
    const rank = res.findIndex((x) => x.id === expect);
    if (rank >= 0) {
      hit++;
      rr += 1 / (rank + 1);
    }
  }
  return {
    recall_at_5: +(hit / queries.length).toFixed(3),
    mrr: +(rr / queries.length).toFixed(3),
    p50_ms: +pct(lat, 50).toFixed(1),
    p95_ms: +pct(lat, 95).toFixed(1)
  };
}

const { server, url } = await startFakeEmbedder();
const results = [];
for (const n of SIZES) {
  const tmp = path.join(os.tmpdir(), `kmcp-bench-${n}-${Date.now()}.db`);
  const store = new KnowledgeStore(tmp);
  const corpus = buildCorpus(n);
  const t0 = performance.now();
  // Pre-compute embeddings locally (same function as the HTTP endpoint) to seed quickly.
  const snapshot = {
    categories: [],
    knowledge: corpus.map((c) => ({
      ...c.item,
      embedding: embedText(`${c.item.title}\n${c.item.summary}\n${c.item.content}`, hashStr(c.item.id))
    })),
    links: [],
    settings: {}
  };
  await store.importSnapshot(snapshot);
  const seedMs = performance.now() - t0;
  const queries = buildQueries(corpus, NQ);

  store.updateSettings({ embeddingEnabled: false, embeddingProvider: 'none' });
  const fts = await evalMode(store, queries);

  store.updateSettings({
    embeddingEnabled: true,
    embeddingProvider: 'ollama',
    embeddingEndpoint: url,
    embeddingModel: 'fake'
  });
  const hybrid = await evalMode(store, queries);

  results.push({ nodes: n, dim: DIM, seed_ms: Math.round(seedMs), fts_only: fts, hybrid });
  store.close();
  for (const ext of ['', '-wal', '-shm']) fs.rmSync(tmp + ext, { force: true });
}
server.close();

console.log('\nknowledge-mcp bench (fake embedder, noise=' + NOISE + ', ' + NQ + ' queries)\n');
console.log('nodes   mode      recall@5   MRR     p50(ms)  p95(ms)');
for (const r of results) {
  for (const [mode, m] of [['fts', r.fts_only], ['hybrid', r.hybrid]]) {
    console.log(
      `${String(r.nodes).padEnd(7)} ${mode.padEnd(9)} ${String(m.recall_at_5).padEnd(10)} ${String(m.mrr).padEnd(7)} ${String(m.p50_ms).padEnd(8)} ${m.p95_ms}`
    );
  }
}
if (args.json) fs.writeFileSync(args.json, JSON.stringify(results, null, 2));
