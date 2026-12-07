#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const HOME = os.homedir();

const MCP_ENTRY = path.join(ROOT, 'dist', 'mcp', 'server.js');
const HOOK_ENTRY = path.join(ROOT, 'hooks', 'claude-stop-hook.mjs');
const SKILL_SRC = path.join(ROOT, 'skills', 'knowledge-capture', 'SKILL.md');

function backupAndWrite(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  if (fs.existsSync(filePath)) {
    fs.copyFileSync(filePath, `${filePath}.bak`);
  }
  fs.writeFileSync(filePath, content, 'utf-8');
}

function readJsonSafe(filePath, fallback = {}) {
  if (!fs.existsSync(filePath)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  } catch {
    return fallback;
  }
}

function installSkill(targetDir) {
  const dest = path.join(targetDir, 'knowledge-capture', 'SKILL.md');
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(SKILL_SRC, dest);
  return dest;
}

// 1. Claude Code (~/.claude.json, ~/.claude/settings.json, ~/.claude/skills)
function installClaude() {
  const claudeJsonPath = path.join(HOME, '.claude.json');
  const claudeJson = readJsonSafe(claudeJsonPath, {});
  claudeJson.mcpServers = claudeJson.mcpServers || {};
  claudeJson.mcpServers['knowledge-mcp'] = {
    command: 'node',
    args: [MCP_ENTRY]
  };
  backupAndWrite(claudeJsonPath, JSON.stringify(claudeJson, null, 2));

  const settingsPath = path.join(HOME, '.claude', 'settings.json');
  const settings = readJsonSafe(settingsPath, {});
  settings.hooks = settings.hooks || {};
  settings.hooks.Stop = settings.hooks.Stop || [];
  const hookCmd = `node "${HOOK_ENTRY}"`;
  const alreadyHasHook = settings.hooks.Stop.some(
    (entry) =>
      Array.isArray(entry.hooks) &&
      entry.hooks.some((h) => typeof h.command === 'string' && h.command.includes('claude-stop-hook.mjs'))
  );
  if (!alreadyHasHook) {
    settings.hooks.Stop.push({
      hooks: [{ type: 'command', command: hookCmd }]
    });
  }
  backupAndWrite(settingsPath, JSON.stringify(settings, null, 2));

  const skillPath = installSkill(path.join(HOME, '.claude', 'skills'));
  return { claudeJsonPath, settingsPath, skillPath };
}

// 2. Codex (~/.codex/config.toml, ~/.codex/skills)
function installCodex() {
  const tomlPath = path.join(HOME, '.codex', 'config.toml');
  let toml = fs.existsSync(tomlPath) ? fs.readFileSync(tomlPath, 'utf-8') : '';
  const escapedEntry = MCP_ENTRY.replace(/\\/g, '\\\\');
  const block = `\n[mcp_servers.knowledge-mcp]\ncommand = "node"\nargs = ["${escapedEntry}"]\n`;

  if (!toml.includes('[mcp_servers.knowledge-mcp]')) {
    toml = toml.trimEnd() + '\n' + block;
    backupAndWrite(tomlPath, toml);
  }

  const skillPath = installSkill(path.join(HOME, '.codex', 'skills'));
  return { tomlPath, skillPath };
}

// 3. Copilot (~/.copilot/mcp-config.json, ~/.copilot/skills)
function installCopilot() {
  const mcpPath = path.join(HOME, '.copilot', 'mcp-config.json');
  const cfg = readJsonSafe(mcpPath, { mcpServers: {} });
  cfg.mcpServers = cfg.mcpServers || {};
  cfg.mcpServers['knowledge-mcp'] = {
    type: 'local',
    command: 'node',
    args: [MCP_ENTRY],
    tools: ['*']
  };
  backupAndWrite(mcpPath, JSON.stringify(cfg, null, 2));

  const skillPath = installSkill(path.join(HOME, '.copilot', 'skills'));
  return { mcpPath, skillPath };
}

// 4. Antigravity (~/.gemini/config/mcp_config.json, ~/.agents/hooks.json, ~/.agents/skills)
function installAntigravity() {
  const mcpPath = path.join(HOME, '.gemini', 'config', 'mcp_config.json');
  const cfg = readJsonSafe(mcpPath, { mcpServers: {} });
  cfg.mcpServers = cfg.mcpServers || {};
  cfg.mcpServers['knowledge-mcp'] = {
    command: 'node',
    args: [MCP_ENTRY]
  };
  backupAndWrite(mcpPath, JSON.stringify(cfg, null, 2));

  const hooksPath = path.join(HOME, '.agents', 'hooks.json');
  const hooks = readJsonSafe(hooksPath, {});
  hooks['knowledge-capture'] = {
    Stop: [
      {
        hooks: [{ type: 'command', command: `node "${HOOK_ENTRY}"`, timeout: 10 }]
      }
    ]
  };
  backupAndWrite(hooksPath, JSON.stringify(hooks, null, 2));

  const skillPath = installSkill(path.join(HOME, '.agents', 'skills'));
  return { mcpPath, hooksPath, skillPath };
}

const antigravity = installAntigravity();
const claude = installClaude();
const codex = installCodex();
const copilot = installCopilot();

console.log('Installed knowledge-mcp integrations:');
console.log(JSON.stringify({ antigravity, claude, codex, copilot }, null, 2));
