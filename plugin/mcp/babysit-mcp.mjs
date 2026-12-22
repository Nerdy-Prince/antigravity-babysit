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
const QUEUE_APP_URI = 'ui://antigravity-babysit/queue-panel.html';

const PANEL_META = {
  ui: { resourceUri: APP_URI },
  'com.google.antigravity/ui': {
    entrypoints: [
      { type: 'aux_pane', title: 'Babysit', hideFloatingComposer: false },
      { type: 'global', title: 'Babysit' },
    ],
  },
};

const QUEUE_PANEL_META = {
  ui: { resourceUri: QUEUE_APP_URI },
  'com.google.antigravity/ui': {
    entrypoints: [
      { type: 'aux_pane', title: 'Queue', hideFloatingComposer: false },
      { type: 'global', title: 'Queue' },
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

async function daemonFetch(endpoint, { method = 'GET', body = null, timeoutMs = 12000 } = {}) {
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
    await daemonFetch('/api/health', { timeoutMs: 2000 });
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

function loadQueuePanelHtml() {
  const candidates = [
    process.env.QUEUE_PANEL_HTML,
    path.join(__dirname, 'queue-panel.html'),
    path.join(__dirname, '..', 'queue-panel.html'),
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return fs.readFileSync(p, 'utf8');
  }
  return loadPanelHtml();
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
    name: 'queue_panel',
    title: 'Open Queue Panel',
    description: 'Open the interactive Queue control panel. Lists all scheduled session queue items and lets the user create, run, cancel, or remove them with one click. Available in the side pane, left sidebar, and inline in chat.',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string', description: 'Optional conversation ID to highlight as current' },
        title: { type: 'string', description: 'Optional title for current conversation' },
      },
    },
    _meta: QUEUE_PANEL_META,
    handler: async (args) => {
      const online = await isDaemonOnline();
      const currentConversationId = args?.conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || '';
      const structured = {
        daemonOnline: online,
        currentConversationId,
        title: args?.title || '',
      };
      return {
        content: [{ type: 'text', text: online ? 'Queue panel ready. Use the interactive panel inside the app to manage scheduled queue items.' : 'Babysit daemon is offline. Start it with: agy-babysit daemon' }],
        structuredContent: structured,
        _meta: { ui: { resourceUri: QUEUE_APP_URI } },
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
      const status = await daemonFetch('/api/status', { timeoutMs: 6000 });
      // Trim heavy fields not needed by the panel UI (keeps MCP App payload small & fast)
      let leanStatus = status;
      if (status && typeof status === 'object') {
        const { models, events, config, cooldowns, ...rest } = status;
        leanStatus = rest;
      }
      let conversations = [];
      let conversationsError = null;
      if (args.includeConversations !== false) {
        const appDataDir = args.appDataDir || 'antigravity';
        try {
          const convData = await daemonFetch(`/api/conversations?app=${encodeURIComponent(appDataDir)}&live=1`, { timeoutMs: 15000 });
          conversations = (convData.conversations || []).map((c) => ({
            id: c.id,
            title: c.title || '',
            preview: (c.preview || '').slice(0, 140),
            runState: c.runState || 'idle',
            stepCount: c.stepCount || 0,
            lastModified: c.lastModified || '',
            projectId: c.projectId || '',
            appDataDir: c.appDataDir || appDataDir,
            source: c.source || '',
            isBabysat: c.isBabysat,
            session: c.session || null,
          }));
        } catch (err) {
          conversationsError = err?.message || String(err);
          // Fall back to local-only discovery (fast, no hub RPC) if live call timed out
          try {
            const localData = await daemonFetch(`/api/conversations?app=${encodeURIComponent(appDataDir)}&live=0`, { timeoutMs: 6000 });
            conversations = (localData.conversations || []).map((c) => ({
              id: c.id,
              title: c.title || '',
              preview: (c.preview || '').slice(0, 140),
              runState: c.runState || 'idle',
              stepCount: c.stepCount || 0,
              lastModified: c.lastModified || '',
              projectId: c.projectId || '',
              appDataDir: c.appDataDir || appDataDir,
              source: c.source || '',
              isBabysat: c.isBabysat,
              session: c.session || null,
            }));
          } catch {
            // keep empty list with error info
          }
        }
      }
      const structured = {
        ok: true,
        daemonOnline: true,
        currentConversationId: process.env.ANTIGRAVITY_CONVERSATION_ID || '',
        status: leanStatus,
        conversations,
        conversationsError,
      };
      return {
        content: [{ type: 'text', text: `Logged: ${leanStatus.sessions?.length || 0} babysat sessions, ${conversations.length} conversations discovered.${conversationsError ? ` (live discovery fallback: ${conversationsError})` : ''}` }],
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
  // ------------------------------------------------------------------ Queue tools (agent-facing + app)
  {
    name: 'queue_list',
    title: 'List Queue Items',
    description: 'List all scheduled Antigravity session queue items (pending, waiting for other sessions to finish, running, done, failed, or cancelled).',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', description: 'Optional status filter (pending, waiting_sessions, waiting_schedule, waiting_deps, running, done, failed, cancelled)' },
      },
    },
    handler: async (args = {}) => {
      const data = await daemonFetch('/api/queue');
      const items = args.status ? (data.items || []).filter((i) => i.status === args.status) : (data.items || []);
      const text = items.length
        ? items
            .map(
              (i) =>
                `- [${i.status}] ${i.id} “${i.title}” | trigger: ${i.triggerHuman || i.trigger?.type} | action: ${i.actionHuman || i.action?.type}${i.lastError ? ` | err: ${String(i.lastError).slice(0, 80)}` : ''}`
            )
            .join('\n')
        : 'Queue is empty.';
      return {
        content: [{ type: 'text', text }],
        structuredContent: { ok: true, items, runs: data.runs || [] },
      };
    },
  },
  {
    name: 'queue_add',
    title: 'Queue a Session Task / Message',
    description:
      'Schedule a message to be sent to an Antigravity session (or create a new session) after one or more other sessions finish, after a delay, at a scheduled time, or after other queue items complete. The agent can use this from inside any conversation.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Human-friendly title for the queue item' },
        triggerType: {
          type: 'string',
          enum: ['manual', 'after_session', 'after_sessions', 'after_any_session', 'after_delay', 'at_time', 'after_queue_item'],
          description: 'When to execute',
        },
        afterSessions: {
          type: 'array',
          items: { type: 'string' },
          description: 'Conversation IDs to wait for before executing',
        },
        afterMode: { type: 'string', enum: ['all', 'any'], description: 'Wait for ALL or ANY of afterSessions to finish (default: all)' },
        afterItemIds: { type: 'array', items: { type: 'string' }, description: 'Queue item IDs to wait for' },
        delaySec: { type: 'number', description: 'Optional extra delay in seconds' },
        atTime: { type: 'string', description: 'ISO timestamp or relative like +10m' },
        targetConversationId: { type: 'string', description: 'Target conversation ID to send the message to (for send_message)' },
        actionType: {
          type: 'string',
          enum: ['send_message', 'create_session', 'babysit_session', 'recover_session'],
          description: 'Action to perform when triggered',
        },
        messages: { type: 'array', items: { type: 'string' }, description: 'One or more messages to send in order' },
        message: { type: 'string', description: 'Single message shorthand' },
        newSessionTitle: { type: 'string', description: 'Title for a new session when actionType=create_session' },
        projectId: { type: 'string', description: 'Project ID for a new session (defaults to current project or outside-of-project)' },
        model: { type: 'string', description: 'Model ID for create_session / CLI delivery' },
        stepDelaySec: { type: 'number', description: 'Delay between multiple messages (default: 3)' },
        skipPermissions: { type: 'boolean', description: 'Pass --dangerously-skip-permissions if falling back to CLI' },
        babysit: { type: 'boolean', description: 'Enable Babysit on the newly created session' },
        maxAttempts: { type: 'number', description: 'Maximum retry attempts (default: 3)' },
        priority: { type: 'number', description: 'Higher runs first (default: 0)' },
      },
    },
    handler: async (args = {}) => {
      const messages = [];
      if (Array.isArray(args.messages)) messages.push(...args.messages.filter(Boolean));
      if (args.message) messages.push(String(args.message));
      const afterSessions = Array.isArray(args.afterSessions)
        ? args.afterSessions.filter(Boolean)
        : args.afterSessions
        ? [String(args.afterSessions)]
        : [];
      const afterItemIds = Array.isArray(args.afterItemIds)
        ? args.afterItemIds.filter(Boolean)
        : args.afterItemIds
        ? [String(args.afterItemIds)]
        : [];
      const target = args.targetConversationId || '';
      const actionType = args.actionType || (target ? 'send_message' : 'create_session');
      let triggerType = args.triggerType || '';
      if (!triggerType) {
        if (afterSessions.length > 0) triggerType = afterSessions.length > 1 || args.afterMode === 'any' ? 'after_sessions' : 'after_session';
        else if (afterItemIds.length > 0) triggerType = 'after_queue_item';
        else if (args.atTime) triggerType = 'at_time';
        else if (args.delaySec) triggerType = 'after_delay';
        else triggerType = 'manual';
      }
      const projectId = args.projectId || process.env.ANTIGRAVITY_PROJECT_ID || '';
      const res = await daemonFetch('/api/queue', {
        method: 'POST',
        body: {
          title: args.title || (messages[0] ? `Message: ${String(messages[0]).slice(0, 42)}` : 'Queued task'),
          trigger: {
            type: triggerType,
            conversationIds: afterSessions,
            mode: args.afterMode === 'any' ? 'any' : 'all',
            fromItemIds: afterItemIds,
            delaySec: Number(args.delaySec) || 0,
            at: args.atTime || '',
            projectId,
          },
          action: {
            type: actionType,
            conversationId: target,
            title: args.newSessionTitle || args.title || '',
            projectId,
            model: args.model || '',
            messages,
            stepDelaySec: args.stepDelaySec != null ? Number(args.stepDelaySec) : undefined,
            skipPermissions: args.skipPermissions === true,
            babysit: args.babysit === true,
          },
          dependsOn: afterItemIds,
          maxAttempts: Number(args.maxAttempts) || 3,
          priority: Number(args.priority) || 0,
          source: 'mcp',
          createdByConversationId: process.env.ANTIGRAVITY_CONVERSATION_ID || '',
        },
      });
      const item = res.item;
      return {
        content: [
          {
            type: 'text',
            text: `Queued ${item.id} “${item.title}” — status=${item.status}, trigger=${item.triggerHuman}, action=${item.actionHuman}`,
          },
        ],
        structuredContent: { ok: true, item },
      };
    },
  },
  {
    name: 'queue_cancel',
    title: 'Cancel Queue Item',
    description: 'Cancel an active/pending queue item so it will not execute.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Queue item ID' },
        all: { type: 'boolean', description: 'Cancel all active queue items' },
      },
    },
    handler: async (args = {}) => {
      if (args.all) {
        const data = await daemonFetch('/api/queue');
        let count = 0;
        for (const item of data.items || []) {
          if (!['done', 'failed', 'cancelled'].includes(item.status)) {
            await daemonFetch(`/api/queue/${item.id}/cancel`, { method: 'POST' });
            count += 1;
          }
        }
        return { content: [{ type: 'text', text: `Cancelled ${count} queue item(s).` }], structuredContent: { ok: true, cancelled: count } };
      }
      if (!args.id) throw new Error('id is required');
      const res = await daemonFetch(`/api/queue/${encodeURIComponent(args.id)}/cancel`, { method: 'POST' });
      return { content: [{ type: 'text', text: `Cancelled ${res.item.id} “${res.item.title}”.` }], structuredContent: { ok: true, item: res.item } };
    },
  },
  {
    name: 'queue_run_now',
    title: 'Run Queue Item Now',
    description: 'Force a queue item to execute immediately, ignoring its trigger conditions.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'Queue item ID' } },
      required: ['id'],
    },
    handler: async (args = {}) => {
      const res = await daemonFetch(`/api/queue/${encodeURIComponent(args.id)}/run`, { method: 'POST' });
      return {
        content: [{ type: 'text', text: `Triggered immediate run for ${res.item.id} “${res.item.title}”.` }],
        structuredContent: { ok: true, item: res.item },
      };
    },
  },
  {
    name: 'queue_remove',
    title: 'Remove Queue Item',
    description: 'Permanently remove a queue item from the queue.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'Queue item ID' } },
      required: ['id'],
    },
    handler: async (args = {}) => {
      await daemonFetch(`/api/queue/${encodeURIComponent(args.id)}`, { method: 'DELETE' });
      return { content: [{ type: 'text', text: `Removed queue item ${args.id}.` }], structuredContent: { ok: true, removed: args.id } };
    },
  },
  {
    name: 'queue_update',
    title: 'Update Queue Item',
    description: 'Update an existing queue item (title, message, trigger, priority, maxAttempts, enabled).',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Queue item ID' },
        patch: { type: 'object', description: 'Fields to patch: title, priority, maxAttempts, trigger, action, enabled' },
      },
      required: ['id', 'patch'],
    },
    handler: async (args = {}) => {
      const res = await daemonFetch(`/api/queue/${encodeURIComponent(args.id)}`, {
        method: 'PATCH',
        body: args.patch || {},
      });
      return {
        content: [{ type: 'text', text: `Updated queue item ${res.item.id} “${res.item.title}”.` }],
        structuredContent: { ok: true, item: res.item },
      };
    },
  },
  {
    name: 'queue_panel_state',
    title: 'Get Queue Panel State',
    description: 'App-only: returns queue items, recent runs, and conversations for the Queue panel UI.',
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
        return {
          content: [{ type: 'text', text: 'Daemon offline' }],
          structuredContent: { ok: true, daemonOnline: false, items: [], runs: [], conversations: [] },
        };
      }
      const data = await daemonFetch('/api/queue', { timeoutMs: 6000 });
      let conversations = [];
      if (args.includeConversations !== false) {
        const convData = await daemonFetch(`/api/conversations?app=${encodeURIComponent(args.appDataDir || 'antigravity')}&live=1`, { timeoutMs: 15000 }).catch(() => ({ conversations: [] }));
        conversations = (convData.conversations || []).map((c) => ({
          id: c.id,
          title: c.title || '',
          runState: c.runState || 'idle',
          stepCount: c.stepCount || 0,
          lastModified: c.lastModified || '',
        }));
      }
      return {
        content: [{ type: 'text', text: `${data.items?.length || 0} queue item(s).` }],
        structuredContent: {
          ok: true,
          daemonOnline: true,
          currentConversationId: process.env.ANTIGRAVITY_CONVERSATION_ID || '',
          items: data.items || [],
          runs: data.runs || [],
          conversations,
        },
      };
    },
  },
];

