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
