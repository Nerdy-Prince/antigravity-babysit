/**
 * Antigravity Queue Engine — schedules and dispatches messages / session
 * starts after watched sessions finish, on a timer, or after other queue items.
 *
 * Designed to pair seamlessly with Antigravity Babysit:
 *   - Same daemon, state store, event bus, and network prober
 *   - Direct Language Server hub delivery (SendUserCascadeMessage / CreateConversation)
 *     with automatic fallback to the `agy` CLI
 *   - Crash-safe persisted step progress
 *
 * Built by Nerdy Prince (https://github.com/Nerdy-Prince)
 */
import crypto from 'node:crypto';
import {
  readDaemonHubs,
  getActiveHub,
  createConversationViaHub,
  sendUserCascadeMessageViaHub,
  getConversationViaHub,
  listLocalConversationsFromDb,
} from './agy.mjs';
import { runAgyTurn, classifyRecoveryError } from './agy-cli.mjs';
import { getGeminiRoot } from './config.mjs';

const SESSION_CACHE_TTL_MS = 1500;

export function parseWhen(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value > 1e12 ? value : value * 1000;
  }
  const s = String(value).trim();
  if (/^\d+(\.\d+)?$/.test(s)) {
    const n = Number(s);
    if (n > 1e12) return n;
    if (n > 1e9) return n * 1000;
    return Date.now() + n * 1000;
  }
  const rel = s.match(/^\+?(\d+(?:\.\d+)?)\s*(s|sec|secs|seconds?|m|min|mins|minutes?|h|hr|hrs|hours?|d|days?)$/i);
  if (rel) {
    const num = Number(rel[1]);
    const unit = rel[2].toLowerCase();
    let mult = 1000;
    if (unit.startsWith('m')) mult = 60 * 1000;
    else if (unit.startsWith('h')) mult = 3600 * 1000;
    else if (unit.startsWith('d')) mult = 86400 * 1000;
    return Date.now() + Math.round(num * mult);
  }
  const parsed = Date.parse(s);
  if (Number.isFinite(parsed)) return parsed;
  return null;
}

export function normalizeMessageList(action = {}) {
  const out = [];
  const push = (v) => {
    if (v === undefined || v === null) return;
    if (Array.isArray(v)) {
      for (const x of v) push(x);
      return;
    }
    if (typeof v === 'string') {
      const t = v.trim();
      if (t) out.push(t);
      return;
    }
    if (typeof v === 'object' && typeof v.text === 'string' && v.text.trim()) {
      out.push(v.text.trim());
    }
  };
  if (Array.isArray(action.messages)) push(action.messages);
  if (action.message) push(action.message);
  if (action.text) push(action.text);
  if (action.prompt) push(action.prompt);
  // de-duplicate only if the exact single string was passed in multiple aliases
  if (out.length > 1) {
    const seen = new Set();
    return out.filter((m) => (seen.has(m) ? false : (seen.add(m), true)));
  }
  return out;
}

export function normalizeTrigger(input = {}) {
  const type = input.type || 'manual';
  const conversationIds = [];
  const pushId = (v) => {
    if (!v) return;
    if (Array.isArray(v)) return v.forEach(pushId);
    const s = String(v).trim();
    if (s && !conversationIds.includes(s)) conversationIds.push(s);
  };
  pushId(input.conversationIds);
  pushId(input.conversationId);
  pushId(input.sessions);
  pushId(input.afterSession);
  pushId(input.afterSessions);

  const mode = input.mode === 'any' ? 'any' : 'all';
  const delaySec = Number(input.delaySec ?? input.delay ?? 0) || 0;
  const atMs = parseWhen(input.at ?? input.atTime ?? input.when);

  let normalizedType = type;
  if (normalizedType === 'after_session' && conversationIds.length > 1) normalizedType = 'after_sessions';
  if (normalizedType === 'manual' && (conversationIds.length > 0 || atMs || delaySec > 0)) {
    normalizedType = conversationIds.length > 0 ? 'after_sessions' : atMs ? 'at_time' : 'after_delay';
  }

  return {
    type: normalizedType,
    conversationIds,
    mode,
    delaySec,
    atMs: atMs ?? null,
    fromItemIds: Array.isArray(input.fromItemIds)
      ? input.fromItemIds.filter(Boolean)
      : input.fromItemId
      ? [String(input.fromItemId)]
      : [],
  };
}

export function normalizeAction(input = {}, defaults = {}) {
  const messages = normalizeMessageList(input);
  let type = input.type || '';
  if (!type) {
    if (messages.length > 0) type = input.conversationId ? 'send_message' : 'create_session';
    else if (input.babysit) type = 'babysit_session';
    else type = 'none';
  }
  return {
    type,
    conversationId: input.conversationId || input.targetConversationId || '',
    title: input.title || input.targetTitle || '',
    projectId: input.projectId || defaults.projectId || '',
    environmentId: input.environmentId || '',
    model: input.model || defaults.model || '',
    tags: Array.isArray(input.tags) ? input.tags.filter(Boolean).map(String) : [],
    messages,
    stepDelaySec: Number(input.stepDelaySec ?? defaults.stepDelaySec ?? 3) || 0,
    skipPermissions: input.skipPermissions === true,
    primaryModel: input.primaryModel || '',
    fallbackModels: Array.isArray(input.fallbackModels)
      ? input.fallbackModels.filter(Boolean)
      : typeof input.fallbackModels === 'string'
      ? input.fallbackModels.split(',').map((s) => s.trim()).filter(Boolean)
      : [],
    allowWhileRunning: input.allowWhileRunning === true,
    babysit: input.babysit === true,
  };
}

