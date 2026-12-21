const state = {
  view: 'overview',
  appTab: 'antigravity',
  status: null,
  conversations: [],
  events: [],
  activityLevel: '',
  convFilter: '',
  sseConnected: false,
};

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function relTime(isoOrMs) {
  if (!isoOrMs) return '—';
  const ms = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs);
  if (!Number.isFinite(ms)) return '—';
  const diff = Math.round((Date.now() - ms) / 1000);
  if (diff < 5) return 'just now';
  if (diff < 60) return `${diff}s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}

function clockTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function toast(msg, type = 'info') {
  const stack = $('#toastStack');
  const el = document.createElement('div');
  el.className = `toast toast--${type}`;
  el.textContent = msg;
  stack.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transform = 'translateY(6px)';
    el.style.transition = 'all .2s';
    setTimeout(() => el.remove(), 220);
  }, 3200);
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

// ---------------------------------------------------------------- Status rendering

function statusBadgeClass(status) {
  switch (status) {
    case 'watching': return 'badge--success';
    case 'recovering': return 'badge--violet';
    case 'waiting_network': return 'badge--warn';
    case 'waiting_primary': return 'badge--warn';
    case 'attention': return 'badge--danger';
    case 'completed': return 'badge--info';
    case 'paused': return '';
    default: return '';
  }
}

function statusLabel(status) {
  return String(status || 'unknown').replace(/_/g, ' ');
}

function renderStatus() {
  const st = state.status;
  if (!st) return;

  $('#versionPill').textContent = `v${st.version || '1.0.0'}`;
  const sessions = st.sessions || [];
  const activeCount = sessions.filter((s) => s.enabled && !['paused', 'completed'].includes(s.status)).length;
  $('#sessionCountBadge').textContent = String(sessions.length);

  // Sidebar network card
  const probe = st.probe || {};
  const netDot = $('#netDot');
  netDot.className = `pulse-dot ${probe.online ? 'is-online' : 'is-offline'}`;
  $('#netLabel').textContent = probe.online ? 'Network Ready' : 'Network / Gateway Offline';
  $('#netMeta').textContent = probe.lastError || `Checked ${relTime(probe.lastCheckAt)}`;
  $('#netGwLatency').textContent = probe.gatewayLatencyMs != null ? `GW ${probe.gatewayLatencyMs}ms` : 'GW —';
  $('#netInetLatency').textContent = probe.internetLatencyMs != null ? `NET ${probe.internetLatencyMs}ms` : 'NET —';

  // KPIs
  const stats = st.stats || {};
  $('#kpiActive').textContent = String(activeCount);
  $('#kpiActiveSub').textContent = `${sessions.length} total tracked session${sessions.length === 1 ? '' : 's'}`;
  $('#kpiRecoveries').textContent = String(stats.totalRecoveries || 0);
  $('#kpiRecoveriesSub').textContent = `${stats.totalNetworkOutages || 0} network outage${stats.totalNetworkOutages === 1 ? '' : 's'} handled`;
  $('#kpiFailovers').textContent = String(stats.totalFailovers || 0);
  $('#kpiFailoversSub').textContent = `${stats.totalPrimaryRestorations || 0} primary restorations`;
  $('#kpiNet').textContent = probe.online ? 'Online' : 'Offline';
  $('#kpiNetSub').textContent = probe.online
    ? `Gateway healthy · checked ${relTime(probe.lastCheckAt)}`
    : (probe.lastError || 'Waiting for connectivity');

  // Overview sessions list
  const ovSessions = $('#overviewSessions');
  if (sessions.length === 0) {
    ovSessions.innerHTML = `
      <div class="empty-state">
        <strong>No sessions are being babysat yet</strong>
        Pick any active conversation and attach Babysit so outages and model rate-limits recover automatically.
      </div>`;
  } else {
    ovSessions.innerHTML = sessions.slice(0, 5).map((s) => renderSessionCard(s)).join('');
    bindSessionCardActions(ovSessions);
  }

  // Full active queue in Sessions tab
  const managed = $('#managedSessions');
  if (sessions.length === 0) {
    managed.innerHTML = `<div class="empty-state"><strong>Queue is empty</strong>Select a conversation above or create one to start babysitting.</div>`;
  } else {
    managed.innerHTML = sessions.map((s) => renderSessionCard(s)).join('');
    bindSessionCardActions(managed);
  }

  // Overview activity
  renderActivityInto($('#overviewActivity'), (st.events || []).slice(0, 12));

  // Model datalist + models view
  const modelList = st.models || [];
  $('#modelSuggestions').innerHTML = modelList
    .map((m) => `<option value="${esc(m.modelId)}"></option>`)
    .join('');
  renderModelsView(modelList, st.cooldowns || {});
  fillSettingsForm(st.config);
}

function renderSessionCard(s) {
  const statusCls = statusBadgeClass(s.status);
  const primaryPill = s.activeModel && s.isOnFallback
    ? `<span class="model-pill model-pill--fallback" title="Active fallback model">Active: ${esc(s.activeModel)}</span>
       <span class="model-pill" title="Original primary model (highest priority)">Primary: ${esc(s.primaryModel || 'auto')}</span>`
    : `<span class="model-pill" title="Primary model">${esc(s.activeModel || s.primaryModel || 'Auto')}</span>`;

  const count = [s.primaryModel, ...(s.fallbackModels || [])].filter(Boolean).length;
  return `
    <div class="session-card" data-session-id="${esc(s.id)}">
      <div class="session-card__top">
        <div style="min-width:0">
          <div class="session-card__title">${esc(s.title)}</div>
          <div class="session-card__id">${esc(s.conversationId)} · ${esc(s.appDataDir || 'antigravity')}</div>
        </div>
        <span class="badge ${statusCls}">${esc(statusLabel(s.status))}</span>
      </div>
      <div class="session-card__models">
        ${primaryPill}
        ${count > 1 ? `<span class="model-pill">+${count - 1} fallback</span>` : ''}
        ${s.primaryCoolingDown ? `<span class="model-pill model-pill--fallback">Primary cooldown</span>` : ''}
      </div>
      <div class="session-card__meta">
        <span>Recoveries: <strong>${s.recoveriesCount || 0}</strong></span>
        <span>Failovers: <strong>${s.failoverCount || 0}</strong></span>
        <span>Last resume: <strong>${relTime(s.lastResumeAt)}</strong></span>
        <span>Steps: <strong>${s.lastKnownStepCount || 0}</strong></span>
      </div>
      ${s.lastError ? `<div class="session-card__meta" style="color:#fda4af">Last error: ${esc(s.lastError.slice(0, 140))}</div>` : ''}
      <div class="session-card__actions">
        <button class="btn btn--secondary btn--sm" data-action="recover">Force Recover</button>
        ${s.isOnFallback ? '<button class="btn btn--secondary btn--sm" data-action="restore-primary">Restore Primary</button>' : ''}
        ${s.enabled ? '<button class="btn btn--ghost btn--sm" data-action="pause">Pause</button>' : '<button class="btn btn--secondary btn--sm" data-action="resume">Resume</button>'}
        <button class="btn btn--ghost btn--sm" data-action="edit">Configure</button>
        <button class="btn btn--danger btn--sm" data-action="remove">Remove</button>
      </div>
    </div>`;
}

function bindSessionCardActions(root) {
  $$('[data-action]', root).forEach((btn) => {
    btn.addEventListener('click', async () => {
      const card = btn.closest('[data-session-id]');
      if (!card) return;
      const id = card.dataset.sessionId;
      const action = btn.dataset.action;
      const session = (state.status?.sessions || []).find((s) => s.id === id);
      try {
        if (action === 'remove') {
          await api(`/api/sessions/${id}`, { method: 'DELETE' });
          toast('Babysit removed from session.', 'info');
        } else if (action === 'pause') {
          await api(`/api/sessions/${id}/pause`, { method: 'POST' });
          toast('Session paused.', 'info');
        } else if (action === 'resume') {
          await api(`/api/sessions/${id}/resume`, { method: 'POST' });
          toast('Session resumed.', 'success');
        } else if (action === 'recover') {
          await api(`/api/sessions/${id}/recover`, { method: 'POST', body: JSON.stringify({ cause: 'manual' }) });
          toast('Recovery triggered.', 'success');
        } else if (action === 'restore-primary') {
          await api(`/api/sessions/${id}/restore-primary`, { method: 'POST' });
          toast('Switched back to primary model.', 'success');
        } else if (action === 'edit' && session) {
          openSessionModal(session);
          return;
        }
        await refreshStatus();
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  });
}

function renderActivityInto(container, events) {
  if (!events || events.length === 0) {
    container.innerHTML = `<div class="empty-state"><strong>No events yet</strong>Watchdog events will appear here in real time.</div>`;
    return;
  }
  container.innerHTML = events
    .map((e) => {
      const lvl = e.level || 'info';
      return `
        <div class="activity-item activity-item--${esc(lvl)}">
          <span class="activity-item__dot"></span>
          <div>
            <div class="activity-item__msg">${esc(e.message)}</div>
            <div class="activity-item__sub">${esc(e.type || 'event')}${e.data?.sessionId ? ` · ${esc(String(e.data.sessionId).slice(0, 8))}` : ''}</div>
          </div>
          <span class="activity-item__time">${clockTime(e.ts)}</span>
        </div>`;
    })
    .join('');
}

function renderModelsView(models, cooldowns) {
  const grid = $('#modelGrid');
  if (!models || models.length === 0) {
    grid.innerHTML = `<div class="empty-state"><strong>No gateway models discovered</strong>Start 9Router or configure gateway settings in Settings.</div>`;
    return;
  }
  const now = Date.now();
  grid.innerHTML = models
    .map((m) => {
      const cd = cooldowns[m.modelId];
      const cooling = cd && cd.until > now;
      return `
        <div class="model-card">
          <div class="model-card__id">${esc(m.modelId)}</div>
          <div class="model-card__meta">
            ${m.contextWindow ? `ctx ${Number(m.contextWindow).toLocaleString()}` : 'context —'}
            ${m.maxOutputTokens ? ` · out ${Number(m.maxOutputTokens).toLocaleString()}` : ''}
          </div>
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:4px">
            ${cooling ? `<span class="badge badge--warn">Cooldown ${Math.ceil((cd.until - now) / 1000)}s</span>` : `<span class="badge badge--success">Ready</span>`}
            <button class="btn btn--secondary btn--sm" data-probe-model="${esc(m.modelId)}">Probe</button>
          </div>
        </div>`;
    })
    .join('');

  $$('[data-probe-model]', grid).forEach((btn) => {
    btn.addEventListener('click', async () => {
      const modelId = btn.dataset.probeModel;
      btn.disabled = true;
      btn.textContent = 'Probing…';
      try {
        const { result } = await api('/api/models/probe', {
          method: 'POST',
          body: JSON.stringify({ modelId }),
        });
        toast(result.ok ? `Model ready (${result.latencyMs}ms): ${modelId}` : `Model failed: ${result.error || 'error'}`, result.ok ? 'success' : 'error');
        await refreshStatus();
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        btn.disabled = false;
        btn.textContent = 'Probe';
      }
    });
  });
}

// ---------------------------------------------------------------- Conversations discovery

async function loadConversations() {
  const body = $('#conversationsBody');
  body.innerHTML = `<tr><td colspan="6" class="muted" style="padding:20px">Loading conversations…</td></tr>`;
  try {
    const data = await api(`/api/conversations?app=${encodeURIComponent(state.appTab)}&live=1`);
    state.conversations = data.conversations || [];
    renderConversationsTable();
  } catch (err) {
    body.innerHTML = `<tr><td colspan="6" class="muted" style="padding:20px">Failed: ${esc(err.message)}</td></tr>`;
  }
}

function renderConversationsTable() {
  const q = state.convFilter.trim().toLowerCase();
  const list = state.conversations.filter((c) => {
    if (!q) return true;
    return (c.title || '').toLowerCase().includes(q) || (c.id || '').toLowerCase().includes(q);
  });
  $('#discoveredCount').textContent = `${list.length} found`;
  const body = $('#conversationsBody');
  if (list.length === 0) {
    body.innerHTML = `<tr><td colspan="6" class="muted" style="padding:20px">No conversations found for this target.</td></tr>`;
    return;
  }
  body.innerHTML = list
    .map((c) => {
      const runCls = c.runState === 'running' ? 'badge--violet' : 'badge--success';
      const isBabysat = Boolean(c.session && c.session.enabled && c.session.status !== 'paused');
      const isPaused = Boolean(c.session && (!c.session.enabled || c.session.status === 'paused'));
      return `
        <tr data-conv-id="${esc(c.id)}">
          <td>
            <div class="conv-title" title="${esc(c.title || c.id)}">${esc(c.title || '(untitled)')}</div>
            <div class="conv-id">${esc(c.id)}</div>
          </td>
          <td><span class="badge ${runCls}">${esc(c.runState || 'idle')}</span></td>
          <td style="font-family:var(--font-mono)">${c.stepCount || 0}</td>
          <td class="muted">${relTime(c.lastModified)}</td>
          <td>
            ${isBabysat ? `<span class="badge badge--violet">Babysat</span>` : isPaused ? `<span class="badge badge--warn">Paused</span>` : `<span class="muted">No</span>`}
          </td>
          <td style="text-align:right;white-space:nowrap">
            ${
              isBabysat
                ? `<button class="btn btn--secondary btn--sm" data-toggle-babysit="${esc(c.id)}" data-enable="false" data-sid="${esc(c.session.id)}">Pause</button>
                   <button class="btn btn--ghost btn--sm" data-edit-session="${esc(c.session.id)}">Edit</button>`
                : `<button class="btn btn--primary btn--sm" data-toggle-babysit="${esc(c.id)}" data-enable="true" data-title="${esc(c.title || '')}" data-sid="${c.session ? esc(c.session.id) : ''}">${isPaused ? 'Resume' : '⚡ Babysit'}</button>
                   ${c.session ? `<button class="btn btn--ghost btn--sm" data-edit-session="${esc(c.session.id)}">Edit</button>` : ''}`
            }
          </td>
        </tr>`;
    })
    .join('');

  $$('[data-toggle-babysit]', body).forEach((btn) => {
    btn.addEventListener('click', async () => {
      const convId = btn.dataset.toggleBabysit;
      const enable = btn.dataset.enable === 'true';
      const sid = btn.dataset.sid;
      const title = btn.dataset.title || `Session ${convId.slice(0, 8)}`;
      btn.disabled = true;
      try {
        if (enable) {
          if (sid) {
            // Check if it's paused session -> resume, else create
            const existing = (state.status?.sessions || []).find((s) => s.id === sid);
            if (existing) {
              await api(`/api/sessions/${sid}/resume`, { method: 'POST' });
            } else {
              await api('/api/sessions', {
                method: 'POST',
                body: JSON.stringify({
                  conversationId: convId,
                  title,
                  appDataDir: state.appTab,
                  primaryModel: state.status?.config?.gateway?.defaultModelId || '',
                  fallbackModels: [],
                }),
              });
            }
          } else {
            await api('/api/sessions', {
              method: 'POST',
              body: JSON.stringify({
                conversationId: convId,
                title,
                appDataDir: state.appTab,
                primaryModel: state.status?.config?.gateway?.defaultModelId || '',
                fallbackModels: [],
              }),
            });
          }
          toast('Babysit enabled with one click.', 'success');
        } else if (sid) {
          await api(`/api/sessions/${sid}/pause`, { method: 'POST' });
          toast('Babysit paused.', 'info');
        }
        await refreshStatus();
        await loadConversations();
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        btn.disabled = false;
      }
    });
  });

  $$('[data-edit-session]', body).forEach((btn) => {
    btn.addEventListener('click', () => {
      const sid = btn.dataset.editSession;
      const session = (state.status?.sessions || []).find((s) => s.id === sid);
      const conv = state.conversations.find((x) => x.session && x.session.id === sid);
      if (session) openSessionModal(session);
      else if (conv?.session) openSessionModal(conv.session);
    });
  });
}

// ---------------------------------------------------------------- Settings

let settingsTouched = false;

function fillSettingsForm(cfg) {
  if (!cfg || settingsTouched) return;
  const form = $('#settingsForm');
  const setVal = (name, val) => {
    const el = form.elements[name];
    if (!el) return;
    if (el.type === 'checkbox') el.checked = Boolean(val);
    else el.value = val ?? '';
  };
  setVal('engine.checkIntervalMs', cfg.engine?.checkIntervalMs);
  setVal('probe.intervalMs', cfg.probe?.intervalMs);
  setVal('engine.baseBackoffMs', cfg.engine?.baseBackoffMs);
  setVal('engine.maxBackoffMs', cfg.engine?.maxBackoffMs);
  setVal('engine.maxConcurrency', cfg.engine?.maxConcurrency);
  setVal('engine.primaryReprobeMs', cfg.engine?.primaryReprobeMs);
  setVal('engine.modelCooldownMs', cfg.engine?.modelCooldownMs);
  setVal('engine.turnTimeoutSec', cfg.engine?.turnTimeoutSec);
  setVal('recovery.primaryFirst', cfg.recovery?.primaryFirst !== false);
  setVal('recovery.autoRestorePrimary', cfg.recovery?.autoRestorePrimary !== false);
  setVal('engine.monitorConversations', cfg.engine?.monitorConversations !== false);
  setVal('probe.requireInternet', Boolean(cfg.probe?.requireInternet));
  setVal('probe.gatewayUrl', cfg.probe?.gatewayUrl || '');
  setVal('probe.proxyUrl', cfg.probe?.proxyUrl || '');
  setVal('fallbacksText', (cfg.recovery?.defaultFallbacks || []).join(', '));
  setVal('recovery.defaultContinuationPrompt', cfg.recovery?.defaultContinuationPrompt || '');
  setVal('recovery.preferSkipPermissions', Boolean(cfg.recovery?.preferSkipPermissions));
}

async function handleSettingsSubmit(e) {
  e.preventDefault();
  const form = e.target;
  const num = (n) => Number(form.elements[n].value);
  const payload = {
    engine: {
      checkIntervalMs: num('engine.checkIntervalMs'),
      baseBackoffMs: num('engine.baseBackoffMs'),
      maxBackoffMs: num('engine.maxBackoffMs'),
      maxConcurrency: num('engine.maxConcurrency'),
      primaryReprobeMs: num('engine.primaryReprobeMs'),
      modelCooldownMs: num('engine.modelCooldownMs'),
      turnTimeoutSec: num('engine.turnTimeoutSec'),
      monitorConversations: form.elements['engine.monitorConversations'].checked,
    },
    probe: {
      intervalMs: num('probe.intervalMs'),
      gatewayUrl: form.elements['probe.gatewayUrl'].value.trim(),
      proxyUrl: form.elements['probe.proxyUrl'].value.trim(),
      requireInternet: form.elements['probe.requireInternet'].checked,
    },
    recovery: {
      primaryFirst: form.elements['recovery.primaryFirst'].checked,
      autoRestorePrimary: form.elements['recovery.autoRestorePrimary'].checked,
      preferSkipPermissions: form.elements['recovery.preferSkipPermissions'].checked,
      defaultContinuationPrompt: form.elements['recovery.defaultContinuationPrompt'].value,
      defaultFallbacks: form.elements['fallbacksText'].value
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    },
  };
  try {
    await api('/api/config', { method: 'PUT', body: JSON.stringify(payload) });
    settingsTouched = false;
    toast('Configuration saved.', 'success');
    await refreshStatus();
  } catch (err) {
    toast(err.message, 'error');
  }
}

// ---------------------------------------------------------------- Session modal

function openSessionModal(session) {
  const modal = $('#sessionModal');
  const form = $('#sessionForm');
  form.reset();
  form.elements.id.value = session.id || '';
  form.elements.conversationId.value = session.conversationId || '';
  form.elements.conversationIdDisplay.value = session.conversationId || '';
  form.elements.title.value = session.title || '';
  form.elements.appDataDir.value = session.appDataDir || 'antigravity';
  form.elements.primaryModel.value = session.primaryModel || '';
  form.elements.fallbackModelsText.value = (session.fallbackModels || []).join(', ');
  form.elements.workspacePath.value = session.workspacePath || '';
  form.elements.continuationPrompt.value = session.continuationPrompt || '';
  form.elements.maxRecoveriesPerHour.value = session.maxRecoveriesPerHour || 20;
  form.elements.effort.value = session.effort || '';
  form.elements.skipPermissions.checked = Boolean(session.skipPermissions);
  $('#modalTitle').textContent = session.id ? 'Edit Babysit Session' : 'Enable Babysit for Session';
  modal.hidden = false;
}

function closeSessionModal() {
  $('#sessionModal').hidden = true;
}

async function handleSessionFormSubmit(e) {
  e.preventDefault();
  const form = e.target;
  const id = form.elements.id.value.trim();
  const payload = {
    conversationId: form.elements.conversationId.value.trim(),
    title: form.elements.title.value.trim(),
    appDataDir: form.elements.appDataDir.value,
    primaryModel: form.elements.primaryModel.value.trim(),
    fallbackModels: form.elements.fallbackModelsText.value
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    workspacePath: form.elements.workspacePath.value.trim(),
    continuationPrompt: form.elements.continuationPrompt.value.trim(),
    maxRecoveriesPerHour: Number(form.elements.maxRecoveriesPerHour.value) || 20,
    effort: form.elements.effort.value,
    skipPermissions: form.elements.skipPermissions.checked,
  };
  try {
    if (id) {
      await api(`/api/sessions/${id}`, { method: 'PATCH', body: JSON.stringify(payload) });
      toast('Session updated.', 'success');
    } else {
      await api('/api/sessions', { method: 'POST', body: JSON.stringify(payload) });
      toast('Babysit enabled for session.', 'success');
    }
    closeSessionModal();
    await refreshStatus();
    if (state.view === 'sessions') await loadConversations();
  } catch (err) {
    toast(err.message, 'error');
  }
}

// ---------------------------------------------------------------- Navigation & refresh

function setView(view) {
  state.view = view;
  $$('.nav__item').forEach((b) => b.classList.toggle('is-active', b.dataset.view === view));
  $$('.view').forEach((v) => v.classList.toggle('is-active', v.id === `view-${view}`));
  const titles = {
    overview: 'Overview',
    sessions: 'Babysat Sessions',
    models: 'Model Failover',
    activity: 'Live Activity',
    settings: 'Settings',
  };
  $('#pageTitle').textContent = titles[view] || 'Overview';
  if (window.location.hash !== `#${view}`) {
    history.replaceState(null, '', view === 'overview' ? window.location.pathname : `#${view}`);
  }
  if (view === 'sessions') loadConversations();
  if (view === 'activity') renderFullActivity();
}

