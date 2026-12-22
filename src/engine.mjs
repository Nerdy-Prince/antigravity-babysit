import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { StateStore, readSpoolEntries, clearSpoolFile } from './store.mjs';
import { HealthProber } from './probe.mjs';
import { ModelRegistry } from './models.mjs';
import { EventBus } from './events.mjs';
import {
  readDaemonHubs,
  listConversationsViaHub,
  getConversationViaHub,
  readConversationInspector,
  resolveAppDataDir,
  getTargetApp,
} from './agy.mjs';
import {
  classifyRecoveryError,
  runAgyTurn,
  writeSpoolEntry,
} from './agy-cli.mjs';
import { getGeminiRoot, DEFAULT_CONTINUATION_PROMPT, VERSION } from './config.mjs';

const ISO = () => new Date().toISOString();

export class BabysitEngine {
  constructor({
    config,
    store,
    bus,
    prober,
    models,
    customCliRunner = null,
    customHubLister = null,
    customInspector = null,
    customNetworkProbe = null,
    overrideHome = null,
  } = {}) {
    this.config = config;
    this.store = store || new StateStore(overrideHome);
    this.bus = bus || new EventBus();
    this.prober = prober || new HealthProber(config);
    this.models = models || new ModelRegistry(config);
    this.customCliRunner = customCliRunner;
    this.customHubLister = customHubLister;
    this.customInspector = customInspector;
    this.overrideHome = overrideHome;

    this.inFlight = new Map(); // sessionId -> Promise
    this.pendingSignals = new Map(); // sessionId -> { reason, cause, ts }
    this.started = false;
    this.timers = [];
    this.activeRuns = new Set();
    this.stopping = false;
  }

  start() {
    if (this.started) return;
    this.started = true;
    this.stopping = false;

    const { bootedUncleanly } = this.store.load();
    this.bus.seed(this.store.state.events || []);
    this.store.markBooting();
    this.store.state.daemon.version = VERSION;

    if (bootedUncleanly) {
      this.emit(
        'system',
        'watchdog_boot',
        'Daemon restarted after an unclean shutdown (possible power loss or crash). Checking babysat sessions automatically.',
        { unclean: true },
        'warn'
      );
    } else {
      this.emit('system', 'watchdog_boot', 'Babysit daemon started.', {}, 'info');
    }

    // Fast scan on startup
    this.tick().catch(() => {});

    const checkMs = Math.max(1000, this.config.engine?.checkIntervalMs || 3000);
    this.timers.push(
      setInterval(() => {
        if (!this.stopping) this.tick().catch(() => {});
      }, checkMs)
    );

    if (this.config.probe?.enabled) {
      const probeMs = Math.max(2000, this.config.probe?.intervalMs || 5000);
      this.timers.push(
        setInterval(() => {
          if (!this.stopping) {
            this.prober
              .probeOnce()
              .then(() => this.persistEventsOnly())
              .catch(() => {});
          }
        }, probeMs)
      );
    }

    // Heartbeat every 10s
    this.timers.push(
      setInterval(() => {
        if (this.stopping) return;
        this.store.heartbeat();
        this.flushSpool();
      }, 10000)
    );

    for (const t of this.timers) {
      if (t.unref) t.unref();
    }
  }

  async stop() {
    this.stopping = true;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];