export class QueueManager {
  constructor({
    config,
    store,
    bus,
    prober,
    models = null,
    engine = null,
    overrideHome = null,
    customSend = null,
    customCreate = null,
    customGetSessionState = null,
    customDiscover = null,
  } = {}) {
    this.config = config;
    this.store = store;
    this.bus = bus;
    this.prober = prober;
    this.models = models;
    this.engine = engine;
    this.overrideHome = overrideHome;
    this.customSend = customSend;
    this.customCreate = customCreate;
    this.customGetSessionState = customGetSessionState;
    this.customDiscover = customDiscover;

    this.inFlight = new Set();
    this.sessionCache = new Map(); // conversationId -> { checkedAt, runState, summaryStatus, isIdle, idleSince, lastStepIdx, lastActivityAt }
    this.stopping = false;
    this.timers = [];
  }

  get qcfg() {
    return {
      enabled: this.config?.queue?.enabled !== false,
      maxConcurrency: Math.max(1, Number(this.config?.queue?.maxConcurrency) || 2),
      settleMs: Math.max(0, Number(this.config?.queue?.settleMs ?? 2000)),
      defaultStepDelaySec: Number(this.config?.queue?.defaultStepDelaySec ?? 3),
      defaultMaxAttempts: Math.max(1, Number(this.config?.queue?.defaultMaxAttempts) || 3),
      defaultRetryBackoffMs: Math.max(100, Number(this.config?.queue?.defaultRetryBackoffMs) || 15000),
      hubTimeoutMs: Math.max(1000, Number(this.config?.queue?.hubTimeoutMs) || 8000),
      sessionCacheMs: Math.max(0, Number(this.config?.queue?.sessionCacheMs ?? 1500)),
      pollMs: Math.max(1000, Number(this.config?.queue?.pollMs) || 3000),
    };
  }

  start() {
    if (this.timers.length > 0) return;
    this.stopping = false;
    // Recover stale in-flight items after unclean shutdown / crash
    for (const item of this.store.listQueueItems()) {
      if (item.status === 'running' && !this.inFlight.has(item.id)) {
        const staleMs = Math.max(30000, (this.config?.engine?.turnTimeoutSec || 900) * 1000);
        const started = item.startedAt ? new Date(item.startedAt).getTime() : 0;
        if (!started || Date.now() - started > staleMs) {
          const recovered = {
            ...item,
            status: 'pending',
            nextEligibleAt: Date.now(),
            lastError: 'Recovered after daemon restart',
            updatedAt: Date.now(),
          };
          this.store.upsertQueueItem(recovered);
          this.emit('queue_recovered', `Recovered stalled queue item “${recovered.title}” after daemon restart.`, { queueId: item.id }, 'warn');
        }
      }
    }
    const pollMs = this.qcfg.pollMs;
    const t = setInterval(() => {
      if (!this.stopping) this.tick().catch(() => {});
    }, pollMs);
    if (t.unref) t.unref();
    this.timers.push(t);
  }

  async stop() {
    this.stopping = true;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
  }

  emit(subtype, message, data = {}, level = 'info') {
    if (!this.bus) return null;
    return this.bus.emit(`queue:${subtype}`, message, { ...data, category: 'queue' }, level);
  }

  // ------------------------------------------------------------------ CRUD

  addQueueItem(input = {}) {
    const now = Date.now();
    const id = input.id || crypto.randomUUID();
    const defaults = { stepDelaySec: this.qcfg.defaultStepDelaySec };
    const trigger = normalizeTrigger(input.trigger || input);
    const action = normalizeAction(input.action || input, defaults);
    const title =
      input.title ||
      action.title ||
      (action.messages[0] ? `Message: ${action.messages[0].slice(0, 42)}` : `Queue item ${id.slice(0, 8)}`);

    const messages = action.messages;
    if (action.type === 'send_message' && !action.conversationId) {
      throw new Error('action.conversationId is required for send_message');
    }
    if (['send_message', 'create_session'].includes(action.type) && messages.length === 0) {
      throw new Error('At least one message is required for ' + action.type);
    }

    let status = 'pending';
    let nextEligibleAt = null;
    if (trigger.type === 'after_delay' && trigger.delaySec > 0) {
      nextEligibleAt = now + Math.round(trigger.delaySec * 1000);
      status = 'waiting_schedule';
    } else if (trigger.type === 'at_time' && trigger.atMs) {
      nextEligibleAt = trigger.atMs;
      status = trigger.atMs > now ? 'waiting_schedule' : 'pending';
    } else if (trigger.type === 'after_sessions' || trigger.type === 'after_session' || trigger.type === 'after_any_session') {
      status = 'waiting_sessions';
    } else if (trigger.type === 'after_queue_item' && trigger.fromItemIds.length > 0) {
      status = 'waiting_deps';
    }

    const dependsOn = Array.isArray(input.dependsOn)
      ? input.dependsOn.filter(Boolean).map(String)
      : input.dependsOn
      ? [String(input.dependsOn)]
      : [];
    if (dependsOn.length > 0 && status === 'pending') status = 'waiting_deps';

    const item = {
      id,
      title,
      description: input.description || '',
      priority: Number(input.priority) || 0, // higher runs first
      order: Number.isFinite(Number(input.order)) ? Number(input.order) : now,
      enabled: input.enabled !== false,
      status,
      trigger: {
        ...trigger,
        projectId: trigger.projectId || input.projectId || '',
      },
      dependsOn,
      action: {
        ...action,
        model: action.model || this.models?.cache?.defaultModelId || '',
      },
      maxAttempts: Math.max(1, Number(input.maxAttempts ?? this.qcfg.defaultMaxAttempts) || 3),
      attempts: 0,
      nextEligibleAt,
      nextRetryAt: null,
      lastError: null,
      lastErrorCategory: null,
      createdAt: now,
      updatedAt: now,
      startedAt: null,
      completedAt: null,
      forceRunAt: null,
      actionState: {
        createdConversationId: action.conversationId || '',
        sentCount: 0,
        nextSendAt: null,
        responses: [],
      },
      result: null,
      runs: [],
      source: input.source || 'manual',
      createdByConversationId: input.createdByConversationId || input.fromConversationId || '',
      tags: Array.isArray(input.tags) ? input.tags.filter(Boolean).map(String) : [],
    };

    this.store.upsertQueueItem(item);
    this.emit(
      'queue_added',
      `Queued “${item.title}” (trigger: ${describeTrigger(item.trigger)} → ${describeAction(item.action)})`,
      { queueId: item.id },
      'success'
    );
    return this.decorateQueueItem(item);
  }