async function refreshStatus() {
  try {
    state.status = await api('/api/status');
    renderStatus();
    if (state.view === 'activity') renderFullActivity();
  } catch (err) {
    const badge = $('#daemonBadge');
    badge.innerHTML = '<span class="dot is-offline"></span> Daemon Unreachable';
  }
}

function renderFullActivity() {
  let events = state.events.length ? state.events : state.status?.events || [];
  if (state.activityLevel) {
    events = events.filter((e) => (e.level || 'info') === state.activityLevel);
  }
  renderActivityInto($('#fullActivity'), events);
}

function connectSse() {
  const es = new EventSource('/events');
  const pill = $('#sseStatus');
  es.addEventListener('hello', () => {
    state.sseConnected = true;
    pill.className = 'conn-pill is-connected';
    pill.innerHTML = '<span class="dot"></span> Live stream';
  });
  es.addEventListener('activity', (evt) => {
    try {
      const event = JSON.parse(evt.data);
      state.events = [event, ...state.events.filter((e) => e.id !== event.id)].slice(0, 300);
      if (!state.status) {
        refreshStatus();
      } else {
        state.status.events = state.events.slice(0, 120);
        renderStatus();
        if (state.view === 'activity') renderFullActivity();
      }
    } catch {
      // ignore malformed frame
    }
  });
  es.onerror = () => {
    state.sseConnected = false;
    pill.className = 'conn-pill is-disconnected';
    pill.innerHTML = '<span class="dot"></span> Reconnecting…';
  };
}

