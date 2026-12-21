#!/usr/bin/env node
/**
 * Antigravity Babysit — Zero-dependency MCP App server.
 * Speaks JSON-RPC 2.0 over stdio (MCP protocol) and serves:
 *   - Tool: `babysit_panel` — opens the rich in-app Babysit UI (inline card, aux pane, and left sidebar global view)
 *   - App-only tools: babysit_list, babysit_toggle, babysit_remove, babysit_recover, babysit_configure, babysit_status
 *   - Model-facing tools: babysit_session, babysit_list_sessions, babysit_pause_session
 *   - Resource: `ui://antigravity-babysit/panel.html` (MIME: text/html;profile=mcp-app)
 *
 * Works with ZERO external npm dependencies — anyone can run it straight from GitHub.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const APP_URI = 'ui://antigravity-babysit/panel.html';

const PANEL_META = {
  ui: { resourceUri: APP_URI },
  'com.google.antigravity/ui': {
    entrypoints: [
      { type: 'aux_pane', title: 'Babysit', hideFloatingComposer: false },
      { type: 'global', title: 'Babysit' },
    ],
  },
};

const APP_ONLY_META = { ui: { visibility: ['app'] } };

function getHomeDir() {
  return process.env.HOME || os.homedir();
}

function getConfigDir() {
  if (process.env.AGY_BABYSIT_HOME) return path.resolve(process.env.AGY_BABYSIT_HOME);
  const xdg = process.env.XDG_CONFIG_HOME;
  return path.join(xdg ? path.resolve(xdg) : path.join(getHomeDir(), '.config'), 'agy-babysit');
}

function getStateDir() {
  if (process.env.AGY_BABYSIT_HOME) return path.resolve(process.env.AGY_BABYSIT_HOME);
  const xdg = process.env.XDG_STATE_HOME;
  return path.join(xdg ? path.resolve(xdg) : path.join(getHomeDir(), '.local', 'state'), 'agy-babysit');
}

function loadDaemonConfig() {
  const defaults = { host: '127.0.0.1', port: 4789 };
  try {
    const file = path.join(getConfigDir(), 'config.json');
    if (!fs.existsSync(file)) return defaults;
    const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    return {
      host: cfg?.server?.host || defaults.host,
      port: Number(cfg?.server?.port) || defaults.port,
    };
  } catch {
    return defaults;
  }
}

async function daemonFetch(endpoint, { method = 'GET', body = null, timeoutMs = 4000 } = {}) {
  const { host, port } = loadDaemonConfig();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`http://${host}:${port}${endpoint}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const text = await res.text();
    let json = {};
    try { json = text ? JSON.parse(text) : {}; } catch { /* ignore */ }
    if (!res.ok) throw new Error(json?.error || `Daemon HTTP ${res.status}`);
    return json;
  } finally {
    clearTimeout(timer);
  }
}

async function isDaemonOnline() {
  try {
    await daemonFetch('/api/health', { timeoutMs: 1500 });
    return true;
  } catch {
    return false;
  }
}

function loadPanelHtml() {
  const candidates = [
    process.env.BABYSIT_PANEL_HTML,
    path.join(__dirname, 'panel.html'),
    path.join(__dirname, '..', 'panel.html'),
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return fs.readFileSync(p, 'utf8');
  }
  return `<!doctype html><html><body style="font-family:system-ui;padding:16px;background:#0b1220;color:#eef2ff"><h3>Babysit panel HTML missing</h3></body></html>`;
}

