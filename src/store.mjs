import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson, ensureDir, getStateDir, getStatePath, readJsonSafe } from './config.mjs';

const EMPTY_STATE = () => ({
  version: 1,
  daemon: {
    pid: null,
    startedAt: null,
    lastHeartbeatAt: null,
    shutdownClean: true,
    bootCount: 0,
    version: '1.0.0',
  },
  sessions: {},
  queues: {},
  queueRuns: [],
  modelCooldowns: {},
  events: [],
  stats: {
    totalRecoveries: 0,
    totalFailovers: 0,
    totalPrimaryRestorations: 0,
    totalNetworkOutages: 0,
    totalQueueExecuted: 0,
    totalQueueFailed: 0,
  },
});

export class StateStore {
  constructor(overrideHome) {
    this.overrideHome = overrideHome;
    this.stateDir = getStateDir(overrideHome);
    this.statePath = path.join(this.stateDir, 'state.json');
    this.state = EMPTY_STATE();
    this.saveTimer = null;
    this.dirty = false;
  }

  load() {
    ensureDir(this.stateDir);
    const raw = readJsonSafe(this.statePath, null);
    const base = EMPTY_STATE();
    if (!raw || typeof raw !== 'object') {
      this.state = base;
      return { bootedUncleanly: false, previousState: null };
    }
    this.state = {
      ...base,
      ...raw,
      daemon: { ...base.daemon, ...(raw.daemon || {}) },
      stats: { ...base.stats, ...(raw.stats || {}) },
      sessions: raw.sessions && typeof raw.sessions === 'object' ? raw.sessions : {},
      queues: raw.queues && typeof raw.queues === 'object' ? raw.queues : {},
      queueRuns: Array.isArray(raw.queueRuns) ? raw.queueRuns : [],
      modelCooldowns: raw.modelCooldowns && typeof raw.modelCooldowns === 'object' ? raw.modelCooldowns : {},
      events: Array.isArray(raw.events) ? raw.events : [],
    };
    const bootedUncleanly = raw.daemon?.shutdownClean === false && raw.daemon?.pid !== process.pid;
    return { bootedUncleanly, previousState: raw };
  }

  markBooting() {
    this.state.daemon = {
      ...this.state.daemon,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      lastHeartbeatAt: new Date().toISOString(),
      shutdownClean: false,
      bootCount: (this.state.daemon.bootCount || 0) + 1,
    };
    this.saveNow();
  }

  markCleanShutdown() {
    this.state.daemon.shutdownClean = true;
    this.state.daemon.pid = null;
    this.saveNow();
  }

  heartbeat() {
    this.state.daemon.lastHeartbeatAt = new Date().toISOString();
    this.dirty = true;
  }

  saveNow() {
    ensureDir(this.stateDir);
    atomicWriteJson(this.statePath, this.state);
    this.dirty = false;
  }

  scheduleSave() {
    this.dirty = true;
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      if (this.dirty) {
        try {
          this.saveNow();
        } catch {
          // ignore transient disk error
        }
      }
    }, 400);
    if (this.saveTimer.unref) this.saveTimer.unref();
  }

  flush() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (this.dirty) this.saveNow();
  }

  getSession(id) {
    return this.state.sessions[id] || null;
  }

  listSessions() {
    return Object.values(this.state.sessions);
  }

  upsertSession(session) {
    this.state.sessions[session.id] = session;
    this.scheduleSave();
    return session;
  }

  removeSession(id) {
    const existing = this.state.sessions[id];
    if (existing) {
      delete this.state.sessions[id];
      this.scheduleSave();
    }
    return existing || null;
  }

  // ------------------------------------------------------------------ Queue items

  getQueueItem(id) {
    return this.state.queues[id] || null;
  }

  listQueueItems() {
    return Object.values(this.state.queues);
  }

  upsertQueueItem(item) {
    this.state.queues[item.id] = item;
    this.scheduleSave();
    return item;
  }

  removeQueueItem(id) {
    const existing = this.state.queues[id];
    if (existing) {
      delete this.state.queues[id];
      this.scheduleSave();
    }
    return existing || null;
  }

  recordQueueRun(entry) {
    const list = Array.isArray(this.state.queueRuns) ? this.state.queueRuns : [];
    list.push(entry);
    this.state.queueRuns = list.slice(-200);
    this.scheduleSave();
  }

  getCooldown(model) {
    return this.state.modelCooldowns[model] || null;
  }

  setCooldown(model, untilMs, reason = '', resetHint = '') {
    this.state.modelCooldowns[model] = {
      until: untilMs,
      reason,
      resetHint,
      updatedAt: Date.now(),
    };
    this.scheduleSave();
  }

  clearCooldown(model) {
    if (this.state.modelCooldowns[model]) {
      delete this.state.modelCooldowns[model];
      this.scheduleSave();
    }
  }

  pruneExpiredCooldowns(now = Date.now()) {
    let changed = false;
    for (const [m, c] of Object.entries(this.state.modelCooldowns)) {
      if (!c || !c.until || c.until <= now) {
        delete this.state.modelCooldowns[m];
        changed = true;
      }
    }
    if (changed) this.scheduleSave();
  }
}

export function readSpoolEntries() {
  const dir = path.join(getStateDir(), 'spool');
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(dir, name);
    const data = readJsonSafe(file, null);
    if (data && data.conversationId) {
      out.push({ file, data });
    }
  }
  return out;
}

export function clearSpoolFile(file) {
  try {
    fs.unlinkSync(file);
  } catch {
    // ignore
  }
}