function bindEvents() {
  $$('.nav__item').forEach((btn) => {
    btn.addEventListener('click', () => setView(btn.dataset.view));
  });
  $$('[data-goto]').forEach((btn) => {
    btn.addEventListener('click', () => setView(btn.dataset.goto));
  });
  $('#addSessionBtn').addEventListener('click', () => {
    openSessionModal({
      conversationId: '',
      title: '',
      appDataDir: state.appTab,
      primaryModel: state.status?.config?.gateway?.defaultModelId || '',
      fallbackModels: [],
    });
  });
  $('#closeModalBtn').addEventListener('click', closeSessionModal);
  $('#cancelModalBtn').addEventListener('click', closeSessionModal);
  $('#sessionModal').addEventListener('click', (e) => {
    if (e.target.id === 'sessionModal') closeSessionModal();
  });
  $('#sessionForm').addEventListener('submit', handleSessionFormSubmit);

  $('#retryProbeBtn').addEventListener('click', async () => {
    try {
      await api('/api/probe/run', { method: 'POST' });
      toast('Health probe completed.', 'info');
      await refreshStatus();
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  $$('#appTabs .tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      $$('#appTabs .tab').forEach((t) => t.classList.toggle('is-active', t === tab));
      state.appTab = tab.dataset.app;
      loadConversations();
    });
  });

  $('#convSearch').addEventListener('input', (e) => {
    state.convFilter = e.target.value;
    renderConversationsTable();
  });
  $('#refreshConvsBtn').addEventListener('click', loadConversations);

  $('#refreshModelsBtn').addEventListener('click', async () => {
    try {
      await api('/api/models?refresh=1');
      toast('Model catalog refreshed.', 'success');
      await refreshStatus();
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  $('#settingsForm').addEventListener('input', () => {
    settingsTouched = true;
  });
  $('#settingsForm').addEventListener('submit', handleSettingsSubmit);
  $('#exportConfigBtn').addEventListener('click', async () => {
    try {
      const data = await api('/api/export');
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'agy-babysit-export.json';
      a.click();
      URL.revokeObjectURL(a.href);
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  $$('#activityFilters .chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      $$('#activityFilters .chip').forEach((c) => c.classList.toggle('is-active', c === chip));
      state.activityLevel = chip.dataset.level;
      renderFullActivity();
    });
  });
}

// Init
bindEvents();
const initialHash = (window.location.hash || '').replace(/^#/, '');
if (['overview', 'sessions', 'models', 'activity', 'settings'].includes(initialHash)) {
  setView(initialHash);
}
refreshStatus();
connectSse();
setInterval(() => {
  if (!document.hidden) refreshStatus();
}, 6000);