const TOOLS = [
  {
    name: 'babysit_panel',
    title: 'Open Babysit Panel',
    description: 'Open the interactive Babysit control panel. Lists all Antigravity sessions and lets the user enable, pause, or recover Babysit with a single click. Available in the side pane, left sidebar, and inline in chat.',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string', description: 'Optional conversation ID to highlight as current' },
        title: { type: 'string', description: 'Optional title for current conversation' },
      },
    },
    _meta: PANEL_META,
    handler: async (args) => {
      const online = await isDaemonOnline();
      const currentConversationId = args?.conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || '';
      const structured = {
        daemonOnline: online,
        currentConversationId,
        title: args?.title || '',
      };
      return {
        content: [{ type: 'text', text: online ? 'Babysit panel ready. Use the interactive panel inside the app to toggle sessions with one click.' : 'Babysit daemon is offline. Start it with: agy-babysit daemon' }],
        structuredContent: structured,
        _meta: { ui: { resourceUri: APP_URI } },
      };
    },
  },
  {
    name: 'babysit_panel_state',
    title: 'Get Babysit Panel State',
    description: 'App-only: returns watchdog status, sessions, and conversations for the Babysit panel UI.',
    inputSchema: {
      type: 'object',
      properties: {
        includeConversations: { type: 'boolean', default: true },
        appDataDir: { type: 'string', default: 'antigravity' },
      },
    },
    _meta: APP_ONLY_META,
    handler: async (args = {}) => {
      const online = await isDaemonOnline();
      if (!online) {
        const structured = { ok: true, daemonOnline: false, status: null, conversations: [] };
        return { content: [{ type: 'text', text: 'Daemon offline' }], structuredContent: structured };
      }
      const status = await daemonFetch('/api/status');
      let conversations = [];
      if (args.includeConversations !== false) {
        const appDataDir = args.appDataDir || 'antigravity';
        const convData = await daemonFetch(`/api/conversations?app=${encodeURIComponent(appDataDir)}&live=1`);
        conversations = convData.conversations || [];
      }
      const structured = {
        ok: true,
        daemonOnline: true,
        currentConversationId: process.env.ANTIGRAVITY_CONVERSATION_ID || '',
        status,
        conversations,
      };
      return {
        content: [{ type: 'text', text: `Logged: ${status.sessions?.length || 0} babysat sessions, ${conversations.length} conversations discovered.` }],
        structuredContent: structured,
      };
    },
  },
  {
    name: 'babysit_panel_toggle',
    title: 'Toggle Babysit for Session',
    description: 'App-only: enable, pause, or remove Babysit for a conversation/session with one click.',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string' },
        sessionId: { type: 'string' },
        enable: { type: 'boolean' },
        remove: { type: 'boolean' },
        title: { type: 'string' },
        primaryModel: { type: 'string' },
        fallbackModels: { type: 'array', items: { type: 'string' } },
        appDataDir: { type: 'string', default: 'antigravity' },
      },
    },
    _meta: APP_ONLY_META,
    handler: async (args = {}) => {
      if (args.remove && args.sessionId) {
        await daemonFetch(`/api/sessions/${args.sessionId}`, { method: 'DELETE' });
        return { content: [{ type: 'text', text: 'Removed' }], structuredContent: { ok: true, action: 'removed' } };
      }
      const status = await daemonFetch('/api/status');
      const sessions = status.sessions || [];
      const existing = sessions.find(
        (s) =>
          (args.sessionId && s.id === args.sessionId) ||
          (args.conversationId && s.conversationId === args.conversationId)
      );
      const enable = args.enable !== false;
      if (enable) {
        if (existing) {
          const res = await daemonFetch(`/api/sessions/${existing.id}/resume`, { method: 'POST' });
          return {
            content: [{ type: 'text', text: `Resumed ${existing.title}` }],
            structuredContent: { ok: true, action: 'resumed', session: res.session },
          };
        }
        const res = await daemonFetch('/api/sessions', {
          method: 'POST',
          body: {
            conversationId: args.conversationId,
            title: args.title || `Session ${String(args.conversationId || '').slice(0, 8)}`,
            primaryModel: args.primaryModel || status?.config?.gateway?.defaultModelId || '',
            fallbackModels: Array.isArray(args.fallbackModels) ? args.fallbackModels : [],
            appDataDir: args.appDataDir || 'antigravity',
          },
        });
        return {
          content: [{ type: 'text', text: `Enabled Babysit for ${res.session.title}` }],
          structuredContent: { ok: true, action: 'created', session: res.session },
        };
      }
      if (existing) {
        await daemonFetch(`/api/sessions/${existing.id}/pause`, { method: 'POST' });
        return {
          content: [{ type: 'text', text: `Paused ${existing.title}` }],
          structuredContent: { ok: true, action: 'paused', sessionId: existing.id },
        };
      }
      return { content: [{ type: 'text', text: 'No matching session' }], structuredContent: { ok: true, action: 'none' } };
    },
  },
  {
    name: 'babysit_panel_recover',
    title: 'Trigger Recovery',
    description: 'App-only: immediately trigger a Babysit recovery turn for a session.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        cause: { type: 'string', default: 'manual' },
      },
      required: ['sessionId'],
    },
    _meta: APP_ONLY_META,
    handler: async (args = {}) => {
      await daemonFetch(`/api/sessions/${args.sessionId}/recover`, {
        method: 'POST',
        body: { cause: args.cause || 'manual' },
      });
      return { content: [{ type: 'text', text: 'Recovery triggered' }], structuredContent: { ok: true } };
    },
  },
  {
    name: 'babysit_panel_configure',
    title: 'Configure Session',
    description: 'App-only: update primary model, fallbacks, or continuation prompt for a babysat session.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        patch: { type: 'object' },
      },
      required: ['sessionId', 'patch'],
    },
    _meta: APP_ONLY_META,
    handler: async (args = {}) => {
      const res = await daemonFetch(`/api/sessions/${args.sessionId}`, {
        method: 'PATCH',
        body: args.patch || {},
      });
      return { content: [{ type: 'text', text: 'Updated' }], structuredContent: { ok: true, session: res.session } };
    },
  },
  {
    name: 'babysit_session',
    title: 'Babysit a Session',
    description: 'Enable Babysit auto-recovery for a specific Antigravity conversation. The original primary model is always tried first, falling back only on errors/limits.',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string', description: 'Conversation ID to babysit (defaults to current conversation)' },
        title: { type: 'string' },
        primaryModel: { type: 'string' },
        fallbackModels: { type: 'array', items: { type: 'string' } },
        appDataDir: { type: 'string', default: 'antigravity' },
      },
    },
    handler: async (args = {}) => {
      const convId = args.conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || '';
      if (!convId) throw new Error('conversationId is required');
      const status = await daemonFetch('/api/status');
      const existing = (status.sessions || []).find((s) => s.conversationId === convId);
      if (existing) {
        const res = await daemonFetch(`/api/sessions/${existing.id}/resume`, { method: 'POST' });
        return { content: [{ type: 'text', text: `Babysit already active/resumed for ${existing.title}.` }], structuredContent: { ok: true, session: res.session } };
      }
      const res = await daemonFetch('/api/sessions', {
        method: 'POST',
        body: {
          conversationId: convId,
          title: args.title || `Session ${convId.slice(0, 8)}`,
          primaryModel: args.primaryModel || status?.config?.gateway?.defaultModelId || '',
          fallbackModels: Array.isArray(args.fallbackModels) ? args.fallbackModels : [],
          appDataDir: args.appDataDir || 'antigravity',
        },
      });
      return { content: [{ type: 'text', text: `Babysit enabled for ${res.session.title} (primary: ${res.session.primaryModel || 'auto'}).` }], structuredContent: { ok: true, session: res.session } };
    },
  },
  {
    name: 'babysit_list_sessions',
    title: 'List Babysat Sessions',
    description: 'List all sessions currently protected by Babysit and their live status.',
    inputSchema: { type: 'object', properties: {} },
    handler: async () => {
      const status = await daemonFetch('/api/status');
      const sessions = status.sessions || [];
      return {
        content: [{ type: 'text', text: sessions.length ? sessions.map((s) => `- ${s.title} [${s.status}] primary=${s.primaryModel || 'auto'}${s.isOnFallback ? ` (fallback: ${s.activeModel})` : ''}`).join('\n') : 'No babysat sessions.' }],
        structuredContent: { ok: true, sessions, probe: status.probe },
      };
    },
  },
  {
    name: 'babysit_pause_session',
    title: 'Pause Babysit Session',
    description: 'Pause Babysit recovery for a session.',
    inputSchema: {
      type: 'object',
      properties: { sessionId: { type: 'string' } },
      required: ['sessionId'],
    },
    handler: async (args = {}) => {
      const res = await daemonFetch(`/api/sessions/${args.sessionId}/pause`, { method: 'POST' });
      return { content: [{ type: 'text', text: `Paused ${res.session.title}.` }], structuredContent: { ok: true, session: res.session } };
    },
  },
];