  updateQueueItem(id, patch = {}) {
    const existing = this.store.getQueueItem(id);
    if (!existing) return null;
    const updated = {
      ...existing,
      ...patch,
      id: existing.id,
      trigger: patch.trigger ? normalizeTrigger({ ...existing.trigger, ...patch.trigger }) : existing.trigger,
      action: patch.action
        ? normalizeAction({ ...existing.action, ...patch.action }, { stepDelaySec: this.qcfg.defaultStepDelaySec })
        : existing.action,
      updatedAt: Date.now(),
    };
    if (patch.enabled === false && !['done', 'failed', 'cancelled'].includes(updated.status)) {
      updated.status = 'cancelled';
    }
    this.store.upsertQueueItem(updated);
    this.emit('queue_updated', `Updated queue item “${updated.title}”.`, { queueId: id }, 'info');
    return this.decorateQueueItem(updated);
  }

  cancelQueueItem(id) {
    const existing = this.store.getQueueItem(id);
    if (!existing) return null;
    const updated = {
      ...existing,
      enabled: false,
      status: 'cancelled',
      completedAt: Date.now(),
      updatedAt: Date.now(),
      lastError: existing.lastError || 'Cancelled by user',
    };
    this.store.upsertQueueItem(updated);
    this.emit('queue_cancelled', `Cancelled queue item “${existing.title}”.`, { queueId: id }, 'warn');
    return this.decorateQueueItem(updated);
  }

  removeQueueItem(id) {
    const removed = this.store.removeQueueItem(id);
    if (removed) {
      this.emit('queue_removed', `Removed queue item “${removed.title}”.`, { queueId: id }, 'info');
    }
    return removed;
  }

  runQueueItemNow(id) {
    const existing = this.store.getQueueItem(id);
    if (!existing) return null;
    const updated = {
      ...existing,
      enabled: true,
      status: 'pending',
      forceRunAt: Date.now(),
      nextEligibleAt: Date.now(),
      nextRetryAt: null,
      attempts: 0,
      lastError: null,
      updatedAt: Date.now(),
    };
    this.store.upsertQueueItem(updated);
    this.emit('queue_manual_run', `Manual run requested for “${existing.title}”.`, { queueId: id }, 'info');
    return this.decorateQueueItem(updated);
  }

  listQueueItems() {
    return this.store.listQueueItems().map((i) => this.decorateQueueItem(i));
  }

  decorateQueueItem(item) {
    return {
      ...item,
      isRunningNow: this.inFlight.has(item.id),
      targetConversationId: item.action?.conversationId || item.actionState?.createdConversationId || '',
      triggerHuman: describeTrigger(item.trigger),
      actionHuman: describeAction(item.action),
    };
  }

  // ------------------------------------------------------------------ Session state

  async discoverSessionMap({ appDataDir = 'antigravity', live = true } = {}) {
    if (this.customDiscover) return this.customDiscover({ appDataDir, live });
    const map = new Map();
    const geminiRoot = getGeminiRoot();
    try {
      const local = await listLocalConversationsFromDb(geminiRoot, appDataDir);
      for (const c of local) map.set(c.id, c);
    } catch {
      // ignore
    }
    const hub = getActiveHub({ geminiRoot, maxAgeMs: this.qcfg.sessionCacheMs });
    if (hub && live) {
      try {
        const { conversations } = await this.listAllHubConversations(hub);
        for (const c of conversations) {
          const existing = map.get(c.id) || {};
          map.set(c.id, {
            ...existing,
            id: c.id,
            title: c.annotations?.title || existing.title || c.state?.summary?.slice(0, 80) || '',
            preview: c.state?.summary || existing.preview || '',
            runState: (c.state?.runState || 'RUN_STATE_IDLE').replace('RUN_STATE_', '').toLowerCase(),
            lastModified: c.state?.updateTime || existing.lastModified || '',
            projectId: c.metadata?.projectId || existing.projectId || '',
            appDataDir: existing.appDataDir || appDataDir,
            source: existing.source ? 'hub+local' : 'hub',
          });
        }
      } catch {
        // hub unavailable; fall back to local
      }
    }
    return map;
  }

  async listAllHubConversations(hub) {
    const { listConversationsViaHub } = await import('./agy.mjs');
    return listConversationsViaHub(hub, { pageSize: 100 });
  }

