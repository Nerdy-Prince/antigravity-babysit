import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { getHomeDir, expandHome } from './config.mjs';

export const TARGET_APPS = {
  0: { name: 'CLI', scope: 'project', dataDirName: '.gemini/antigravity-cli', appDataDir: 'antigravity-cli', kind: 'cli' },
  1: { name: 'IDE', scope: 'user', dataDirName: '.gemini/antigravity-ide', appDataDir: 'antigravity-ide', kind: 'ide' },
  2: { name: 'Antigravity 2.0', scope: 'user', dataDirName: '.gemini/antigravity', appDataDir: 'antigravity', kind: 'app' },
};

export const STEP_TYPE_MAP = {
  0: 'UNKNOWN',
  4: 'USER_INPUT',
  14: 'USER_INPUT',
  15: 'PLANNER_RESPONSE',
  17: 'USER_INPUT',
  101: 'SYSTEM_MESSAGE',
  132: 'TOOL_CALL',
};

export const CASCADE_STATUS_LABEL = {
  CASCADE_RUN_STATUS_UNSPECIFIED: 'unknown',
  CASCADE_RUN_STATUS_IDLE: 'idle',
  CASCADE_RUN_STATUS_RUNNING: 'running',
  CASCADE_RUN_STATUS_CANCELING: 'canceling',
  CASCADE_RUN_STATUS_CANCELED: 'canceled',
  CASCADE_RUN_STATUS_ERROR: 'error',
  CASCADE_RUN_STATUS_WAITING: 'waiting',
};

let sqliteModule = null;
let sqliteWarned = false;

async function getNodeSqlite() {
  if (sqliteModule !== null) return sqliteModule;
  try {
    // Silence experimental warning on first load if possible by importing
    sqliteModule = await import('node:sqlite');
    return sqliteModule;
  } catch {
    sqliteModule = false;
    return false;
  }
}

export function getTargetApp(target, geminiRoot) {
  const info = TARGET_APPS[target] || TARGET_APPS[2];
  const root = geminiRoot || path.join(getHomeDir(), '.gemini');
  const dataDir = path.join(root, path.basename(info.dataDirName));
  return { ...info, dataDir };
}

export function readDaemonHubs(geminiRoot) {
  const dir = path.join(geminiRoot || path.join(getHomeDir(), '.gemini'), 'antigravity', 'daemon');
  const hubs = [];
  if (!fs.existsSync(dir)) return hubs;
  for (const file of fs.readdirSync(dir)) {
    if (!file.endsWith('.json')) continue;
    try {
      const data = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
      if (data && data.httpPort && data.csrfToken) {
        hubs.push({
          file: path.join(dir, file),
          pid: data.pid || null,
          httpPort: data.httpPort,
          httpsPort: data.httpsPort || null,
          csrfToken: data.csrfToken,
          lsVersion: data.lsVersion || '',
        });
      }
    } catch {
      // ignore partial file
    }
  }
  hubs.sort((a, b) => (b.httpPort || 0) - (a.httpPort || 0));
  return hubs;
}

