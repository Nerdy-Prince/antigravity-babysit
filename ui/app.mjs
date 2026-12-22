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

  // Queue badges + view
  const queues = st.queues || [];
  const activeQueues = queues.filter((q) => !['done', 'failed', 'cancelled'].includes(q.status));
  const qBadge = $('#queueCountBadge');
  if (qBadge) qBadge.textContent = String(activeQueues.length);
  renderQueueView(queues, st.queueRuns || []);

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

// ---------------------------------------------------------------- Queue view

function queueStatusClass(status) {
  switch (status) {
    case 'done': return 'badge--success';
    case 'running': return 'badge--info';
    case 'failed': return 'badge--danger';
    case 'cancelled': return 'badge--warn';
    case 'waiting_sessions':
    case 'waiting_schedule':
    case 'waiting_deps':
    case 'waiting_network':
    case 'pending':
    default:
      return 'badge--violet';
  }
}

function queueStatusLabel(status) {
  return String(status || 'pending').replace(/_/g, ' ');
}

function fmtDateTime(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function renderQueueView(items = [], runs = []) {
  const search = ($('#queueSearch')?.value || '').trim().toLowerCase();
  const filtered = items.filter((i) => {
    if (!search) return true;
    return (
      (i.title || '').toLowerCase().includes(search) ||
      (i.id || '').toLowerCase().includes(search) ||
      (i.id || '').toLowerCase().startsWith(search) ||
      (i.triggerHuman || '').toLowerCase().includes(search) ||
      (i.actionHuman || '').toLowerCase().includes(search)
    );
  });

  const waiting = items.filter((i) => ['waiting_sessions', 'waiting_deps', 'waiting_network'].includes(i.status)).length;
  const pending = items.filter((i) => ['pending', 'waiting_schedule'].includes(i.status)).length;
  const done = items.filter((i) => i.status === 'done').length;
  const failed = items.filter((i) => i.status === 'failed').length;
  const running = items.filter((i) => i.status === 'running' || i.isRunningNow).length;

  if ($('#qKpiWaiting')) $('#qKpiWaiting').textContent = String(waiting);
  if ($('#qKpiPending')) $('#qKpiPending').textContent = String(pending);
  if ($('#qKpiDone')) $('#qKpiDone').textContent = String(done);
  if ($('#qKpiDoneSub')) $('#qKpiDoneSub').textContent = `${failed} failed`;
  if ($('#qKpiRunning')) $('#qKpiRunning').textContent = String(running);

  // Conversation suggestions datalist
  const convList = state.conversations?.length ? state.conversations : (state.status?.conversations || []);
  const convDatalist = $('#conversationSuggestions');
  if (convDatalist && convList.length) {
    convDatalist.innerHTML = convList
      .slice(0, 60)
      .map((c) => `<option value="${esc(c.id)}">${esc(c.title || c.id.slice(0, 12))}</option>`)
      .join('');
  }

  const container = $('#queueList');
  if (!container) return;
  if (items.length === 0) {
    container.innerHTML = `<div class="queue-empty"><strong>No queue items yet</strong><span>Click “New Queue Item” or ask your agent to call <code>queue_add</code> to schedule a message after a session finishes.</span></div>`;
  } else if (filtered.length === 0) {
    container.innerHTML = `<div class="queue-empty"><strong>No matching queue items</strong><span>Try a different search term.</span></div>`;
  } else {
    container.innerHTML = filtered
      .slice()
      .sort((a, b) => {
        const rank = (s) => (s === 'running' ? 0 : ['waiting_sessions', 'waiting_deps', 'waiting_network', 'pending', 'waiting_schedule'].includes(s) ? 1 : s === 'done' ? 2 : 3);
        const r = rank(a.status) - rank(b.status);
        if (r !== 0) return r;
        return (b.createdAt || 0) - (a.createdAt || 0);
      })
      .map((i) => renderQueueCard(i))
      .join('');
    bindQueueCardActions(container);
  }

  renderQueueRuns(runs);
}

function renderQueueCard(i) {
  const cls = `queue-card queue-card--${['running', 'done', 'failed', 'cancelled'].includes(i.status) ? i.status : 'waiting'}`;
  const action = i.action || {};
  const msgs = Array.isArray(action.messages) ? action.messages : [];
  const target = action.conversationId || i.actionState?.createdConversationId || '';
  const watched = i.trigger?.conversationIds || [];
  const waitInfo = i.lastWaitInfo;

  let waitHtml = '';
  if (['waiting_sessions', 'waiting_deps', 'waiting_schedule', 'waiting_network'].includes(i.status)) {
    const parts = [`Status: ${queueStatusLabel(i.status)}`];
    if (watched.length) {
      if (waitInfo?.watched?.length) {
        const st = waitInfo.watched
          .map((w) => `${w.conversationId.slice(0, 8)}:${w.isIdle ? 'idle' : (w.runState || 'running')}`)
          .join(', ');
        parts.push(`Watching ${watched.length} session(s) — ${st}`);
      } else {
        parts.push(`Waiting for ${watched.map((w) => w.slice(0, 8)).join(', ')}`);
      }
    }
    if (i.status === 'waiting_schedule' && i.nextEligibleAt) {
      parts.push(`Runs at ${fmtDateTime(i.nextEligibleAt)}`);
    }
    if (i.status === 'waiting_deps' && (i.dependsOn || []).length) {
      parts.push(`Waiting for item(s) ${i.dependsOn.map((d) => d.slice(0, 8)).join(', ')}`);
    }
    if (waitInfo?.targetRunning && target) {
      parts.push(`Target ${target.slice(0, 8)} is still running`);
    }
    waitHtml = `<div class="queue-card__wait">⏳ ${esc(parts.join(' · '))}</div>`;
  }

  const isTerminal = ['done', 'failed', 'cancelled'].includes(i.status);
  const errHtml = i.lastError ? `<div class="queue-card__error">${esc(i.lastError.slice(0, 320))}</div>` : '';

  return `
    <div class="${cls}" data-queue-id="${esc(i.id)}">
      <div class="queue-card__top">
        <div style="min-width:0;flex:1">
          <div class="queue-card__title">${esc(i.title || 'Untitled queue item')}</div>
          <div class="queue-card__id">${esc(i.id)}${i.createdByConversationId ? ` · created by ${esc(String(i.createdByConversationId).slice(0, 8))}` : ''}${i.source ? ` · ${esc(i.source)}` : ''}</div>
        </div>
        <span class="badge ${queueStatusClass(i.status)}">${esc(queueStatusLabel(i.status))}${i.isRunningNow ? ' • live' : ''}</span>
      </div>

      <div class="queue-card__flow">
        <span class="queue-pill queue-pill--trigger">Trigger: ${esc(i.triggerHuman || i.trigger?.type || 'manual')}</span>
        <span class="queue-card__arrow">→</span>
        <span class="queue-pill queue-pill--action">${esc(i.actionHuman || action.type || 'none')}</span>
        ${target ? `<span class="queue-pill queue-pill--target">${esc(String(target).slice(0, 12))}</span>` : ''}
      </div>

      ${msgs.length ? `<div class="queue-card__messages">${esc(msgs.map((m, idx) => (msgs.length > 1 ? `[${idx + 1}] ` : '') + m).join('\n'))}</div>` : ''}
      ${waitHtml}
      ${errHtml}

      <div class="queue-card__meta">
        <span>Created: <strong>${relTime(i.createdAt)}</strong></span>
        <span>Attempts: <strong>${i.attempts || 0}/${i.maxAttempts || 3}</strong></span>
        ${i.priority ? `<span>Priority: <strong>${i.priority}</strong></span>` : ''}
        ${i.completedAt ? `<span>Completed: <strong>${fmtDateTime(i.completedAt)}</strong></span>` : ''}
        ${i.result?.summary ? `<span>Result: <strong>${esc(String(i.result.summary).slice(0, 80))}</strong></span>` : ''}
      </div>

      <div class="queue-card__actions">
        ${!isTerminal ? `<button class="btn btn--primary btn--sm" data-qaction="run">Run Now</button>` : ''}
        ${['failed', 'cancelled', 'done'].includes(i.status) ? `<button class="btn btn--secondary btn--sm" data-qaction="run">Run Again</button>` : ''}
        ${!isTerminal ? `<button class="btn btn--ghost btn--sm" data-qaction="cancel">Cancel</button>` : ''}
        <button class="btn btn--ghost btn--sm" data-qaction="edit">Edit</button>
        <button class="btn btn--danger btn--sm" data-qaction="remove">Remove</button>
      </div>
    </div>`;
}

function renderQueueRuns(runs = []) {
  const container = $('#queueRuns');
  if (!container) return;
  if (!runs || runs.length === 0) {
    container.innerHTML = `<div class="empty-state"><strong>No queue runs yet</strong>Completed or failed queue dispatches will appear here.</div>`;
    return;
  }
  container.innerHTML = runs
    .map((r) => {
      const lvl = r.ok ? 'success' : 'error';
      return `
        <div class="activity-item activity-item--${lvl}">
          <span class="activity-item__dot"></span>
          <div>
            <div class="activity-item__msg">${esc(r.title || r.queueId || 'Queue item')} — ${esc(r.ok ? (r.summary || 'Completed') : (r.error || 'Failed'))}</div>
            <div class="activity-item__sub">${esc(String(r.queueId || '').slice(0, 8))}${r.durationMs ? ` · ${Math.round(r.durationMs / 100) / 10}s` : ''}</div>
          </div>
          <span class="activity-item__time">${clockTime(new Date(r.ts).toISOString())}</span>
        </div>`;
    })
    .join('');
}

function bindQueueCardActions(root) {
  $$('[data-qaction]', root).forEach((btn) => {
    btn.addEventListener('click', async () => {
      const card = btn.closest('[data-queue-id]');
      if (!card) return;
      const id = card.dataset.queueId;
      const action = btn.dataset.qaction;
      try {
        if (action === 'run') {
          await api(`/api/queue/${id}/run`, { method: 'POST' });
          toast('Queue item queued for immediate run.', 'success');
        } else if (action === 'cancel') {
          await api(`/api/queue/${id}/cancel`, { method: 'POST' });
          toast('Queue item cancelled.', 'info');
        } else if (action === 'remove') {
          await api(`/api/queue/${id}`, { method: 'DELETE' });
          toast('Queue item removed.', 'info');
        } else if (action === 'edit') {
          const item = (state.status?.queues || []).find((q) => q.id === id);
          if (item) openQueueModal(item);
          return;
        }
        await refreshStatus();
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  });
}

function updateQueueFormVisibility() {
  const form = $('#queueForm');
  if (!form) return;
  const triggerType = form.elements.triggerType?.value || 'after_sessions';
  const actionType = form.elements.actionType?.value || 'send_message';
  const hidden = (el, h) => { if (el) el.style.display = h ? 'none' : ''; };
  hidden($('#qAfterSessionsWrap'), !['after_sessions', 'after_any_session', 'after_session'].includes(triggerType));
  hidden($('#qDelayWrap'), !['after_delay', 'after_sessions', 'after_any_session', 'after_queue_item'].includes(triggerType));
  hidden($('#qAtWrap'), triggerType !== 'at_time');
  hidden($('#qFromItemWrap'), triggerType !== 'after_queue_item');
  hidden($('#qTargetWrap'), !['send_message', 'babysit_session', 'recover_session'].includes(actionType));
  hidden($('#qNewTitleWrap'), actionType !== 'create_session');
}

function openQueueModal(item = null) {
  const modal = $('#queueModal');
  const form = $('#queueForm');
  if (!modal || !form) return;
  form.reset();
  const trigger = item?.trigger || {};
  const action = item?.action || {};
  form.elements.id.value = item?.id || '';
  form.elements.title.value = item?.title || '';
  form.elements.triggerType.value = trigger.type || 'after_sessions';
  form.elements.priority.value = item?.priority ?? 0;
  form.elements.afterSessions.value = (trigger.conversationIds || []).join(', ');
  form.elements.delaySec.value = trigger.delaySec ?? 0;
  form.elements.atTime.value = trigger.atMs ? new Date(trigger.atMs).toISOString().slice(0, 16).replace('T', ' ') : '';
  form.elements.fromItemIds.value = (trigger.fromItemIds || []).join(', ');
  form.elements.actionType.value = action.type || 'send_message';
  form.elements.targetConversationId.value = action.conversationId || '';
  form.elements.newSessionTitle.value = action.type === 'create_session' ? (action.title || '') : '';
  form.elements.model.value = action.model || '';
  form.elements.stepDelaySec.value = action.stepDelaySec ?? 3;
  form.elements.maxAttempts.value = item?.maxAttempts ?? 3;
  form.elements.messagesText.value = (action.messages || []).join('\n');
  form.elements.allowWhileRunning.checked = Boolean(action.allowWhileRunning);
  form.elements.babysit.checked = Boolean(action.babysit);
  form.elements.skipPermissions.checked = Boolean(action.skipPermissions);
  $('#queueModalTitle').textContent = item?.id ? 'Edit Queue Item' : 'New Queue Item';
  updateQueueFormVisibility();
  modal.hidden = false;
}

function closeQueueModal() {
  const modal = $('#queueModal');
  if (modal) modal.hidden = true;
}

async function handleQueueFormSubmit(e) {
  e.preventDefault();
  const form = e.target;
  const id = form.elements.id.value.trim();
  const splitCsv = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);
  const messages = String(form.elements.messagesText.value || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const triggerType = form.elements.triggerType.value;
  const actionType = form.elements.actionType.value;
  const payload = {
    title: form.elements.title.value.trim(),
    priority: Number(form.elements.priority.value) || 0,
    maxAttempts: Number(form.elements.maxAttempts.value) || 3,
    trigger: {
      type: triggerType,
      conversationIds: splitCsv(form.elements.afterSessions.value),
      mode: triggerType === 'after_any_session' ? 'any' : 'all',
      delaySec: Number(form.elements.delaySec.value) || 0,
      at: form.elements.atTime.value.trim(),
      fromItemIds: splitCsv(form.elements.fromItemIds.value),
    },
    action: {
      type: actionType,
      conversationId: form.elements.targetConversationId.value.trim(),
      title: form.elements.newSessionTitle.value.trim(),
      model: form.elements.model.value.trim(),
      messages,
      stepDelaySec: Number(form.elements.stepDelaySec.value) || 0,
      allowWhileRunning: form.elements.allowWhileRunning.checked,
      babysit: form.elements.babysit.checked,
      skipPermissions: form.elements.skipPermissions.checked,
    },
  };
  try {
    if (id) {
      await api(`/api/queue/${id}`, { method: 'PATCH', body: JSON.stringify(payload) });
      toast('Queue item updated.', 'success');
    } else {
      await api('/api/queue', { method: 'POST', body: JSON.stringify(payload) });
      toast('Queue item scheduled.', 'success');
    }
    closeQueueModal();
    await refreshStatus();
  } catch (err) {
    toast(err.message, 'error');
  }
}

// ---------------------------------------------------------------- Models view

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
    queue: 'Session Queue',
    models: 'Model Failover',
    activity: 'Live Activity',
    settings: 'Settings',
  };
  $('#pageTitle').textContent = titles[view] || 'Overview';
  if (window.location.hash !== `#${view}`) {
    history.replaceState(null, '', view === 'overview' ? window.location.pathname : `#${view}`);
  }
  if (view === 'sessions') loadConversations();
  if (view === 'queue') loadConversationsForQueue().catch(() => {});
  if (view === 'activity') renderFullActivity();
}

async function loadConversationsForQueue() {
  try {
    const data = await api(`/api/conversations?app=${encodeURIComponent(state.appTab)}&live=1`);
    state.conversations = data.conversations || [];
    if (state.status) renderQueueView(state.status.queues || [], state.status.queueRuns || []);
  } catch {
    // ignore
  }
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

  // Queue view bindings
  const addQueueBtn = $('#addQueueBtn');
  if (addQueueBtn) {
    addQueueBtn.addEventListener('click', () => {
      openQueueModal({
        title: '',
        trigger: { type: 'after_sessions', conversationIds: [], mode: 'all' },
        action: { type: 'send_message', messages: [], stepDelaySec: 3 },
        maxAttempts: 3,
        priority: 0,
      });
    });
  }
  const closeQ = $('#closeQueueModalBtn');
  if (closeQ) closeQ.addEventListener('click', closeQueueModal);
  const cancelQ = $('#cancelQueueModalBtn');
  if (cancelQ) cancelQ.addEventListener('click', closeQueueModal);
  const qModal = $('#queueModal');
  if (qModal) {
    qModal.addEventListener('click', (e) => {
      if (e.target.id === 'queueModal') closeQueueModal();
    });
  }
  const qForm = $('#queueForm');
  if (qForm) {
    qForm.addEventListener('submit', handleQueueFormSubmit);
    qForm.elements.triggerType?.addEventListener('change', updateQueueFormVisibility);
    qForm.elements.actionType?.addEventListener('change', updateQueueFormVisibility);
  }
  const qSearch = $('#queueSearch');
  if (qSearch) {
    qSearch.addEventListener('input', () => {
      if (state.status) renderQueueView(state.status.queues || [], state.status.queueRuns || []);
    });
  }
  const refreshQ = $('#refreshQueueBtn');
  if (refreshQ) {
    refreshQ.addEventListener('click', async () => {
      await refreshStatus();
      await loadConversationsForQueue().catch(() => {});
      toast('Queue refreshed.', 'info');
    });
  }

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
if (['overview', 'sessions', 'queue', 'models', 'activity', 'settings'].includes(initialHash)) {
  setView(initialHash);
}
refreshStatus();
connectSse();
setInterval(() => {
  if (!document.hidden) refreshStatus();
}, 6000);