  async getSessionState(conversationId, { appDataDir = 'antigravity', force = false } = {}) {
    const now = Date.now();
    const cached = this.sessionCache.get(conversationId);
    if (!force && cached && now - cached.checkedAt < this.qcfg.sessionCacheMs) {
      return cached;
    }

    let next = {
      conversationId,
      checkedAt: now,
      runState: 'unknown',
      summaryStatus: null,
      notFullyIdle: null,
      isIdle: true,
      idleSince: cached?.idleSince || now,
      isRunning: false,
      lastStepIdx: cached?.lastStepIdx ?? -1,
      lastStepIsError: false,
      lastModified: cached?.lastModified || null,
      source: 'none',
      title: cached?.title || '',
    };

    if (this.customGetSessionState) {
      const custom = await this.customGetSessionState(conversationId, { appDataDir, force });
      if (custom) {
        next = { ...next, ...custom, checkedAt: now };
        return this.finalizeSessionState(conversationId, next, cached);
      }
    }

    const geminiRoot = getGeminiRoot();
    const hub = getActiveHub({ geminiRoot, maxAgeMs: this.qcfg.sessionCacheMs });
    let hubRunState = null;
    if (hub) {
      try {
        const conv = await getConversationViaHub(hub, conversationId);
        const rawState = conv?.state?.runState || '';
        if (rawState) {
          hubRunState = rawState.replace('RUN_STATE_', '').toLowerCase();
          next.runState = hubRunState;
          next.lastModified = conv?.state?.updateTime || next.lastModified;
          next.title = conv?.annotations?.title || next.title;
          next.source = 'hub';
        }
      } catch {
        // not found on this hub or hub error
      }
    }

    // SQLite inspector for accurate running/idle and step count
    try {
      const sqlite = await import('./agy.mjs');
      const info = await sqlite.readConversationInspector(geminiRoot, appDataDir, conversationId);
      if (info.summaryStatus) {
        next.summaryStatus = info.summaryStatus;
      }
      if (info.notFullyIdle !== null && info.notFullyIdle !== undefined) {
        next.notFullyIdle = info.notFullyIdle;
      }
      if (info.lastStepIdx >= 0) {
        next.lastStepIdx = info.lastStepIdx;
        next.lastStepIsError = Boolean(info.lastStepIsError);
      }
      if (info.lastModified) next.lastModified = info.lastModified;
      if (info.dbMtimeMs) next.dbMtimeMs = info.dbMtimeMs;
      if (info.dbExists || info.summaryStatus) {
        next.source = next.source === 'hub' ? 'hub+sqlite' : 'sqlite';
      }
    } catch {
      // ignore inspector failures
    }

    return this.finalizeSessionState(conversationId, next, cached);
  }

  finalizeSessionState(conversationId, next, cached) {
    const now = next.checkedAt || Date.now();
    // Decide running vs idle robustly
    let running = false;
    if (next.runState === 'running' || next.runState === 'cancelling') running = true;
    if (next.summaryStatus === 'running') running = true;
    if (next.notFullyIdle === true) running = true;
    // If hub says idle, trust it unless sqlite summary says running very recently
    if (next.runState === 'idle' && next.summaryStatus === 'running') {
      // Favor the sqlite summary when not_fully_idle is set; otherwise hub is authoritative for live transitions
      if (next.notFullyIdle === true) running = true;
      else running = false;
    }
    if (!running && next.lastStepIsError && next.summaryStatus === 'error') {
      // treat errored sessions as settled/idle for queue purposes
      running = false;
    }

    next.isRunning = running;
    next.isIdle = !running;
    if (running) {
      next.idleSince = null;
    } else {
      const prevIdleSince = cached && cached.isIdle ? cached.idleSince : null;
      next.idleSince = prevIdleSince || now;
      if (!next.runState || next.runState === 'unknown') {
        next.runState = next.summaryStatus || (next.isIdle ? 'idle' : 'running');
      }
    }
    this.sessionCache.set(conversationId, next);
    return next;
  }

  // ------------------------------------------------------------------ Tick / evaluation

  async tick() {
    if (this.stopping) return;
    if (!this.qcfg.enabled) return;

    const items = this.store.listQueueItems();
    if (items.length === 0) return;

    const probe = this.prober?.get?.() || { online: true };
    const now = Date.now();
    const activeItems = items
      .filter((i) => i.enabled !== false && !['done', 'failed', 'cancelled'].includes(i.status))
      .sort((a, b) => {
        if ((b.priority || 0) !== (a.priority || 0)) return (b.priority || 0) - (a.priority || 0);
        return (a.order || 0) - (b.order || 0) || (a.createdAt || 0) - (b.createdAt || 0);
      });

    for (const item of activeItems) {
      if (this.stopping) break;
      if (this.inFlight.has(item.id)) continue;
      if (this.inFlight.size >= this.qcfg.maxConcurrency) break;

      let ready = false;
      try {
        ready = await this.evaluateItem(item, { now, probe });
      } catch (err) {
        this.emit('queue_eval_error', `Error evaluating queue item “${item.title}”: ${err?.message || err}`, { queueId: item.id }, 'warn');
        continue;
      }
      if (!ready) continue;
      if (!probe.online) {
        if (item.status !== 'waiting_network') {
          const updated = { ...item, status: 'waiting_network', updatedAt: Date.now() };
          this.store.upsertQueueItem(updated);
          this.emit(
            'queue_waiting_network',
            `Network offline. Holding queue item “${item.title}” until connectivity returns.`,
            { queueId: item.id },
            'warn'
          );
        }
        continue;
      }

      const runPromise = this.executeItem(item)
        .catch((err) => {
          this.emit('queue_error', `Unexpected queue error for “${item.title}”: ${err?.message || err}`, { queueId: item.id }, 'error');
        })
        .finally(() => {
          this.inFlight.delete(item.id);
          // Follow-up tick so chained items / newly-woken targets proceed promptly
          if (!this.stopping) {
            const follow = setTimeout(() => {
              if (!this.stopping) this.tick().catch(() => {});
            }, 500);
            if (follow.unref) follow.unref();
          }
        });
      this.inFlight.add(item.id);
    }
  }