const TOOL_MAP = new Map(TOOLS.map((t) => [t.name, t]));

function rpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function rpcError(id, code, message, data = undefined) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: '2.0', id, error };
}

function writeMessage(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;

  // Notifications have no id and expect no response
  if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
    return;
  }

  if (method === 'initialize') {
    const result = {
      protocolVersion: params?.protocolVersion || '2025-03-26',
      capabilities: {
        tools: { listChanged: false },
        resources: { subscribe: false, listChanged: false },
      },
      serverInfo: { name: 'babysit', version: '1.0.0' },
    };
    if (id !== undefined) writeMessage(rpcResult(id, result));
    return;
  }

  if (method === 'ping') {
    if (id !== undefined) writeMessage(rpcResult(id, {}));
    return;
  }

  if (method === 'tools/list') {
    const tools = TOOLS.map((t) => ({
      name: t.name,
      title: t.title,
      description: t.description,
      inputSchema: t.inputSchema,
      ...(t._meta ? { _meta: t._meta } : {}),
    }));
    if (id !== undefined) writeMessage(rpcResult(id, { tools }));
    return;
  }

  if (method === 'tools/call') {
    const name = params?.name;
    const args = params?.arguments || {};
    const tool = TOOL_MAP.get(name);
    if (!tool) {
      if (id !== undefined) writeMessage(rpcError(id, -32602, `Unknown tool: ${name}`));
      return;
    }
    try {
      const result = await tool.handler(args);
      if (id !== undefined) writeMessage(rpcResult(id, result));
    } catch (err) {
      if (id !== undefined) {
        writeMessage(rpcResult(id, {
          content: [{ type: 'text', text: `Error: ${err?.message || err}` }],
          isError: true,
        }));
      }
    }
    return;
  }

  if (method === 'resources/list') {
    const resources = [
      {
        uri: APP_URI,
        name: 'Babysit Panel',
        description: 'Interactive in-app Babysit session watchdog panel',
        mimeType: 'text/html;profile=mcp-app',
        _meta: {
          ui: { prefersBorder: false },
          'com.google.antigravity/ui': { scrollable: true },
        },
      },
    ];
    if (id !== undefined) writeMessage(rpcResult(id, { resources }));
    return;
  }

  if (method === 'resources/read') {
    const uri = params?.uri;
    if (uri !== APP_URI) {
      if (id !== undefined) writeMessage(rpcError(id, -32602, `Unknown resource: ${uri}`));
      return;
    }
    const html = loadPanelHtml();
    if (id !== undefined) {
      writeMessage(rpcResult(id, {
        contents: [
          {
            uri: APP_URI,
            mimeType: 'text/html;profile=mcp-app',
            text: html,
            _meta: {
              ui: { prefersBorder: false },
              'com.google.antigravity/ui': { scrollable: true },
            },
          },
        ],
      }));
    }
    return;
  }

  if (method === 'resources/templates/list') {
    if (id !== undefined) writeMessage(rpcResult(id, { resourceTemplates: [] }));
    return;
  }

  if (method === 'prompts/list') {
    if (id !== undefined) writeMessage(rpcResult(id, { prompts: [] }));
    return;
  }

  if (id !== undefined) {
    writeMessage(rpcError(id, -32601, `Method not found: ${method}`));
  }
}

// NDJSON stdio transport (MCP standard)
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  // Support Content-Length framing too (legacy LSP-style) as well as NDJSON
  let nl;
  while ((nl = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    if (line.startsWith('Content-Length:')) continue;
    if (!line.startsWith('{')) continue;
    try {
      const msg = JSON.parse(line);
      handleMessage(msg).catch(() => {});
    } catch {
      // ignore malformed line
    }
  }
});

process.stdin.on('end', () => {
  process.exit(0);
});
