#!/usr/bin/env node
import { KnowledgeStore } from '../dist/db/store.js';

async function main() {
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

  const store = new KnowledgeStore();
  const settings = store.getSettings();
  store.close();

  if (settings.captureMode === 'off') {
    process.exit(0);
  }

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