  async evaluateItem(item, { now, probe }) {
    const trigger = item.trigger || { type: 'manual' };
    const cfg = this.qcfg;

    // If network offline, keep waiting (manual/queued items wait for online)
    if (probe && probe.online === false) {
      if (['waiting_sessions', 'waiting_schedule', 'pending', 'waiting_deps'].includes(item.status) && !item.forceRunAt) {
        // do not change trigger semantics, just hold
      }
      return false;
    }

    // Retry backoff
    if (item.nextRetryAt && item.nextRetryAt > now) return false;

    // Manual override ("Run now")
    if (item.forceRunAt && item.forceRunAt <= now) {
      if (!this.qcfg.enabled) return false;
      return true;
    }

    // 1) Dependencies on other queue items
    if (Array.isArray(item.dependsOn) && item.dependsOn.length > 0) {
      const deps = item.dependsOn.map((id) => this.store.getQueueItem(id));
      const failedDep = deps.find((d) => d && ['failed', 'cancelled'].includes(d.status));
      if (failedDep) {
        // Dependencies failed -> mark this item failed with clear reason unless it's a trigger-only reference
        const updated = {
          ...item,
          status: 'failed',
          lastError: `Dependency “${failedDep.title}” ended with status ${failedDep.status}`,
          lastErrorCategory: 'dependency_failed',
          completedAt: now,
          updatedAt: now,
        };
        this.store.upsertQueueItem(updated);
        this.emit('queue_failed', `Queue item “${item.title}” skipped because dependency “${failedDep.title}” ${failedDep.status}.`, { queueId: item.id }, 'error');
        return false;
      }
      const allDone = deps.every((d) => d && d.status === 'done');
      if (!allDone) {
        if (item.status !== 'waiting_deps') {
          this.store.upsertQueueItem({ ...item, status: 'waiting_deps', updatedAt: now });
        }
        return false;
      }
    }

    // 2) Trigger condition
    switch (trigger.type) {
      case 'manual':
        break;

      case 'after_delay': {
        const due = item.nextEligibleAt ?? ((item.createdAt || now) + (trigger.delaySec || 0) * 1000);
        if (now < due) {
          if (item.status !== 'waiting_schedule') {
            this.store.upsertQueueItem({ ...item, status: 'waiting_schedule', nextEligibleAt: due, updatedAt: now });
          }
          return false;
        }
        break;
      }

      case 'at_time': {
        const due = trigger.atMs || item.nextEligibleAt;
        if (!due) return false;
        if (now < due) {
          if (item.status !== 'waiting_schedule') {
            this.store.upsertQueueItem({ ...item, status: 'waiting_schedule', nextEligibleAt: due, updatedAt: now });
          }
          return false;
        }
        break;
      }

      case 'after_session':
      case 'after_sessions':
      case 'after_any_session': {
        const ids = trigger.conversationIds || [];
        if (ids.length === 0) return true; // nothing to wait for
        const states = [];
        for (const cid of ids) {
          const st = await this.getSessionState(cid, { appDataDir: trigger.appDataDir || 'antigravity' });
          states.push(st);
        }
        const settleMs = cfg.settleMs;
        const isSettled = (st) => st.isIdle && st.idleSince && now - st.idleSince >= settleMs;
        const mode = trigger.type === 'after_any_session' ? 'any' : (trigger.mode === 'any' ? 'any' : 'all');
        const satisfied = mode === 'any' ? states.some(isSettled) : states.every(isSettled);

        if (!satisfied) {
          if (item.status !== 'waiting_sessions') {
            this.store.upsertQueueItem({
              ...item,
              status: 'waiting_sessions',
              lastWaitInfo: {
                at: now,
                watched: ids.map((id, i) => ({
                  conversationId: id,
                  runState: states[i].runState,
                  summaryStatus: states[i].summaryStatus,
                  isIdle: states[i].isIdle,
                })),
              },
              updatedAt: now,
            });
          } else if (item.lastWaitInfo?.at == null || now - item.lastWaitInfo.at > 15000) {
            // Refresh wait telemetry periodically without spamming events
            this.store.upsertQueueItem({
              ...item,
              lastWaitInfo: {
                at: now,
                watched: ids.map((id, i) => ({
                  conversationId: id,
                  runState: states[i].runState,
                  summaryStatus: states[i].summaryStatus,
                  isIdle: states[i].isIdle,
                })),
              },
            });
          }
          return false;
        }
        break;
      }

      case 'after_queue_item': {
        const ids = trigger.fromItemIds || [];
        if (ids.length === 0) break;
        const deps = ids.map((id) => this.store.getQueueItem(id));
        const failed = deps.find((d) => d && ['failed', 'cancelled'].includes(d.status));
        if (failed) {
          this.store.upsertQueueItem({
            ...item,
            status: 'failed',
            lastError: `Triggered after queue item “${failed.title}” which ended as ${failed.status}`,
            lastErrorCategory: 'dependency_failed',
            completedAt: now,
            updatedAt: now,
          });
          return false;
        }
        if (!deps.every((d) => d && d.status === 'done')) {
          if (item.status !== 'waiting_deps') {
            this.store.upsertQueueItem({ ...item, status: 'waiting_deps', updatedAt: now });
          }
          return false;
        }
        break;
      }

      default:
        break;
    }

    // 3) Optional post-trigger delay (after_sessions / after_queue_item + delaySec)
    if (['after_sessions', 'after_session', 'after_any_session', 'after_queue_item', 'manual'].includes(trigger.type) && trigger.delaySec > 0) {
      const due = item.nextEligibleAt || (now + Math.round(trigger.delaySec * 1000));
      if (now < due) {
        if (item.status !== 'waiting_schedule') {
          this.store.upsertQueueItem({ ...item, status: 'waiting_schedule', nextEligibleAt: due, updatedAt: now });
        }
        return false;
      }
    }

    // 4) For send_message / babysit / recover actions targeting an existing conversation,
    //    wait until the target session is idle before sending (unless allowWhileRunning).
    const action = item.action || {};
    if (
      ['send_message', 'babysit_session', 'recover_session'].includes(action.type) &&
      action.conversationId &&
      !action.allowWhileRunning
    ) {
      const targetState = await this.getSessionState(action.conversationId, { appDataDir: trigger.appDataDir || 'antigravity' });
      if (targetState.isRunning) {
        if (item.status !== 'waiting_sessions') {
          this.store.upsertQueueItem({
            ...item,
            status: 'waiting_sessions',
            lastWaitInfo: {
              at: now,
              targetRunning: true,
              targetConversationId: action.conversationId,
              runState: targetState.runState,
            },
            updatedAt: now,
          });
        }
        return false;
      }
      // Small settle delay when target just became idle
      if (targetState.idleSince && cfg.settleMs > 0 && now - targetState.idleSince < Math.min(cfg.settleMs, 1500) && item.attempts === 0) {
        return false;
      }
    }

    return true;
  }

