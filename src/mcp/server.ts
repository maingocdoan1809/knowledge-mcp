#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { importanceMeetsThreshold } from '../db/store.js';
import { createActiveStore } from '../db/factory.js';

const store = await createActiveStore();

const server = new McpServer({
  name: 'knowledge-mcp',
  version: '1.0.0'
});

const ImportanceEnum = z.enum(['critical', 'high', 'medium', 'low']);
const RelationEnum = z.enum(['relates_to', 'builds_on', 'contradicts', 'supersedes', 'part_of']);
const SourceAgentEnum = z.enum(['claude', 'codex', 'copilot', 'antigravity', 'manual']);

server.tool(
  'get_capture_settings',
  'Get current knowledge capture settings (captureMode: ask | auto | off, minImportance, dbProvider, embeddingEnabled).',
  {},
  async () => {
    const settings = await store.getSettings();
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              captureMode: settings.captureMode,
              minImportance: settings.minImportance,
              autoLinkOnSave: settings.autoLinkOnSave,
              dbProvider: settings.dbProvider,
              embeddingEnabled: settings.embeddingEnabled,
              webUiUrl: `http://127.0.0.1:${settings.webPort}`
            },
            null,
            2
          )
        }
      ]
    };
  }
);

server.tool(
  'get_project_briefing',
  'Progressive Disclosure (Layer 1): Get a lightweight index of top Critical/High milestone knowledge for a project (with token estimates). Ideal at session start for clients without native hooks.',
  {
    project: z.string().default('general').describe('Project or workspace folder name'),
    limit: z.number().int().min(1).max(20).default(8)
  },
  async ({ project, limit }) => {
    const t0 = Date.now();
    const items = await store.searchKnowledge({ project, limit: limit * 2 });
    const prioritized = items
      .filter((k) => k.importance === 'critical' || k.importance === 'high')
      .slice(0, limit);

    const briefing = prioritized.map((k) => ({
      id: k.id,
      title: k.title,
      summary: k.summary,
      category: k.category,
      importance: k.importance,
      token_estimate: Math.max(20, Math.ceil((k.title.length + k.summary.length + k.content.length) / 4))
    }));

    await store.logEvent({
      source: 'mcp',
      agent: 'mcp-client',
      tool_name: 'get_project_briefing',
      status: briefing.length > 0 ? 'ok' : 'skip',
      summary: `Briefing for "${project}" -> ${briefing.length} items`,
      duration_ms: Date.now() - t0
    });

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({ project, count: briefing.length, items: briefing }, null, 2)
        }
      ]
    };
  }
);