export async function callConversationService(hub, method, body, timeoutMs = 4500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`http://127.0.0.1:${hub.httpPort}/product.v1.ConversationService/${method}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': hub.csrfToken,
      },
      body: JSON.stringify(body || {}),
      signal: controller.signal,
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`ConversationService ${method} HTTP ${res.status}: ${text.slice(0, 200)}`);
    }
    return text ? JSON.parse(text) : {};
  } finally {
    clearTimeout(timer);
  }
}

export async function listConversationsViaHub(hub, { pageSize = 100, projectId } = {}) {
  const payload = { pageSize, includeArchived: false };
  if (projectId) payload.projectId = projectId;
  const data = await callConversationService(hub, 'ListConversations', payload);
  return {
    conversations: Array.isArray(data.conversations) ? data.conversations : [],
    nextPageToken: data.nextPageToken || '',
  };
}

export async function getConversationViaHub(hub, conversationId) {
  return callConversationService(hub, 'GetConversation', { conversationId });
}

export async function listLocalConversationsFromDb(geminiRoot, appDataDir = 'antigravity') {
  const dbFile = path.join(geminiRoot, appDataDir, 'conversation_summaries.db');
  const convDir = path.join(geminiRoot, appDataDir, 'conversations');
  const results = new Map();

  const sqlite = await getNodeSqlite();
  if (sqlite && fs.existsSync(dbFile)) {
    try {
      const origEmit = process.emitWarning;
      if (!sqliteWarned) {
        sqliteWarned = true;
        process.emitWarning = (warning, ...rest) => {
          const msg = typeof warning === 'string' ? warning : warning?.message || '';
          if (msg.includes('SQLite is an experimental feature')) return;
          return origEmit.call(process, warning, ...rest);
        };
      }
      const db = new sqlite.DatabaseSync(dbFile, { readOnly: true });
      try {
        const rows = db
          .prepare(
            `SELECT conversation_id, title, preview, step_count, last_modified_time, status, project_id, app_data_dir
             FROM conversation_summaries ORDER BY last_modified_time DESC LIMIT 300`
          )
          .all();
        for (const row of rows) {
          results.set(row.conversation_id, {
            id: row.conversation_id,
            title: row.title || row.preview || '',
            preview: (row.preview || '').slice(0, 180),
            stepCount: Number(row.step_count) || 0,
            lastModified: row.last_modified_time || '',
            runState: CASCADE_STATUS_LABEL[row.status] || String(row.status || 'unknown').toLowerCase(),
            projectId: row.project_id || '',
            appDataDir: row.app_data_dir || appDataDir,
            source: 'sqlite',
          });
        }
      } finally {
        db.close();
      }
    } catch {
      // fall back to directory scan
    }
  }

  if (fs.existsSync(convDir)) {
    for (const file of fs.readdirSync(convDir)) {
      if (!file.endsWith('.db')) continue;
      const id = file.slice(0, -3);
      if (results.has(id)) continue;
      try {
        const st = fs.statSync(path.join(convDir, file));
        results.set(id, {
          id,
          title: '',
          preview: '',
          stepCount: 0,
          lastModified: st.mtime.toISOString(),
          runState: 'unknown',
          projectId: '',
          appDataDir,
          source: 'fs',
        });
      } catch {
        // ignore
      }
    }
  }

  return Array.from(results.values());
}

export async function readConversationInspector(geminiRoot, appDataDir, conversationId) {
  const convDir = path.join(geminiRoot, appDataDir, 'conversations');
  const dbFile = path.join(convDir, `${conversationId}.db`);
  const out = {
    id: conversationId,
    dbExists: fs.existsSync(dbFile),
    dbSizeBytes: 0,
    stepCount: 0,
    lastStepIdx: -1,
    lastStepType: null,
    lastStepStatus: null,
    lastStepError: null,
    lastStepTs: null,
    dbMtimeMs: null,
    hasErrorMarker: false,
  };
  if (!out.dbExists) return out;

  try {
    const st = fs.statSync(dbFile);
    out.dbSizeBytes = st.size;
    out.dbMtimeMs = st.mtimeMs;
  } catch {
    // ignore
  }

  const sqlite = await getNodeSqlite();
  if (!sqlite) return out;

  try {
    const db = new sqlite.DatabaseSync(dbFile, { readOnly: true });
    try {
      const row = db.prepare(`SELECT idx, step_type, status, error_details FROM steps ORDER BY idx DESC LIMIT 1`).get();
      if (row) {
        out.lastStepIdx = Number(row.idx);
        out.lastStepType = STEP_TYPE_MAP[row.step_type] || String(row.step_type);
        out.lastStepStatus = row.status;
        if (row.error_details) {
          const txt = Buffer.isBuffer(row.error_details)
            ? row.error_details.toString('utf8')
            : String(row.error_details);
          out.lastStepError = txt.slice(0, 800);
          out.hasErrorMarker = true;
        }
      }
      const cnt = db.prepare(`SELECT count(*) as c FROM steps`).get();
      if (cnt) out.stepCount = Number(cnt.c) || 0;
    } finally {
      db.close();
    }
  } catch {
    // ignore read failures during write
  }
  return out;
}

export async function readVenvConversationStepsTail(geminiRoot, appDataDir, conversationId, limit = 10) {
  const dbFile = path.join(geminiRoot, appDataDir, 'conversations', `${conversationId}.db`);
  if (!fs.existsSync(dbFile)) return [];
  const sqlite = await getNodeSqlite();
  if (!sqlite) return [];
  try {
    const db = new sqlite.DatabaseSync(dbFile, { readOnly: true });
    try {
      return db
        .prepare(`SELECT idx, step_type, status, error_details FROM steps ORDER BY idx DESC LIMIT ?`)
        .all(limit)
        .map((r) => ({
          idx: Number(r.idx),
          stepType: STEP_TYPE_MAP[r.step_type] || String(r.step_type),
          status: r.status,
          error: r.error_details
            ? (Buffer.isBuffer(r.error_details) ? r.error_details.toString('utf8') : String(r.error_details)).slice(0, 800)
            : null,
        }));
    } finally {
      db.close();
    }
  } catch {
    return [];
  }
}

export function resolveAppDataDir(session, config) {
  const val = session?.appDataDir || config?.recovery?.defaultAppDataDir || 'auto';
  if (!val || val === 'auto') return TARGET_APPS[2].appDataDir; // "antigravity"
  return val;
}

export function formatModelDisplayName(modelId) {
  if (!modelId) return 'Unknown';
  return String(modelId);
}
