#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { createServer } from '../src/server.mjs';
import { loadConfig, getConfigPath, getStatePath, VERSION } from '../src/config.mjs';

const args = process.argv.slice(2);
const cmd = args[0] || 'help';

function flag(name, fallback = null) {
  const i = args.indexOf(name);
  if (i === -1) return fallback;
  if (i + 1 < args.length && !args[i + 1].startsWith('-')) return args[i + 1];
  return true;
}

function flagAll(name) {
  const out = [];
  for (let i = 1; i < args.length; i++) {
    if (args[i] === name && i + 1 < args.length && !args[i + 1].startsWith('-')) {
      out.push(args[i + 1]);
    }
  }
  return out;
}

function parseDurationSec(raw) {
  const s = String(raw || '').trim();
  if (/^\d+(\.\d+)?$/.test(s)) return Number(s);
  const m = s.match(/^\+?(\d+(?:\.\d+)?)\s*(s|sec|secs|seconds?|m|min|mins|minutes?|h|hr|hrs|hours?|d|days?)$/i);
  if (!m) return 0;
  const n = Number(m[1]);
  const u = m[2].toLowerCase();
  if (u.startsWith('m')) return n * 60;
  if (u.startsWith('h')) return n * 3600;
  if (u.startsWith('d')) return n * 86400;
  return n;
}

function openBrowser(url) {
  try {
    const p = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
    p.unref();
  } catch {
    // ignore
  }
}

async function waitForDaemon(config, timeoutMs = 4000) {
  const host = config.server?.host || '127.0.0.1';
  const port = config.server?.port || 4789;
  const base = `http://${host}:${port}`;
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok) return base;
    } catch {
      // keep trying
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  return null;
}

