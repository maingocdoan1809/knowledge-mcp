import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { IKnowledgeStore } from './repository.js';
import { KnowledgeStore } from './store.js';
import { PostgresStore } from './postgres-store.js';
import type { AppSettings, DbProvider } from './types.js';

export interface BootstrapConfig {
  dbProvider: DbProvider;
  sqlitePath?: string;
  postgresUrl?: string;
}

const BOOTSTRAP_PATH = path.join(os.homedir(), '.knowledge-mcp', 'bootstrap.json');

export function readBootstrapConfig(): BootstrapConfig {
  const envProvider = process.env.KNOWLEDGE_MCP_DB_PROVIDER as DbProvider | undefined;
  const envPgUrl = process.env.KNOWLEDGE_MCP_POSTGRES_URL;
  if (envProvider === 'postgres' && envPgUrl) {
    return { dbProvider: 'postgres', postgresUrl: envPgUrl };
  }
  if (fs.existsSync(BOOTSTRAP_PATH)) {
    try {
      return JSON.parse(fs.readFileSync(BOOTSTRAP_PATH, 'utf-8')) as BootstrapConfig;
    } catch {
      // fallback
    }
  }
  return { dbProvider: 'sqlite' };
}

export function writeBootstrapConfig(settings: Partial<AppSettings>): void {
  fs.mkdirSync(path.dirname(BOOTSTRAP_PATH), { recursive: true });
  const prev = readBootstrapConfig();
  const next: BootstrapConfig = {
    dbProvider: settings.dbProvider ?? prev.dbProvider,
    sqlitePath: settings.sqlitePath ?? prev.sqlitePath,
    postgresUrl: settings.postgresUrl ?? prev.postgresUrl
  };
  fs.writeFileSync(BOOTSTRAP_PATH, JSON.stringify(next, null, 2), 'utf-8');
}

export async function createActiveStore(override?: BootstrapConfig): Promise<IKnowledgeStore> {
  const cfg = override ?? readBootstrapConfig();
  if (cfg.dbProvider === 'postgres' && cfg.postgresUrl) {
    const pgStore = new PostgresStore(cfg.postgresUrl);
    await pgStore.init();
    return pgStore;
  }
  return new KnowledgeStore(cfg.sqlitePath || undefined);
}