server.tool(
  'evaluate_session_knowledge',
  'Evaluate whether a session milestone or breakthrough is worth saving, check for duplicates/related nodes, and return whether to skip, ask the user, or auto-save.',
  {
    candidate_title: z.string().min(3).describe('Concise title of the milestone insight'),
    candidate_summary: z.string().min(10).describe('1-2 sentence summary of why this matters'),
    candidate_category: z.string().default('architecture').describe('Category name (e.g., architecture, decision, bugfix, pattern, workflow, domain, tooling)'),
    candidate_importance: ImportanceEnum.describe('Importance level: critical, high, medium, or low'),
    reasoning: z.string().describe('Why this is a breakthrough/milestone rather than routine chatter')
  },
  async ({ candidate_title, candidate_summary, candidate_category, candidate_importance, reasoning }) => {
    const t0 = Date.now();
    const settings = await store.getSettings();
    const meetsThreshold = importanceMeetsThreshold(candidate_importance, settings.minImportance);

    const related = await store.searchKnowledge({
      query: `${candidate_title} ${candidate_summary}`,
      limit: 5
    });

    let action: 'skip' | 'ask_user' | 'auto_save' = 'skip';
    let instruction = '';

    if (settings.captureMode === 'off') {
      action = 'skip';
      instruction = 'Knowledge capture is currently turned OFF in settings. Do not save or ask the user.';
    } else if (!meetsThreshold) {
      action = 'skip';
      instruction = `Candidate importance (${candidate_importance}) is below minimum threshold (${settings.minImportance}). Skip saving and do not interrupt the user.`;
    } else if (settings.captureMode === 'auto') {
      action = 'auto_save';
      instruction =
        'Capture mode is AUTO. Call save_knowledge now (linking any relevant existing IDs below if appropriate) and briefly inform the user what was saved.';
    } else {
      action = 'ask_user';
      instruction =
        'Capture mode is ASK. Ask the user concisely if they want to save this milestone knowledge (mention title, category, importance). Only call save_knowledge if they confirm.';
    }

    await store.logEvent({
      source: 'mcp',
      agent: 'mcp-client',
      tool_name: 'evaluate_session_knowledge',
      status: action === 'ask_user' ? 'ask' : action === 'auto_save' ? 'auto' : 'skip',
      summary: `${candidate_title} [${candidate_category}/${candidate_importance}] -> ${action}`,
      duration_ms: Date.now() - t0
    });

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              action,
              instruction,
              captureMode: settings.captureMode,
              minImportance: settings.minImportance,
              candidate: {
                title: candidate_title,
                summary: candidate_summary,
                category: candidate_category,
                importance: candidate_importance,
                reasoning
              },
              existing_related_nodes: related.map((r) => ({
                id: r.id,
                title: r.title,
                category: r.category,
                importance: r.importance,
                score: r.score
              }))
            },
            null,
            2
          )
        }
      ]
    };
  }
);

server.tool(
  'save_knowledge',
  'Save a high-value milestone knowledge entry with category, importance, tags, and optional graph links.',
  {
    title: z.string().min(3),
    summary: z.string().min(5),
    content: z.string().min(10).describe('Full structured details, root cause, or decision rationale'),
    category: z.string().default('architecture'),
    project: z.string().default('general').describe('Project or repository name (e.g. odoo-test, excel-partner, knowledge-mcp)'),
    importance: ImportanceEnum.default('high'),
    tags: z.array(z.string()).default([]),
    source_agent: SourceAgentEnum.default('claude'),
    source_session: z.string().optional(),
    related_ids: z
      .array(
        z.object({
          target_id: z.string(),
          relation: RelationEnum.default('relates_to'),
          strength: z.number().min(0.1).max(1).default(0.75),
          note: z.string().optional()
        })
      )
      .optional()
  },
  async (args) => {
    const t0 = Date.now();
    const item = await store.createKnowledge({
      title: args.title,
      summary: args.summary,
      content: args.content,
      category: args.category,
      project: args.project,
      importance: args.importance,
      tags: args.tags,
      source_agent: args.source_agent,
      source_session: args.source_session ?? null,
      related_ids: args.related_ids
    });

    const links = await store.getLinksForNode(item.id);
    await store.logEvent({
      source: 'mcp',
      agent: args.source_agent,
      tool_name: 'save_knowledge',
      status: 'ok',
      summary: `Saved "${item.title}" (${item.category}/${item.importance}, ${links.length} links)`,
      duration_ms: Date.now() - t0
    });
    const { embedding: _drop, ...safeItem } = item;

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              saved: true,
              knowledge: safeItem,
              links_created: links.length
            },
            null,
            2
          )
        }
      ]
    };
  }
);

server.tool(
  'search_knowledge',
  'Search saved milestone knowledge using full-text search (and optional vector similarity if enabled) plus category/importance filters.',
  {
    query: z.string().optional(),
    category: z.string().optional(),
    project: z.string().optional(),
    importance: ImportanceEnum.optional(),
    source_agent: SourceAgentEnum.optional(),
    limit: z.number().int().min(1).max(50).default(15)
  },
  async (args) => {
    const t0 = Date.now();
    const results = await store.searchKnowledge(args);
    await store.logEvent({
      source: 'mcp',
      agent: args.source_agent ?? 'mcp-client',
      tool_name: 'search_knowledge',
      status: 'ok',
      summary: `Query "${args.query || '*'}" -> ${results.length} hits`,
      duration_ms: Date.now() - t0
    });
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            results.map(({ embedding: _drop, ...rest }) => ({
              ...rest,
              token_estimate: Math.max(20, Math.ceil((rest.title.length + rest.summary.length + rest.content.length) / 4))
            })),
            null,
            2
          )
        }
      ]
    };
  }
);

