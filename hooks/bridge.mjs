#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const getHomeDir = () => process.env.HOME || os.homedir();

function getStateDir() {
  if (process.env.AGY_BABYSIT_HOME) return path.resolve(process.env.AGY_BABYSIT_HOME);
  const xdg = process.env.XDG_STATE_HOME;
  const base = xdg ? path.resolve(xdg) : path.join(getHomeDir(), '.local', 'state');
  return path.join(base, 'agy-babysit');
}

function getConfigDir() {
  if (process.env.AGY_BABYSIT_HOME) return path.resolve(process.env.AGY_BABYSIT_HOME);
  const xdg = process.env.XDG_CONFIG_HOME;
  const base = xdg ? path.resolve(xdg) : path.join(getHomeDir(), '.config');
  return path.join(base, 'agy-babysit');
}

function loadServerConfig() {
  try {
    const file = path.join(getConfigDir(), 'config.json');
    if (fs.existsSync(file)) {
      const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
      return {
        host: cfg?.server?.host || '127.0.0.1',
        port: Number(cfg?.server?.port) || 4789,
      };
    }
  } catch {
    // ignore
  }
  return { host: '127.0.0.1', port: 4789 };
}

function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    if (process.stdin.isTTY) return resolve('');
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { data += chunk; });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(data));
  });
}

function isConversationBabysat(conversationId) {
  try {
    const stateFile = path.join(getStateDir(), 'state.json');
    if (!fs.existsSync(stateFile)) return false;
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    const sessions = Object.values(state.sessions || {});
    return sessions.some(
      (s) =>
        s.enabled !== false &&
        s.status !== 'paused' &&
        s.status !== 'completed' &&
        (s.conversationId === conversationId || s.id === conversationId)
    );
  } catch {
    return false;
  }
}

async function main() {
  const mode = process.argv[2] || 'hook';
  const raw = await readStdin();
  let payload = {};
  try {
    payload = raw.trim() ? JSON.parse(raw) : {};
  } catch {
    payload = {};
  }

  const conversationId = payload.conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || '';
  if (!conversationId) {
    console.log('{}');
    return;
  }

  const eventName = payload.hookEventName || mode;
  const terminationReason = payload.terminationReason || '';
  const errorText = payload.error || '';

  const isAbnormal =
    mode === 'signal' ||
    (eventName === 'Stop' &&
      (Boolean(errorText) ||
        terminationReason === 'ERROR' ||
        terminationReason === 'USER_CANCELED' ||
        terminationReason === 'MAX_INVOCATIONS' ||
        terminationReason === 'TERMINAL_STEP_TYPE' ||
        /interrupt|abort|timeout|disconnect|offline|reset|429|503|quota|rate.?limit|stream/i.test(errorText)));

  if (isAbnormal && isConversationBabysat(conversationId)) {
    const { host, port } = loadServerConfig();
    let delivered = false;

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 1200);
      const res = await fetch(`http://${host}:${port}/api/signal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          conversationId,
          cause: terminationReason ? terminationReason.toLowerCase() : 'interrupted',
          error: errorText,
          source: `hook:${eventName}`,
        }),
        signal: controller.signal,
      });
      clearTimeout(timer);
      delivered = res.ok;
    } catch {
      delivered = false;
    }

    if (!delivered) {
      try {
        const dir = path.join(getStateDir(), 'spool');
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        const file = path.join(dir, `${Date.now()}-${conversationId}.json`);
        fs.writeFileSync(
          file,
          JSON.stringify(
            {
              conversationId,
              cause: terminationReason ? terminationReason.toLowerCase() : 'spooled_hook',
              error: errorText,
              source: `hook:${eventName}:spool`,
              ts: Date.now(),
            },
            null,
            2
          ) + '\n',
          { mode: 0o600 }
        );
      } catch {
        // ignore spool failure
      }
    }
  }

  console.log('{}');
}

main().catch(() => {
  console.log('{}');
});