  // ------------------------------------------------------------------ Execution

  async executeItem(item) {
    const cfg = this.qcfg;
    const startTs = Date.now();
    const action = item.action || {};
    const attempt = (item.attempts || 0) + 1;

    let working = {
      ...item,
      status: 'running',
      attempts: attempt,
      startedAt: item.startedAt || startTs,
      updatedAt: startTs,
      lastError: null,
      lastErrorCategory: null,
      forceRunAt: null,
      nextRetryAt: null,
      actionState: {
        createdConversationId: action.conversationId || '',
        sentCount: 0,
        nextSendAt: null,
        responses: [],
        ...(item.actionState || {}),
      },
    };
    // Reset per-run counters if retrying after failure
    if (attempt > 1 || item.status !== 'running') {
      working.actionState = {
        createdConversationId: action.type === 'create_session' && item.actionState?.createdConversationId ? item.actionState.createdConversationId : action.conversationId || '',
        sentCount: 0,
        nextSendAt: null,
        responses: [],
      };
    }
    this.store.upsertQueueItem(working);

    this.emit(
      'queue_triggered',
      `Queue item “${working.title}” triggered → ${describeAction(action)} (attempt ${attempt}/${working.maxAttempts}).`,
      { queueId: working.id, actionType: action.type },
      'info'
    );

    try {
      let result = null;
      switch (action.type) {
        case 'none':
          result = { ok: true, summary: 'No-op item completed' };
          break;

        case 'send_message':
          result = await this.executeSendMessage(working);
          break;

        case 'create_session':
          result = await this.executeCreateSession(working);
          break;

        case 'babysit_session':
          result = await this.executeBabysitSession(working);
          break;

        case 'recover_session':
          result = await this.executeRecoverSession(working);
          break;

        default:
          throw new Error(`Unknown queue action type: ${action.type}`);
      }

      if (!result.ok) {
        throw new Error(result.error || 'Action failed');
      }

      const now = Date.now();
      const durationMs = now - startTs;
      const finalItem = {
        ...working,
        status: 'done',
        completedAt: now,
        updatedAt: now,
        lastError: null,
        lastErrorCategory: null,
        actionState: {
          ...working.actionState,
          ...(result.actionState || {}),
        },
        result: {
          ok: true,
          ...result,
          durationMs,
          attempts: attempt,
        },
        runs: [
          ...(working.runs || []).slice(-20),
          { ts: now, ok: true, durationMs, attempt, summary: result.summary || 'Completed' },
        ],
      };
      this.store.upsertQueueItem(finalItem);
      this.store.state.stats = this.store.state.stats || {};
      this.store.state.stats.totalQueueExecuted = (this.store.state.stats.totalQueueExecuted || 0) + 1;
      this.store.recordQueueRun({
        ts: now,
        queueId: finalItem.id,
        title: finalItem.title,
        ok: true,
        durationMs,
        summary: result.summary || 'Completed',
      });
      this.emit(
        'queue_succeeded',
        `Queue item “${finalItem.title}” completed: ${result.summary || 'done'} (${Math.round(durationMs / 100) / 10}s).`,
        { queueId: finalItem.id, conversationId: result.conversationId || finalItem.actionState?.createdConversationId || '' },
        'success'
      );
      return finalItem;
    } catch (err) {
      const now = Date.now();
      const errorText = err?.message || String(err);
      const classified = classifyRecoveryError(errorText);
      const canRetry = attempt < (working.maxAttempts || cfg.defaultMaxAttempts);
      const backoffMs = Math.min(120000, cfg.defaultRetryBackoffMs * Math.pow(2, Math.max(0, attempt - 1)));

      const failedItem = {
        ...working,
        status: canRetry ? 'pending' : 'failed',
        nextRetryAt: canRetry ? now + backoffMs : null,
        nextEligibleAt: canRetry ? now + backoffMs : working.nextEligibleAt,
        lastError: errorText,
        lastErrorCategory: classified.category,
        completedAt: canRetry ? null : now,
        updatedAt: now,
        runs: [
          ...(working.runs || []).slice(-20),
          {
            ts: now,
            ok: false,
            durationMs: now - startTs,
            attempt,
            error: errorText.slice(0, 300),
            category: classified.category,
            willRetry: canRetry,
          },
        ],
      };
      this.store.upsertQueueItem(failedItem);
      this.emit(
        canRetry ? 'queue_retry_scheduled' : 'queue_failed',
        canRetry
          ? `Queue item “${failedItem.title}” failed (${classified.category}): ${errorText.slice(0, 140)}. Retrying in ${Math.round(backoffMs / 1000)}s.`
          : `Queue item “${failedItem.title}” failed permanently after ${attempt} attempt(s): ${errorText.slice(0, 160)}`,
        { queueId: failedItem.id, attempt, category: classified.category },
        canRetry ? 'warn' : 'error'
      );
      if (!canRetry) {
        this.store.state.stats = this.store.state.stats || {};
        this.store.state.stats.totalQueueFailed = (this.store.state.stats.totalQueueFailed || 0) + 1;
        this.store.recordQueueRun({
          ts: now,
          queueId: failedItem.id,
          title: failedItem.title,
          ok: false,
          durationMs: now - startTs,
          error: errorText.slice(0, 300),
        });
      }
      return failedItem;
    }
  }