    // Wait briefly for active CLI turns to finish or kill them
    for (const pid of Array.from(this.activeRuns)) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        // ignore
      }
    }
    this.activeRuns.clear();

    this.persistEventsOnly();
    this.store.markCleanShutdown();
  }

  persistEventsOnly() {
    this.store.state.events = this.bus.events.slice(-300);
    this.store.scheduleSave();
  }

  emit(type, subtype, message, data = {}, level = 'info') {
    const ev = this.bus.emit(subtype, message, { ...data, category: type }, level);
    this.store.state.events = this.bus.events.slice(-300);
    this.store.scheduleSave();
    return ev;
  }

  // ------------------------------------------------------------------ Sessions CRUD

  getSettingsSnapshot() {
    return {
      prober: this.prober.get(),
      models: this.models.cache.models,
      gateway: this.models.getGatewayConfig(),
    };
  }

  listSessions() {
    this.store.pruneExpiredCooldowns();
    return this.store.listSessions().map((s) => this.decorateSession(s));
  }

  decorateSession(session) {
    const now = Date.now();
    const cooldown = session.primaryModel ? this.store.getCooldown(session.primaryModel) : null;
    return {
      ...session,
      primaryCoolingDown: Boolean(cooldown && cooldown.until > now),
      primaryCooldownUntil: cooldown && cooldown.until > now ? cooldown.until : null,
      primaryCooldownReason: cooldown && cooldown.until > now ? cooldown.reason : null,
      isRunningNow: this.inFlight.has(session.id),
    };
  }

  addSession(input) {
    const id = input.id || crypto.randomUUID();
    const conversationId = input.conversationId || id;
    const now = Date.now();
    const session = {
      id,
      conversationId,
      title: input.title || `Session ${conversationId.slice(0, 8)}`,
      workspacePath: input.workspacePath || '',
      appDataDir: input.appDataDir || 'antigravity',
      status: input.status || 'watching', // watching | paused | waiting_network | waiting_primary | recovering | completed | attention
      enabled: input.enabled !== false,
      primaryModel: input.primaryModel || this.models.cache.defaultModelId || '',
      activeModel: input.primaryModel || this.models.cache.defaultModelId || '',
      isOnFallback: false,
      fallbackModels: Array.isArray(input.fallbackModels)
        ? input.fallbackModels.filter(Boolean)
        : [],
      continuationPrompt: input.continuationPrompt || '',
      skipPermissions: input.skipPermissions === true,
      effort: input.effort || '',
      mode: input.mode || '',
      maxRecoveriesPerHour: Number(input.maxRecoveriesPerHour) || 20,
      createdAt: now,
      updatedAt: now,
      lastCheckedAt: null,
      lastHealthyAt: now,
      lastActivityAt: now,
      lastResumeAt: null,
      lastResumeModel: null,
      lastError: null,
      lastErrorCategory: null,
      failureCount: 0,
      consecutiveFailures: 0,
      backoffUntil: null,
      recoveriesCount: 0,
      failoverCount: 0,
      primaryRestoreCount: 0,
      primaryRestoredAt: null,
      lastKnownRunState: 'unknown',
      lastKnownStepCount: 0,
      lastKnownStepIdx: -1,
      lastKnownStepType: null,
      lastResumeCompletedAt: null,
      lastResumeSummary: null,
      recentRecoveries: [],
      source: input.source || 'manual', // manual | discovered | hook | adoption
      notes: input.notes || '',
    };
    this.store.upsertSession(session);
    this.emit(
      'session',
      'session_added',
      `Babysit activated for “${session.title}” (primary: ${session.primaryModel || 'auto'})`,
      { sessionId: session.id, conversationId: session.conversationId, primaryModel: session.primaryModel },
      'success'
    );
    return this.decorateSession(session);
  }

  updateSession(id, patch) {
    const existing = this.store.getSession(id);
    if (!existing) return null;
    const updated = {
      ...existing,
      ...patch,
      id: existing.id,
      updatedAt: Date.now(),
    };
    // If primaryModel explicitly changed, update activeModel when not on fallback or reset fallback flag
    if (patch.primaryModel && patch.primaryModel !== existing.primaryModel) {
      updated.activeModel = patch.primaryModel;
      updated.isOnFallback = false;
      updated.status = updated.enabled === false ? 'paused' : 'watching';
      updated.consecutiveFailures = 0;
      updated.failureCount = 0;
    }
    if (patch.enabled === false) {
      updated.status = 'paused';
    } else if (patch.enabled === true && existing.enabled === false && existing.status === 'paused') {
      updated.status = 'watching';
      updated.backoffUntil = null;
    }
    this.store.upsertSession(updated);
    this.emit('session', 'session_updated', `Updated session “${updated.title}”`, { sessionId: id }, 'info');
    return this.decorateSession(updated);
  }

  removeSession(id) {
    const removed = this.store.removeSession(id);
    this.pendingSignals.delete(id);
    if (removed) {
      this.emit('session', 'session_removed', `Removed babysit from “${removed.title}”`, { sessionId: id }, 'warn');
    }
    return removed;
  }

  // ------------------------------------------------------------------ Signals (from hooks / API / UI)

  signalSession(idOrConversationId, { cause = 'interrupted', error = '', source = 'hook', conversationId = null } = {}) {
    const convId = conversationId || idOrConversationId;
    const session =
      this.store.getSession(idOrConversationId) ||
      this.store.listSessions().find((s) => s.conversationId === convId);
    if (!session) {
      if (conversationId) {
        writeSpoolEntry({ conversationId, cause, error, source, ts: Date.now() });
      }
      return { matched: false };
    }

    this.pendingSignals.set(session.id, {
      reason: cause,
      cause,
      error,
      source,
      ts: Date.now(),
    });

    const updated = {
      ...session,
      lastError: error || session.lastError,
      lastErrorCategory: classifyRecoveryError(error || cause).category,
      updatedAt: Date.now(),
    };
    this.store.upsertSession(updated);
    this.emit(
      'signal',
      'interruption_detected',
      `Interruption detected on “${session.title}” via ${source} (${cause}). Queued for recovery.`,
      { sessionId: session.id, conversationId: session.conversationId, cause, source },
      'warn'
    );

    // Trigger soon
    setTimeout(() => {
      if (!this.stopping) this.tick().catch(() => {});
    }, 300);

    return { matched: true, sessionId: session.id };
  }

  flushSpool() {
    const entries = readSpoolEntries();
    for (const { file, data } of entries) {
      const res = this.signalSession(data.conversationId, {
        cause: data.cause || 'spooled_interruption',
        error: data.error || '',
        source: data.source || 'spool',
        conversationId: data.conversationId,
      });
      clearSpoolFile(file);
      if (!res.matched) {
        // Keep an audit event
        this.emit(
          'signal',
          'spool_unmatched',
          `Spooled interruption for conversation ${data.conversationId.slice(0, 8)} (not currently babysat).`,
          { conversationId: data.conversationId },
          'info'
        );
      }
    }
  }

  // ------------------------------------------------------------------ Discovery

  async discoverConversations({ appDataDir = 'antigravity', live = false } = {}) {
    if (this.customHubLister) {
      return this.customHubLister({ appDataDir, live });
    }
    const geminiRoot = getGeminiRoot();
    const results = new Map();
    const target = getTargetApp(appDataDir === 'antigravity' ? 2 : appDataDir === 'antigravity-cli' ? 0 : 1, geminiRoot);

    // Short-lived cache to keep live hub RPCs cheap under frequent polling from the panel
    const cacheKey = `${target.appDataDir}:${live ? '1' : '0'}`;
    this._discoveryCache = this._discoveryCache || new Map();
    const cached = this._discoveryCache.get(cacheKey);
    const now = Date.now();
    if (cached && now - cached.at < (live ? 2500 : 1500)) {
      return cached.list;
    }

    // 1) Local SQLite / dir scan (fast, ~10ms)
    const { listLocalConversationsFromDb, getActiveHub } = await import('./agy.mjs');
    const localList = await listLocalConversationsFromDb(geminiRoot, target.appDataDir);
    for (const c of localList) {
      results.set(c.id, c);
    }

    // 2) Live hub RPC if available (single freshest active hub, tight timeout)
    if (live || appDataDir === 'antigravity') {
      const hub = getActiveHub({ geminiRoot, maxAgeMs: 1500 }) || readDaemonHubs(geminiRoot)[0];
      if (hub) {
        try {
          const { conversations } = await listConversationsViaHub(hub, { pageSize: 100, timeoutMs: 2500 });
          for (const c of conversations) {
            const existing = results.get(c.id) || {};
            results.set(c.id, {
              ...existing,
              id: c.id,
              title: c.annotations?.title || existing.title || c.state?.summary?.slice(0, 80) || '',
              preview: c.state?.summary || existing.preview || '',
              runState: (c.state?.runState || 'RUN_STATE_IDLE').replace('RUN_STATE_', '').toLowerCase(),
              lastModified: c.state?.updateTime || existing.lastModified || '',
              projectId: c.metadata?.projectId || existing.projectId || '',
              appDataDir: target.appDataDir,
              source: 'hub+local',
            });
          }
        } catch {
          // hub may be busy — keep local snapshot (still returns 99+ conversations)
        }
      }
    }

    const list = Array.from(results.values());
    list.sort((a, b) => String(b.lastModified || '').localeCompare(String(a.lastModified || '')));
    this._discoveryCache.set(cacheKey, { at: Date.now(), list });
    return list;
  }

  async inspectConversation(conversationId, appDataDir = 'antigravity') {
    if (this.customInspector) return this.customInspector(conversationId, appDataDir);
    const geminiRoot = getGeminiRoot();
    const target = getTargetApp(appDataDir === 'antigravity-cli' ? 0 : 2, geminiRoot);
    return readConversationInspector(geminiRoot, target.appDataDir, conversationId);
  }

  // ------------------------------------------------------------------ Model failover helpers

  getModelOrder(session) {
    const order = [];
    const seen = new Set();
    const push = (m) => {
      if (!m) return;
      const clean = String(m).trim();
      if (!clean || seen.has(clean)) return;
      seen.add(clean);
      order.push(clean);
    };
    if (session.primaryModel) push(session.primaryModel);
    if (Array.isArray(session.fallbackModels)) {
      for (const f of session.fallbackModels) push(f);
    }
    if (this.config.recovery?.defaultFallbacks) {
      for (const f of this.config.recovery.defaultFallbacks) push(f);
    }
    return order;
  }

  async pickNextModel(session, { skipModels = new Set(), allowPrimary = true } = {}) {
    const now = Date.now();
    const order = this.getModelOrder(session);
    const candidates = [];

    // 1) Primary first (unless on cooldown or explicitly skipped)
    if (session.primaryModel && allowPrimary && !skipModels.has(session.primaryModel)) {
      const cd = this.store.getCooldown(session.primaryModel);
      if (!cd || cd.until <= now) {
        candidates.push({ model: session.primaryModel, isPrimary: true });
      }
    }

    // 2) Explicit fallbacks
    for (const fb of session.fallbackModels || []) {
      if (skipModels.has(fb)) continue;
      const cd = this.store.getCooldown(fb);
      if (cd && cd.until > now) continue;
      candidates.push({ model: fb, isPrimary: fb === session.primaryModel });
    }

    // 3) Config default fallbacks
    for (const fb of this.config.recovery?.defaultFallbacks || []) {
      if (skipModels.has(fb)) continue;
      if (session.fallbackModels?.includes(fb)) continue;
      const cd = this.store.getCooldown(fb);
      if (cd && cd.until > now) continue;
      candidates.push({ model: fb, isPrimary: fb === session.primaryModel });
    }

    // 4) Auto-discovered gateway models if none left
    if (candidates.length === 0) {
      const { models } = await this.models.refresh(false).catch(() => ({ models: [] }));
      for (const m of models) {
        if (m.modelId === session.primaryModel) continue;
        if (skipModels.has(m.modelId)) continue;
        const cd = this.store.getCooldown(m.modelId);
        if (cd && cd.until > now) continue;
        candidates.push({ model: m.modelId, isPrimary: false, autoDiscovered: true });
      }
    }

    return candidates[0] || null;
  }

  async maybeRestorePrimary(session) {
    if (!session.isOnFallback || !session.primaryModel) return session;
    if (!this.config.recovery?.autoRestorePrimary) return session;
    const reprobeMs = this.config.engine?.primaryReprobeMs || 60000;
    const lastTry = session.lastPrimaryReprobeAt || 0;
    if (Date.now() - lastTry < reprobeMs) return session;

    const updated = { ...session, lastPrimaryReprobeAt: Date.now() };
    const probe = await this.models.probeModel(session.primaryModel);
    if (probe.ok) {
      updated.activeModel = session.primaryModel;
      updated.isOnFallback = false;
      updated.primaryRestoreCount = (session.primaryRestoreCount || 0) + 1;
      updated.primaryRestoredAt = Date.now();
      updated.status = updated.enabled ? 'watching' : 'paused';
      this.store.clearCooldown(session.primaryModel);
      this.store.state.stats.totalPrimaryRestorations = (this.store.state.stats.totalPrimaryRestorations || 0) + 1;
      this.store.upsertSession(updated);
      this.emit(
        'model',
        'primary_restored',
        `Primary model restored for “${session.title}”: ${session.primaryModel}`,
        { sessionId: session.id, primaryModel: session.primaryModel },
        'success'
      );
      return updated;
    }
    this.store.upsertSession(updated);
    return updated;
  }

  // ------------------------------------------------------------------ Main tick loop

  async tick() {
    if (this.stopping) return;
    this.flushSpool();
    const probeState = this.prober.get();

    // Run periodic health probe if due
    const probeInterval = this.config.probe?.intervalMs || 5000;
    const lastProbeMs = probeState.lastCheckAt ? Date.parse(probeState.lastCheckAt) : 0;
    if (this.config.probe?.enabled && Date.now() - lastProbeMs >= probeInterval) {
      await this.prober.probeOnce().catch(() => {});
    }

    // Refresh conversation index / hub status lazily
    await this.refreshLiveStatuses().catch(() => {});

    const sessions = this.store.listSessions();
    for (const session of sessions) {
      if (this.stopping) break;
      if (!session.enabled || session.status === 'paused' || session.status === 'completed') continue;
      if (session.status === 'attention') continue;
      if (this.inFlight.has(session.id)) continue;

      this.evaluateSession(session).catch((err) => {
        this.emit('system', 'engine_error', `Error evaluating session “${session.title}”: ${err?.message || err}`, { sessionId: session.id }, 'error');
      });
    }
  }

  async refreshLiveStatuses() {
    if (!this.config.engine?.monitorConversations) return;
    const sessions = this.store.listSessions().filter((s) => s.enabled && s.status !== 'paused' && s.status !== 'completed');
    if (sessions.length === 0) return;

    // Group by appDataDir and inspect local DB (fast, no RPC needed for step count/errors)
    for (const session of sessions) {
      try {
        const info = await this.inspectConversation(session.conversationId, session.appDataDir);
        const updated = {
          ...session,
          lastCheckedAt: Date.now(),
          lastKnownStepCount: info.stepCount,
          lastKnownStepIdx: info.lastStepIdx,
          lastKnownStepType: info.lastStepType,
        };
        // Detect new error step added after our last resume
        if (info.hasErrorMarker && info.lastStepIdx > session.lastKnownStepIdx) {
          const classified = classifyRecoveryError(info.lastStepError || '');
          updated.lastError = info.lastStepError;
          updated.lastErrorCategory = classified.category;
          if (classified.retryable) {
            this.pendingSignals.set(session.id, {
              reason: `error_step:${classified.category}`,
              cause: classified.category,
              error: info.lastStepError,
              source: 'sqlite_watch',
              ts: Date.now(),
            });
          }
        }
        if (info.dbMtimeMs && info.dbMtimeMs > (session.lastKnownDbMtimeMs || 0)) {
          updated.lastKnownDbMtimeMs = info.dbMtimeMs;
          updated.lastActivityAt = info.dbMtimeMs;
        }
        this.store.upsertSession(updated);
      } catch {
        // ignore individual file errors
      }
    }
  }

  async evaluateSession(session) {
    const now = Date.now();
    const probeState = this.prober.get();

    // 1) Check if currently running a turn
    if (this.inFlight.has(session.id)) return;
    if (session.backoffUntil && session.backoffUntil > now) return;

    // 2) Restore primary if on fallback (periodic probe)
    let current = session;
    if (current.isOnFallback && current.status === 'watching' && this.config.recovery?.autoRestorePrimary) {
      current = await this.maybeRestorePrimary(current);
    }

    const signal = this.pendingSignals.get(current.id);
    const isNetworkIssue =
      signal?.cause === 'network' ||
      current.lastErrorCategory === 'network' ||
      current.status === 'waiting_network';
    const isRateLimitIssue =
      signal?.cause === 'rate_limit' ||
      current.lastErrorCategory === 'rate_limit' ||
      current.status === 'waiting_primary';

    const shouldRecover = Boolean(signal);
    if (!shouldRecover) return;

    // Check concurrency limit
    const maxConc = this.config.engine?.maxConcurrency || 2;
    if (this.inFlight.size >= maxConc) return;

    // Check hourly rate guard
    const oneHourAgo = now - 3600000;
    const recentCount = (current.recentRecoveries || []).filter((r) => r.ts > oneHourAgo).length;
    const maxPerHour = current.maxRecoveriesPerHour || 20;
    if (recentCount >= maxPerHour) {
      const updated = {
        ...current,
        status: 'attention',
        lastError: `Paused automatically: exceeded ${maxPerHour} recovery attempts/hour.`,
        backoffUntil: now + 15 * 60 * 1000,
      };
      this.store.upsertSession(updated);
      this.emit(
        'session',
        'recovery_limit_reached',
        `Auto-paused “${current.title}” after ${maxPerHour} recoveries in an hour to protect your quota.`,
        { sessionId: current.id },
        'warn'
      );
      return;
    }

    // 3) Network readiness check
    if (!probeState.online) {
      if (current.status !== 'waiting_network') {
        const updated = { ...current, status: 'waiting_network', updatedAt: now };
        this.store.upsertSession(updated);
        this.store.state.stats.totalNetworkOutages = (this.store.state.stats.totalNetworkOutages || 0) + 1;
        this.emit(
          'network',
          'network_down',
          `Network/gateway offline (${probeState.lastError || 'probe failed'}). Holding recovery for “${current.title}” until connectivity returns.`,
          { sessionId: current.id },
          'warn'
        );
      }
      return;
    }

    // If previously waiting_network and now online -> mark ready and proceed
    if (current.status === 'waiting_network' && probeState.online) {
      current = { ...current, status: 'watching' };
      this.store.upsertSession(current);
      this.emit(
        'network',
        'network_restored',
        `Connectivity restored. Resuming recovery pipeline for “${current.title}”.`,
        { sessionId: current.id },
        'success'
      );
    }

    // 4) Launch recovery in background
    const runPromise = this.executeRecovery(current, signal, { isNetworkIssue, isRateLimitIssue }).finally(() => {
      this.inFlight.delete(current.id);
    });
    this.inFlight.set(current.id, runPromise);
  }

  async waitForIdle(timeoutMs = 5000) {
    const start = Date.now();
    while (this.inFlight.size > 0 && Date.now() - start < timeoutMs) {
      await Promise.allSettled(Array.from(this.inFlight.values()));
    }
  }

  async executeRecovery(session, signal, { isNetworkIssue, isRateLimitIssue }) {
    const startTs = Date.now();
    const skipModels = new Set();
    let working = { ...session, status: 'recovering', updatedAt: startTs };
    this.store.upsertSession(working);

    this.emit(
      'recovery',
      'recovery_started',
      `Starting automatic recovery for “${working.title}” (trigger: ${signal?.cause || 'interruption'}).`,
      { sessionId: working.id, conversationId: working.conversationId, trigger: signal?.cause || 'interruption' },
      'info'
    );

    const prompt = working.continuationPrompt || this.config.recovery?.defaultContinuationPrompt || DEFAULT_CONTINUATION_PROMPT;
    const renderedPrompt = prompt
      .replace('{cause}', signal?.cause || working.lastErrorCategory || 'transient outage')
      .replace('{model}', working.activeModel || working.primaryModel || 'model');

    let lastErr = null;
    let attempts = 0;
    const maxModelAttempts = Math.max(1, this.getModelOrder(working).length + 3);

    while (attempts < maxModelAttempts && !this.stopping) {
      attempts += 1;
      // Re-check connectivity right before trying
      if (this.config.probe?.enabled) {
        const p = await this.prober.probeOnce().catch(() => this.prober.get());
        if (!p.online) {
          const backoffMs = this.computeBackoff(working.consecutiveFailures + 1);
          const updated = {
            ...working,
            status: 'waiting_network',
            consecutiveFailures: (working.consecutiveFailures || 0) + 1,
            failureCount: (working.failureCount || 0) + 1,
            backoffUntil: Date.now() + backoffMs,
            updatedAt: Date.now(),
          };
          this.store.upsertSession(updated);
          this.emit('network', 'network_down_during_recovery', `Connectivity dropped again during recovery. Backoff ${Math.round(backoffMs / 1000)}s.`, { sessionId: working.id }, 'warn');
          return;
        }
      }

      const picked = await this.pickNextModel(working, { skipModels, allowPrimary: true });
      if (!picked) break;
      const targetModel = picked.model;
      const isSwitching = working.primaryModel && targetModel !== working.primaryModel;

      if (isSwitching) {
        this.emit(
          'model',
          'failover',
          `Primary model unavailable for “${working.title}”. Failing over to ${targetModel}.`,
          { sessionId: working.id, from: working.primaryModel, to: targetModel },
          'warn'
        );
      }

      const res = await this.runResumeTurn(working, renderedPrompt, targetModel);

      if (res.ok) {
        const now = Date.now();
        const recoveries = [
          ...(working.recentRecoveries || []).slice(-30),
          {
            ts: now,
            model: targetModel,
            isFallback: Boolean(isSwitching),
            durationMs: now - startTs,
            trigger: signal?.cause || 'interruption',
          },
        ];
        const updated = {
          ...working,
          activeModel: targetModel,
          isOnFallback: Boolean(isSwitching),
          status: 'watching',
          lastResumeAt: now,
          lastResumeModel: targetModel,
          lastResumeCompletedAt: now,
          lastResumeSummary: (res.response || '').slice(0, 200),
          lastHealthyAt: now,
          lastError: null,
          lastErrorCategory: null,
          consecutiveFailures: 0,
          failureCount: 0,
          backoffUntil: null,
          recoveriesCount: (working.recoveriesCount || 0) + 1,
          failoverCount: (working.failoverCount || 0) + (isSwitching ? 1 : 0),
          recentRecoveries: recoveries,
          updatedAt: now,
        };
        this.store.clearCooldown(targetModel);
        this.store.upsertSession(updated);
        this.pendingSignals.delete(working.id);
        this.store.state.stats.totalRecoveries = (this.store.state.stats.totalRecoveries || 0) + 1;
        if (isSwitching) {
          this.store.state.stats.totalFailovers = (this.store.state.stats.totalFailovers || 0) + 1;
        }
        this.emit(
          'recovery',
          'recovery_succeeded',
          `Recovered “${updated.title}” using ${targetModel}.`,
          { sessionId: updated.id, model: targetModel, isFallback: Boolean(isSwitching), durationMs: now - startTs },
          'success'
        );
        return;
      }

      // Failure handling
      lastErr = res.error || 'Unknown error';
      const classified = classifyRecoveryError(lastErr);
      this.emit(
        'recovery',
        'recovery_attempt_failed',
        `Recovery attempt on ${targetModel} failed (${classified.category}): ${lastErr.slice(0, 160)}`,
        { sessionId: working.id, model: targetModel, category: classified.category },
        'warn'
      );

      if (res.timedOut) {
        // The turn was still running when print-timeout hit -> treat cautiously, not as hard failure
        const updated = {
          ...working,
          activeModel: targetModel,
          isOnFallback: Boolean(isSwitching),
          status: 'watching',
          lastResumeAt: Date.now(),
          lastResumeModel: targetModel,
          lastError: null,
          consecutiveFailures: 0,
          updatedAt: Date.now(),
        };
        this.store.upsertSession(updated);
        this.pendingSignals.delete(working.id);
        this.emit('recovery', 'recovery_partial_timeout', `Recovery turn on “${working.title}” is still in progress after print timeout; monitoring.`, { sessionId: working.id, model: targetModel }, 'info');
        return;
      }

      if (classified.category === 'network') {
        const backoffMs = this.computeBackoff((working.consecutiveFailures || 0) + 1);
        const updated = {
          ...working,
          activeModel: targetModel,
          isOnFallback: Boolean(isSwitching),
          status: 'waiting_network',
          lastError: lastErr,
          lastErrorCategory: 'network',
          consecutiveFailures: (working.consecutiveFailures || 0) + 1,
          failureCount: (working.failureCount || 0) + 1,
          backoffUntil: Date.now() + backoffMs,
          updatedAt: Date.now(),
        };
        this.store.upsertSession(updated);
        return;
      }

      // Rate-limit / model unavailable -> set cooldown for this model and try next
      const cooldownMs = Math.max(
        this.config.engine?.modelCooldownMs || 45000,
        classified.resetMs ? Math.min(classified.resetMs + 2000, 600000) : 0
      );
      this.store.setCooldown(targetModel, Date.now() + cooldownMs, lastErr, classified.resetMs ? `${Math.round(classified.resetMs / 1000)}s` : '');
      skipModels.add(targetModel);

      // If this was the primary model, record failover intent
      working = {
        ...working,
        activeModel: targetModel,
        isOnFallback: Boolean(isSwitching),
        lastError: lastErr,
        lastErrorCategory: classified.category,
        updatedAt: Date.now(),
      };
      this.store.upsertSession(working);

      if (classified.category === 'model_unavailable' && lastErr.toLowerCase().includes('permission_denied')) {
        break; // No point trying more models if auth itself failed
      }
    }

    // All candidates failed or exhausted
    const backoffMs = this.computeBackoff((working.consecutiveFailures || 0) + 1);
    const updated = {
      ...working,
      status: 'waiting_primary',
      lastError: lastErr || 'No available fallback model found',
      lastErrorCategory: lastErr ? classifyRecoveryError(lastErr).category : 'no_models',
      consecutiveFailures: (working.consecutiveFailures || 0) + 1,
      failureCount: (working.failureCount || 0) + 1,
      backoffUntil: Date.now() + backoffMs,
      updatedAt: Date.now(),
    };
    this.store.upsertSession(updated);
    this.emit(
      'model',
      'all_models_cooling',
      `All models exhausted for “${working.title}”. Retrying primary/fallbacks in ${Math.round(backoffMs / 1000)}s.`,
      { sessionId: working.id, lastError: lastErr || '' },
      'error'
    );
  }

  runResumeTurn(session, prompt, model) {
    if (this.customCliRunner) {
      return this.customCliRunner(session, this.config, { prompt, model });
    }
    return new Promise((resolve) => {
      let childPid = null;
      const timeoutSec = Math.min(this.config.engine?.turnTimeoutSec || 900, 1800);
      const p = runAgyTurn(session, this.config, {
        prompt,
        model,
        timeoutSec,
        onSpawn: ({ pid }) => {
          childPid = pid;
          this.activeRuns.add(pid);
        },
      }).then((res) => {
        if (childPid) this.activeRuns.delete(childPid);
        return res;
      });
      resolve(p);
    });
  }

  computeBackoff(attempt) {
    const base = this.config.engine?.baseBackoffMs || 5000;
    const max = this.config.engine?.maxBackoffMs || 120000;
    const jitter = this.config.engine?.jitterRatio ?? 0.2;
    const raw = Math.min(max, base * Math.pow(2, Math.max(0, attempt - 1)));
    const factor = 1 + (Math.random() * 2 - 1) * jitter;
    return Math.max(1000, Math.round(raw * factor));
  }
}