server.tool(
  'get_knowledge_detail',
  'Get full details of a knowledge node and its connected graph links.',
  {
    id: z.string()
  },
  async ({ id }) => {
    const item = await store.getKnowledge(id);
    if (!item) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Knowledge not found: ${id}` }]
      };
    }
    const rawLinks = await store.getLinksForNode(id);
    const links = await Promise.all(
      rawLinks.map(async (l) => {
        const otherId = l.source_id === id ? l.target_id : l.source_id;
        const other = await store.getKnowledge(otherId);
        return {
          ...l,
          connected_title: other?.title ?? '(unknown)',
          connected_category: other?.category ?? ''
        };
      })
    );
    const { embedding: _drop, ...safeItem } = item;
    return {
      content: [{ type: 'text', text: JSON.stringify({ knowledge: safeItem, links }, null, 2) }]
    };
  }
);

server.tool(
  'link_knowledge',
  'Create or update a typed relationship edge between two knowledge nodes in the knowledge graph.',
  {
    source_id: z.string(),
    target_id: z.string(),
    relation: RelationEnum.default('relates_to'),
    strength: z.number().min(0.1).max(1).default(0.75),
    note: z.string().optional()
  },
  async (args) => {
    const link = await store.createLink(args);
    return {
      content: [{ type: 'text', text: JSON.stringify({ linked: true, link }, null, 2) }]
    };
  }
);

server.tool(
  'update_knowledge',
  'Update an existing knowledge entry.',
  {
    id: z.string(),
    title: z.string().optional(),
    summary: z.string().optional(),
    content: z.string().optional(),
    category: z.string().optional(),
    project: z.string().optional(),
    importance: ImportanceEnum.optional(),
    tags: z.array(z.string()).optional()
  },
  async ({ id, ...patch }) => {
    const updated = await store.updateKnowledge(id, patch);
    if (!updated) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Knowledge not found: ${id}` }]
      };
    }
    const { embedding: _drop, ...safeItem } = updated;
    return {
      content: [{ type: 'text', text: JSON.stringify({ updated: true, knowledge: safeItem }, null, 2) }]
    };
  }
);

server.tool(
  'delete_knowledge',
  'Delete a knowledge entry by ID.',
  {
    id: z.string()
  },
  async ({ id }) => {
    const deleted = await store.deleteKnowledge(id);
    return {
      content: [{ type: 'text', text: JSON.stringify({ deleted, id }) }]
    };
  }
);

server.tool(
  'list_categories',
  'List all knowledge categories and item counts.',
  {},
  async () => {
    return {
      content: [{ type: 'text', text: JSON.stringify(await store.listCategories(), null, 2) }]
    };
  }
);

server.prompt(
  'session-end-knowledge-check',
  'Evaluate whether the current session produced a breakthrough or milestone worth saving to the knowledge graph.',
  {},
  async () => ({
    messages: [
      {
        role: 'user',
        content: {
          type: 'text',
          text: [
            'Review the current conversation. Did we discover a genuine milestone, architectural decision, non-obvious bug root cause, or reusable domain/workflow pattern?',
            'Do NOT save routine edits, trivial Q&A, or temporary debugging.',
            'If YES, call evaluate_session_knowledge first and follow its returned action (ask_user, auto_save, or skip).',
            'If NO, do not interrupt the user.'
          ].join(' ')
        }
      }
    ]
  })
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error('knowledge-mcp fatal error:', err);
  process.exit(1);
});