  async executeSendMessage(working) {
    const action = working.action;
    const convId = working.actionState?.createdConversationId || action.conversationId;
    if (!convId) throw new Error('No target conversationId for send_message');
    const messages = action.messages || [];
    const stepDelayMs = Math.max(0, (action.stepDelaySec ?? this.qcfg.defaultStepDelaySec) * 1000);

    let sentCount = working.actionState?.sentCount || 0;
    const responses = [...(working.actionState?.responses || [])];

    for (let i = sentCount; i < messages.length; i++) {
      // If a previous message in this run scheduled a delay, respect it
      if (i > sentCount && stepDelayMs > 0) {
        await sleep(stepDelayMs);
      }
      const text = messages[i];
      const res = await this.deliverMessage(convId, text, working);
      responses.push({
        index: i,
        ts: Date.now(),
        ok: true,
        via: res.via,
        responsePreview: (res.response || '').slice(0, 200),
      });
      sentCount = i + 1;
      // Persist progress after each message so crashes resume from next message
      working = {
        ...working,
        actionState: {
          ...working.actionState,
          createdConversationId: convId,
          sentCount,
          responses,
        },
        updatedAt: Date.now(),
      };
      this.store.upsertQueueItem(working);
      if (messages.length > 1) {
        this.emit('queue_step', `Sent message ${sentCount}/${messages.length} to ${convId.slice(0, 8)} (${res.via}).`, { queueId: working.id, conversationId: convId }, 'info');
      }
    }

    return {
      ok: true,
      conversationId: convId,
      sentCount,
      summary: `Sent ${messages.length} message${messages.length === 1 ? '' : 's'} to ${convId.slice(0, 8)}`,
      actionState: { createdConversationId: convId, sentCount, responses },
    };
  }

  async executeCreateSession(working) {
    const action = working.action;
    const messages = action.messages || [];
    const trigger = working.trigger || {};
    const projectId = action.projectId || trigger.projectId || process.env.ANTIGRAVITY_PROJECT_ID || 'outside-of-project';
    const title = action.title || working.title;
    const tags = action.tags && action.tags.length > 0 ? action.tags : ['babysit-queue'];

    let hub = getActiveHub({ geminiRoot: getGeminiRoot(), maxAgeMs: 0 });
    let conv = null;
    let via = 'hub';

    if (this.customCreate) {
      conv = await this.customCreate({ title, projectId, model: action.model, tags, prompt: messages[0] });
      via = 'custom';
    } else if (hub) {
      try {
        conv = await createConversationViaHub(hub, {
          title,
          projectId,
          model: action.model || undefined,
          tags,
          prompt: messages.length > 0 ? [{ text: messages[0] }] : undefined,
        });
      } catch (err) {
        // Retry without projectId if project rejected
        if (/project/i.test(err?.message || '') && projectId) {
          conv = await createConversationViaHub(hub, {
            title,
            model: action.model || undefined,
            tags,
            prompt: messages.length > 0 ? [{ text: messages[0] }] : undefined,
          });
        } else {
          throw err;
        }
      }
    } else {
      // Fallback: CLI creates a new conversation
      via = 'cli';
      const cliRes = await runAgyTurn(
        { conversationId: null, appDataDir: 'antigravity', workspacePath: '', skipPermissions: action.skipPermissions },
        this.config,
        { prompt: messages[0] || title, model: action.model || undefined, timeoutSec: 120 }
      );
      if (!cliRes.ok) throw new Error(cliRes.error || 'CLI failed to create conversation');
      conv = { id: cliRes.conversationId, state: { runState: 'RUN_STATE_RUNNING' }, annotations: { title } };
    }

    const newConvId = conv?.id;
    if (!newConvId) throw new Error('CreateConversation did not return a conversation id');

    let sentCount = messages.length > 0 ? 1 : 0;
    const responses = [];
    const stepDelayMs = Math.max(0, (action.stepDelaySec ?? this.qcfg.defaultStepDelaySec) * 1000);

    const ensureBabysit = () => {
      if (!action.babysit || !this.engine) return;
      try {
        this.engine.addSession({
          conversationId: newConvId,
          title,
          appDataDir: 'antigravity',
          primaryModel: action.primaryModel || action.model || '',
          fallbackModels: action.fallbackModels || [],
          skipPermissions: action.skipPermissions,
          source: 'queue',
        });
      } catch {
        // ignore duplicate babysit error if already tracked
      }
    };

    // Send any remaining messages to the newly created conversation
    if (messages.length > 1 && via !== 'cli') {
      const updatedWorking = {
        ...working,
        actionState: { createdConversationId: newConvId, sentCount, responses },
      };
      this.store.upsertQueueItem(updatedWorking);
      await sleep(stepDelayMs);
      const res = await this.executeSendMessage(updatedWorking);
      ensureBabysit();
      return {
        ok: true,
        conversationId: newConvId,
        createdConversationId: newConvId,
        sentCount: res.sentCount,
        via,
        summary: `Created session ${newConvId.slice(0, 8)} and sent ${res.sentCount} message(s)`,
        actionState: res.actionState,
      };
    }

    // Optionally enable Babysit on the newly created session
    ensureBabysit();

    return {
      ok: true,
      conversationId: newConvId,
      createdConversationId: newConvId,
      sentCount,
      via,
      summary: `Created session ${newConvId.slice(0, 8)}${sentCount ? ' with initial prompt' : ''}`,
      actionState: { createdConversationId: newConvId, sentCount, responses },
    };
  }

