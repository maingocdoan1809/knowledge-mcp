#!/usr/bin/env node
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

  // Prevent infinite Stop-hook loops
  if (input.stop_hook_active) {
    process.exit(0);
  }

  const store = await createActiveStore();
  const settings = await store.getSettings();

  if (settings.captureMode === 'off') {
    await store.logEvent({
      source: 'hook',
      agent: 'claude',
      tool_name: 'claude_stop_hook',
      status: 'skip',
      summary: 'Capture mode is OFF; skipped session-end check.',
      duration_ms: Date.now() - start
    });
    await store.close();
    process.exit(0);
  }

  await store.logEvent({
    source: 'hook',
    agent: 'claude',
    tool_name: 'claude_stop_hook',
    status: 'ok',
    summary: `Injected session-end check (mode=${settings.captureMode}, min=${settings.minImportance}).`,
    duration_ms: Date.now() - start
  });
  await store.close();

  // Emit non-blocking contextual instruction for Claude Code
  const output = {
    systemMessage:
      `[knowledge-mcp | mode=${settings.captureMode}, min=${settings.minImportance}] ` +
      `If this session produced a genuine breakthrough (architecture decision, root-cause bugfix, or reusable pattern), ` +
      `call evaluate_session_knowledge. If nothing milestone-worthy happened, do not ask or save.`
  };

  process.stdout.write(JSON.stringify(output));
}

main().catch(() => process.exit(0));