const TOOL_MAP = new Map(TOOLS.map((t) => [t.name, t]));

const SURFACE = (process.env.BABYSIT_SURFACE || 'all').toLowerCase();
const VISIBLE_TOOLS =
  SURFACE === 'queue'
    ? TOOLS.filter((t) => t.name === 'queue_panel' || t.name.startsWith('queue_'))
    : TOOLS.filter((t) => t.name !== 'queue_panel');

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
    const tools = VISIBLE_TOOLS.map((t) => {
      let meta = t._meta;
      // In the dedicated queue plugin surface, keep queue_* model tools hidden from the model
      // (they remain callable by its MCP App UI), while still exposing queue_panel/queue_panel_state.
      if (SURFACE === 'queue' && t.name.startsWith('queue_') && t.name !== 'queue_panel' && t.name !== 'queue_panel_state') {
        meta = { ...(t._meta || {}), ui: { ...(t._meta?.ui || {}), visibility: ['app'] } };
      }
      return {
        name: t.name,
        title: t.title,
        description: t.description,
        inputSchema: t.inputSchema,
        ...(meta ? { _meta: meta } : {}),
      };
    });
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
    const allResources = [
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
      {
        uri: QUEUE_APP_URI,
        name: 'Queue Panel',
        description: 'Interactive in-app Antigravity session queue panel',
        mimeType: 'text/html;profile=mcp-app',
        _meta: {
          ui: { prefersBorder: false },
          'com.google.antigravity/ui': { scrollable: true },
        },
      },
    ];
    const resources = SURFACE === 'queue' ? allResources.filter((r) => r.uri === QUEUE_APP_URI) : allResources.filter((r) => r.uri === APP_URI);
    if (id !== undefined) writeMessage(rpcResult(id, { resources }));
    return;
  }

  if (method === 'resources/read') {
    const uri = params?.uri;
    if (uri !== APP_URI && uri !== QUEUE_APP_URI) {
      if (id !== undefined) writeMessage(rpcError(id, -32602, `Unknown resource: ${uri}`));
      return;
    }
    const html = uri === QUEUE_APP_URI ? loadQueuePanelHtml() : loadPanelHtml();
    if (id !== undefined) {
      writeMessage(rpcResult(id, {
        contents: [
          {
            uri,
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