  async executeBabysitSession(working) {
    const action = working.action;
    const convId = action.conversationId;
    if (!convId) throw new Error('action.conversationId is required for babysit_session');
    if (!this.engine) throw new Error('Babysit engine is not available');

    const status = this.engine.listSessions();
    const existing = status.find((s) => s.conversationId === convId || s.id === convId);
    if (existing) {
      this.engine.updateSession(existing.id, {
        enabled: true,
        status: 'watching',
        backoffUntil: null,
        consecutiveFailures: 0,
        ...(action.primaryModel ? { primaryModel: action.primaryModel, activeModel: action.primaryModel, isOnFallback: false } : {}),
        ...(action.fallbackModels?.length ? { fallbackModels: action.fallbackModels } : {}),
        ...(action.skipPermissions ? { skipPermissions: true } : {}),
      });
      return { ok: true, conversationId: convId, sessionId: existing.id, summary: `Ensured Babysit active for ${convId.slice(0, 8)}` };
    }
    const session = this.engine.addSession({
      conversationId: convId,
      title: action.title || working.title,
      appDataDir: 'antigravity',
      primaryModel: action.primaryModel || '',
      fallbackModels: action.fallbackModels || [],
      skipPermissions: action.skipPermissions,
      source: 'queue',
    });
    return { ok: true, conversationId: convId, sessionId: session.id, summary: `Enabled Babysit for ${convId.slice(0, 8)}` };
  }

  async executeRecoverSession(working) {
    const action = working.action;
    const convId = action.conversationId;
    if (!convId) throw new Error('action.conversationId is required for recover_session');
    if (!this.engine) throw new Error('Babysit engine is not available');
    const sessions = this.engine.listSessions();
    const match = sessions.find((s) => s.conversationId === convId || s.id === convId);
    if (!match) throw new Error(`No babysat session found for ${convId.slice(0, 8)}`);
    const res = this.engine.signalSession(match.id, {
      cause: 'manual',
      error: 'Triggered by queue item',
      source: 'queue',
    });
    if (!res.matched) throw new Error('Babysit engine did not match session for recovery');
    return { ok: true, conversationId: convId, sessionId: match.id, summary: `Triggered recovery for ${convId.slice(0, 8)}` };
  }

  async deliverMessage(conversationId, text, working) {
    if (this.customSend) {
      const res = await this.customSend({ conversationId, cascadeId: conversationId, text, working });
      return { via: 'custom', response: res?.response || '', ...res };
    }

    const geminiRoot = getGeminiRoot();
    const hub = getActiveHub({ geminiRoot, maxAgeMs: 0 });
    let hubErr = null;

    if (hub) {
      try {
        const res = await sendUserCascadeMessageViaHub(hub, {
          cascadeId: conversationId,
          text,
          timeoutMs: this.qcfg.hubTimeoutMs,
        });
        return { via: 'hub', response: res?.response || '', ok: true };
      } catch (err) {
        hubErr = err;
      }
    }

    // Fallback to `agy --conversation <id> -p <text>`
    try {
      const cliRes = await runAgyTurn(
        {
          conversationId,
          appDataDir: 'antigravity',
          workspacePath: '',
          skipPermissions: working.action?.skipPermissions === true,
        },
        this.config,
        { prompt: text, model: working.action?.model || undefined, timeoutSec: 900 }
      );
      if (cliRes.ok) {
        return { via: 'cli', response: cliRes.response || '', ok: true };
      }
      throw new Error(cliRes.error || 'CLI delivery failed');
    } catch (cliErr) {
      const hubMsg = hubErr ? `hub: ${hubErr.message}; ` : '';
      throw new Error(`Failed to deliver message to ${conversationId.slice(0, 8)} (${hubMsg}cli: ${cliErr.message})`);
    }
  }
}

function sleep(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    if (t.unref) t.unref();
  });
}

export function describeTrigger(trigger = {}) {
  const t = trigger.type || 'manual';
  const ids = trigger.conversationIds || [];
  const short = (id) => String(id).slice(0, 8);
  let base = 'Manual';
  if (t === 'after_session' || t === 'after_sessions') {
    const verb = trigger.mode === 'any' ? 'after ANY of' : 'after ALL of';
    base = ids.length ? `${verb} ${ids.map(short).join(', ')} finish` : 'When sessions finish';
  } else if (t === 'after_any_session') {
    base = ids.length ? `after ANY of ${ids.map(short).join(', ')} finish` : 'When any session finishes';
  } else if (t === 'after_delay') {
    base = `After ${trigger.delaySec || 0}s delay`;
  } else if (t === 'at_time') {
    base = `At ${trigger.atMs ? new Date(trigger.atMs).toLocaleString() : 'scheduled time'}`;
  } else if (t === 'after_queue_item') {
    base = `After queue item(s) ${(trigger.fromItemIds || []).map(short).join(', ')}`;
  }
  if (trigger.delaySec > 0 && !['after_delay', 'at_time'].includes(t)) {
    base += ` + ${trigger.delaySec}s settle`;
  }
  return base;
}

export function describeAction(action = {}) {
  const t = action.type || 'none';
  const count = (action.messages || []).length;
  const short = (id) => String(id || '').slice(0, 8);
  if (t === 'send_message') {
    return `Send ${count} message${count === 1 ? '' : 's'} to ${short(action.conversationId)}`;
  }
  if (t === 'create_session') {
    return `Create new session${action.title ? ` “${action.title}”` : ''} (${count} msg)`;
  }
  if (t === 'babysit_session') return `Enable Babysit on ${short(action.conversationId)}`;
  if (t === 'recover_session') return `Trigger recovery on ${short(action.conversationId)}`;
  return 'No-op';
}
