#!/usr/bin/env node
import path from 'node:path';
import { createActiveStore } from '../dist/db/factory.js';

async function main() {
  const start = Date.now();
  let raw = '';
  for await (const chunk of process.stdin) {
    raw += chunk;
  }

  let input = {};
  try {
    input = raw.trim() ? JSON.parse(raw) : {};
  } catch {
    input = {};
  }

  const cwd = input.cwd || process.cwd();
  const project = path.basename(cwd) || 'general';

  const store = await createActiveStore();
  const settings = await store.getSettings();

  if (settings.captureMode === 'off') {
    await store.close();
    process.exit(0);
  }

  // Layer 1 Progressive Disclosure: top Critical/High titles for current project
  const projectItems = await store.searchKnowledge({ project, limit: 8 });
  const prioritized = projectItems
    .filter((k) => k.importance === 'critical' || k.importance === 'high')
    .slice(0, 6);

  if (prioritized.length === 0) {
    await store.logEvent({
      source: 'hook',
      agent: 'session-start',
      tool_name: 'session_start_hook',
      status: 'skip',
      summary: `No Critical/High knowledge for project "${project}"`,
      duration_ms: Date.now() - start
    });
    await store.close();
    process.exit(0);
  }

  const lines = prioritized.map((k) => {
    const estTokens = Math.max(20, Math.ceil((k.title.length + k.summary.length + k.content.length) / 4));
    return `- [${k.importance.toUpperCase()} | ${k.category} | ~${estTokens}t | id:${k.id.slice(0, 8)}] ${k.title}: ${k.summary}`;
  });

  await store.logEvent({
    source: 'hook',
    agent: 'session-start',
    tool_name: 'session_start_hook',
    status: 'ok',
    summary: `Injected ${prioritized.length} items for project "${project}"`,
    duration_ms: Date.now() - start
  });
  await store.close();

  const output = {
    systemMessage:
      `[knowledge-mcp | project=${project}] Milestone context (use get_knowledge_detail if you need full details):\n` +
      lines.join('\n')
  };

  process.stdout.write(JSON.stringify(output));
}

main().catch(() => process.exit(0));