async function cliRequest(path, options = {}) {
  const config = loadConfig();
  const host = config.server?.host || '127.0.0.1';
  const port = config.server?.port || 4789;
  const res = await fetch(`http://${host}:${port}${path}`, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function printHelp() {
  console.log(`
Antigravity Babysit v${VERSION} — Autonomous session watchdog

Usage:
  agy-babysit daemon [--port 4789] [--host 127.0.0.1]
      Start the background watchdog + web dashboard server

  agy-babysit dashboard [--port 4789]
      Open the live web dashboard (starting the daemon if not running)

  agy-babysit status
      Show daemon connectivity, network health, and babysat sessions

  agy-babysit add <conversationId> [options]
      Babysit a session
      --title <title>
      --primary <model-id>
      --fallbacks <m1,m2,...>
      --app <antigravity|antigravity-cli|antigravity-ide>
      --workspace <path>
      --prompt <continuation prompt>
      --skip-permissions

  agy-babysit list
      List all babysat sessions

  agy-babysit pause <sessionId>
      Pause babysitting for a session

  agy-babysit resume <sessionId>
      Resume babysitting for a session

  agy-babysit recover <sessionId> [--cause manual]
      Immediately trigger a recovery turn

  agy-babysit remove <sessionId|conversationId>
      Remove a session from babysitting

  agy-babysit conversations [--app antigravity] [--live]
      List discovered Antigravity conversations

  agy-babysit models [--refresh]
      List discovered gateway models and cooldowns

  agy-babysit probe
      Run an immediate network/gateway probe

  agy-babysit install-service [--yes]
      Install and enable the systemd user service (auto-start on boot)

  agy-babysit install-plugin
      Install the Antigravity Babysit plugin hooks into ~/.gemini/config/plugins/antigravity-babysit

  agy-babysit signal <conversationId> --cause <reason> [--error <msg>]
      Send an interruption signal to the daemon (used by hooks/scripts)

Queue commands:
  agy-babysit queue list
      List all scheduled queue items

  agy-babysit queue add --title "..." --action send_message|create_session|babysit_session|recover_session
      [--target <conversationId>] [--message "..." | repeatable --message]
      [--after <convId>[,<convId>...]] [--after-mode all|any]
      [--after-item <queueItemId>[,<queueItemId>...]]
      [--delay 30s] [--at "2026-12-23 09:00"] [--model <modelId>] [--project <projectId>]
      [--max-attempts 3] [--priority 0] [--babysit]
      Create a queue item (waits for sessions/items to finish, then sends message/creates session)

  agy-babysit queue cancel <id | --all>
      Cancel one or all active queue items

  agy-babysit queue run <id>
      Force-run a queue item immediately

  agy-babysit queue remove <id>
      Remove a queue item from state
`);
}

async function main() {
  if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    printHelp();
    return;
  }

  if (cmd === 'daemon') {
    const portOverride = flag('--port') ? Number(flag('--port')) : null;
    const hostOverride = flag('--host') || null;
    const srv = await createServer({ portOverride, hostOverride });
    const addr = await srv.listen();
    console.log(`[agy-babysit] v${VERSION} daemon listening on http://${addr.host}:${addr.port}`);
    console.log(`[agy-babysit] config: ${getConfigPath()}`);
    console.log(`[agy-babysit] state:  ${getStatePath()}`);
    const shutdown = async () => {
      console.log('\n[agy-babysit] shutting down cleanly…');
      await srv.close();
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    return;
  }

  if (cmd === 'dashboard') {
    const config = loadConfig();
    let base = await waitForDaemon(config, 500);
    if (!base) {
      console.log('[agy-babysit] starting daemon in background…');
      const child = spawn(process.execPath, [process.argv[1], 'daemon'], {
        detached: true,
        stdio: 'ignore',
        env: process.env,
      });
      child.unref();
      base = await waitForDaemon(config, 5000);
    }
    if (!base) {
      console.error('Failed to start daemon.');
      process.exit(1);
    }
    console.log(`Dashboard ready at ${base}`);
    if (!flag('--no-open')) openBrowser(base);
    return;
  }

  if (cmd === 'status') {
    const config = loadConfig();
    try {
      const data = await cliRequest('/api/status');
      console.log(`Daemon:   ONLINE (pid ${data.daemon.pid}, v${data.version})`);
      console.log(`Network:  ${data.probe.online ? 'ONLINE' : 'OFFLINE'} ${data.probe.lastError ? `(${data.probe.lastError})` : ''}`);
      console.log(`Sessions: ${data.sessions.length}`);
      for (const s of data.sessions) {
        const fb = s.isOnFallback ? ` [FALLBACK -> ${s.activeModel}]` : '';
        console.log(`  - ${s.id.slice(0, 8)}  [${s.status}]  ${s.title}  (primary: ${s.primaryModel || 'auto'}${fb})`);
      }
      console.log(`Dashboard: http://${config.server?.host || '127.0.0.1'}:${config.server?.port || 4789}`);
    } catch {
      console.log('Daemon:   OFFLINE (start with: agy-babysit daemon)');
      process.exit(1);
    }
    return;
  }

  if (cmd === 'add') {
    const conversationId = args[1];
    if (!conversationId || conversationId.startsWith('-')) {
      console.error('Usage: agy-babysit add <conversationId> --primary <model> ...');
      process.exit(1);
    }
    const fallbacksRaw = flag('--fallbacks', '') || '';
    const payload = {
      conversationId,
      title: flag('--title', `Session ${conversationId.slice(0, 8)}`),
      primaryModel: flag('--primary', '') || '',
      fallbackModels: String(fallbacksRaw).split(',').map((s) => s.trim()).filter(Boolean),
      appDataDir: flag('--app', 'antigravity'),
      workspacePath: flag('--workspace', '') || '',
      continuationPrompt: flag('--prompt', '') || '',
      skipPermissions: Boolean(flag('--skip-permissions', false)),
    };
    const res = await cliRequest('/api/sessions', { method: 'POST', body: JSON.stringify(payload) });
    console.log(`Babysit enabled: ${res.session.id} (${res.session.title})`);
    return;
  }

  if (cmd === 'list') {
    const data = await cliRequest('/api/sessions');
    if (data.sessions.length === 0) {
      console.log('No babysat sessions.');
      return;
    }
    for (const s of data.sessions) {
      console.log(`${s.id}  [${s.status}]  ${s.title}  primary=${s.primaryModel || 'auto'} active=${s.activeModel || 'auto'}`);
    }
    return;
  }

  if (cmd === 'pause' || cmd === 'resume') {
    const id = args[1];
    if (!id) { console.error(`Usage: agy-babysit ${cmd} <sessionId>`); process.exit(1); }
    const res = await cliRequest(`/api/sessions/${id}/${cmd}`, { method: 'POST' });
    console.log(`Session ${id}: ${res.session.status}`);
    return;
  }

  if (cmd === 'recover') {
    const id = args[1];
    if (!id) { console.error('Usage: agy-babysit recover <sessionId> [--cause manual]'); process.exit(1); }
    const cause = flag('--cause', 'manual');
    const res = await cliRequest(`/api/sessions/${id}/recover`, {
      method: 'POST',
      body: JSON.stringify({ cause }),
    });
    console.log(`Recovery queued for ${id} (cause: ${cause})`);
    return;
  }

  if (cmd === 'remove') {
    const id = args[1];
    if (!id) { console.error('Usage: agy-babysit remove <sessionId>'); process.exit(1); }
    await cliRequest(`/api/sessions/${id}`, { method: 'DELETE' });
    console.log(`Removed ${id}`);
    return;
  }

  if (cmd === 'conversations') {
    const app = flag('--app', 'antigravity');
    const live = flag('--live', false) ? '1' : '0';
    const data = await cliRequest(`/api/conversations?app=${encodeURIComponent(app)}&live=${live}`);
    for (const c of data.conversations.slice(0, 40)) {
      console.log(`${c.id}  [${c.runState}]  ${c.isBabysat ? '[BABYSAT]' : '         '} ${c.title || '(untitled)'}`);
    }
    console.log(`Total: ${data.conversations.length}`);
    return;
  }

  if (cmd === 'models') {
    const refresh = flag('--refresh', false) ? '?refresh=1' : '';
    const data = await cliRequest(`/api/models${refresh}`);
    for (const m of data.models) {
      const cd = data.cooldowns[m.modelId];
      const status = cd ? `COOLDOWN ${Math.max(0, Math.round((cd.until - Date.now()) / 1000))}s` : 'READY';
      console.log(`${status.padEnd(14)} ${m.modelId}`);
    }
    return;
  }

  if (cmd === 'probe') {
    const data = await cliRequest('/api/probe/run', { method: 'POST' });
    console.log(JSON.stringify(data.probe, null, 2));
    return;
  }

  if (cmd === 'signal') {
    const conversationId = args[1];
    if (!conversationId) { console.error('Usage: agy-babysit signal <conversationId> --cause <reason>'); process.exit(1); }
    const res = await cliRequest('/api/signal', {
      method: 'POST',
      body: JSON.stringify({
        conversationId,
        cause: flag('--cause', 'interrupted'),
        error: flag('--error', ''),
        source: 'cli',
      }),
    });
    console.log(JSON.stringify(res));
    return;
  }

  if (cmd === 'queue') {
    const sub = args[1] || 'list';
    if (sub === 'list') {
      const data = await cliRequest('/api/queue');
      if (!data.items || data.items.length === 0) {
        console.log('Queue is empty.');
        return;
      }
      for (const item of data.items) {
        const target = item.action?.conversationId || item.actionState?.createdConversationId ? ` target=${(item.action?.conversationId || item.actionState?.createdConversationId).slice(0, 8)}` : '';
        console.log(`${item.id}  [${item.status}]  ${item.title}${target}`);
        console.log(`    trigger: ${item.triggerHuman || item.trigger?.type}  |  action: ${item.actionHuman || item.action?.type}  |  attempts: ${item.attempts || 0}/${item.maxAttempts || 3}`);
        if (item.lastError) console.log(`    last error: ${String(item.lastError).slice(0, 140)}`);
      }
      return;
    }
    if (sub === 'add') {
      const messages = flagAll('--message');
      const singleMsg = flag('--message', null);
      if (messages.length === 0 && singleMsg && typeof singleMsg === 'string') messages.push(singleMsg);
      const afterRaw = flag('--after', '') || '';
      const afterIds = String(afterRaw).split(',').map((s) => s.trim()).filter(Boolean);
      const fromItemRaw = flag('--after-item', '') || '';
      const fromItemIds = String(fromItemRaw).split(',').map((s) => s.trim()).filter(Boolean);
      const target = flag('--target', '') || '';
      const actionType = flag('--action', '') || (target ? 'send_message' : 'create_session');
      const delay = flag('--delay', '') || '';
      const at = flag('--at', '') || '';
      let triggerType = 'manual';
      if (afterIds.length > 0) triggerType = afterIds.length > 1 || flag('--after-mode', 'all') === 'any' ? 'after_sessions' : 'after_session';
      else if (fromItemIds.length > 0) triggerType = 'after_queue_item';
      else if (at) triggerType = 'at_time';
      else if (delay) triggerType = 'after_delay';

      const payload = {
        title: flag('--title', '') || (messages[0] ? `Message: ${String(messages[0]).slice(0, 42)}` : 'Queued task'),
        description: flag('--description', '') || '',
        priority: Number(flag('--priority', 0)) || 0,
        maxAttempts: Number(flag('--max-attempts', 3)) || 3,
        trigger: {
          type: triggerType,
          conversationIds: afterIds,
          mode: flag('--after-mode', 'all') === 'any' ? 'any' : 'all',
          fromItemIds,
          delaySec: delay ? parseDurationSec(delay) : 0,
          at,
        },
        action: {
          type: actionType,
          conversationId: target,
          title: flag('--session-title', '') || flag('--title', '') || '',
          projectId: flag('--project', '') || '',
          model: flag('--model', '') || '',
          messages,
          stepDelaySec: Number(flag('--step-delay', 3)) || 0,
          skipPermissions: Boolean(flag('--skip-permissions', false)),
          babysit: Boolean(flag('--babysit', false)),
          allowWhileRunning: Boolean(flag('--allow-while-running', false)),
        },
      };
      const res = await cliRequest('/api/queue', { method: 'POST', body: JSON.stringify(payload) });
      console.log(`Queued: ${res.item.id} (${res.item.title}) [${res.item.status}]`);
      return;
    }
    if (sub === 'cancel') {
      const id = args[2];
      if (!id || id === '--all') {
        const data = await cliRequest('/api/queue');
        let c = 0;
        for (const item of data.items || []) {
          if (!['done', 'failed', 'cancelled'].includes(item.status)) {
            await cliRequest(`/api/queue/${item.id}/cancel`, { method: 'POST' });
            c++;
          }
        }
        console.log(`Cancelled ${c} queue item(s).`);
        return;
      }
      const res = await cliRequest(`/api/queue/${id}/cancel`, { method: 'POST' });
      console.log(`Cancelled: ${res.item.id} (${res.item.title})`);
      return;
    }
    if (sub === 'run' || sub === 'retry') {
      const id = args[2];
      if (!id) { console.error(`Usage: agy-babysit queue ${sub} <queueItemId>`); process.exit(1); }
      const res = await cliRequest(`/api/queue/${id}/run`, { method: 'POST' });
      console.log(`Queued for immediate run: ${res.item.id} (${res.item.title})`);
      return;
    }
    if (sub === 'remove') {
      const id = args[2];
      if (!id) { console.error('Usage: agy-babysit queue remove <queueItemId>'); process.exit(1); }
      await cliRequest(`/api/queue/${id}`, { method: 'DELETE' });
      console.log(`Removed ${id}`);
      return;
    }
    console.error(`Unknown queue subcommand: ${sub}`);
    process.exit(1);
  }

  if (cmd === 'install-plugin') {
    const { installPlugin } = await import('../src/install.mjs');
    const res = installPlugin();
    console.log(`Installed plugin to: ${res.target}`);
    return;
  }

  if (cmd === 'install-service') {
    const { installSystemdService } = await import('../src/install.mjs');
    const res = installSystemdService({ yes: Boolean(flag('--yes', false)) });
    console.log(res.message);
    return;
  }

  console.error(`Unknown command: ${cmd}`);
  printHelp();
  process.exit(1);
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});
