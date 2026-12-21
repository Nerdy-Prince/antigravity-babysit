import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

export const APP_NAME = 'antigravity-babysit';
export const VERSION = '1.1.0';

export function getHomeDir() {
  return process.env.HOME || os.homedir();
}

export function getConfigDir(overrideDir = process.env.AGY_BABYSIT_HOME) {
  if (overrideDir) return path.resolve(overrideDir);
  const xdg = process.env.XDG_CONFIG_HOME;
  const base = xdg ? path.resolve(xdg) : path.join(getHomeDir(), '.config');
  return path.join(base, 'agy-babysit');
}

export function getStateDir(overrideDir = process.env.AGY_BABYSIT_HOME) {
  if (overrideDir) return path.resolve(overrideDir);
  const xdg = process.env.XDG_STATE_HOME;
  const base = xdg ? path.resolve(xdg) : path.join(getHomeDir(), '.local', 'state');
  return path.join(base, 'agy-babysit');
}

export function getGeminiRoot() {
  return process.env.AGY_GEMINI_ROOT
    ? path.resolve(process.env.AGY_GEMINI_ROOT)
    : path.join(getHomeDir(), '.gemini');
}

export function getConfigPath() {
  return path.join(getConfigDir(), 'config.json');
}

export function getStatePath() {
  return path.join(getStateDir(), 'state.json');
}

export function getSpoolDir() {
  return path.join(getStateDir(), 'spool');
}

export const DEFAULT_CONTINUATION_PROMPT =
  '[Babysit Auto-Recovery] Your previous turn was interrupted by a transient outage ({cause}). ' +
  'Connectivity and model availability have been restored automatically. ' +
  'Continue seamlessly from the exact point where you stopped to complete the user\'s original task. ' +
  'First check the current workspace/state if needed to avoid duplicating completed actions, then proceed. ' +
  'When the task is genuinely finished, provide a concise final summary.';

export const DEFAULT_CONFIG = {
  version: 1,
  server: {
    host: '127.0.0.1',
    port: 4789,
  },
  probe: {
    enabled: true,
    intervalMs: 5000,
    timeoutMs: 4000,
    internetUrls: [
      'https://www.google.com/generate_204',
      'https://cp.cloudflare.com/generate_204',
    ],
    requireInternet: false,
    gatewayUrl: 'http://127.0.0.1:20128',
    gatewayHealthPath: '/api/health',
    proxyUrl: '',
  },
  engine: {
    enabled: true,
    checkIntervalMs: 3000,
    maxConcurrency: 2,
    baseBackoffMs: 5000,
    maxBackoffMs: 120000,
    jitterRatio: 0.2,
    primaryReprobeMs: 60000,
    modelCooldownMs: 45000,
    staleRunMs: 420000,
    turnTimeoutSec: 900,
    discoveryCacheMs: 15000,
    modelProbeTimeoutMs: 12000,
    monitorConversations: true,
  },
  recovery: {
    primaryFirst: true,
    autoRestorePrimary: true,
    defaultContinuationPrompt: DEFAULT_CONTINUATION_PROMPT,
    preferSkipPermissions: false,
    defaultFallbacks: [],
    defaultAppDataDir: 'auto',
  },
  gateway: {
    settingsPaths: [
      '/etc/antigravity/admin_settings.json',
      '~/.config/antigravity-9router/admin_settings.json',
      '~/.gemini/antigravity/custom_models.json',
    ],
  },
  queue: {
    enabled: true,
    maxConcurrency: 2,
    settleMs: 2000,
    defaultStepDelaySec: 3,
    defaultMaxAttempts: 3,
    defaultRetryBackoffMs: 15000,
    hubTimeoutMs: 8000,
    sessionCacheMs: 1500,
    pollMs: 3000,
  },
};

function isObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

export function deepMerge(base, override) {
  if (!isObject(base) || !isObject(override)) return override === undefined ? base : override;
  const out = { ...base };
  for (const [k, v] of Object.entries(override)) {
    if (isObject(v) && isObject(base[k])) {
      out[k] = deepMerge(base[k], v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

export function atomicWriteJson(filePath, data) {
  ensureDir(path.dirname(filePath));
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const payload = JSON.stringify(data, null, 2) + '\n';
  fs.writeFileSync(tmp, payload, { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

export function readJsonSafe(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    // Try backup if main file is corrupt
    try {
      const bak = `${filePath}.bak`;
      if (fs.existsSync(bak)) {
        return JSON.parse(fs.readFileSync(bak, 'utf8'));
      }
    } catch {
      // ignore
    }
    return fallback;
  }
}

export function loadConfig(overrideHome) {
  const dir = getConfigDir(overrideHome);
  const file = path.join(dir, 'config.json');
  const saved = readJsonSafe(file, {});
  const merged = deepMerge(DEFAULT_CONFIG, saved || {});
  return merged;
}

export function saveConfig(config, overrideHome) {
  const dir = getConfigDir(overrideHome);
  ensureDir(dir);
  const file = path.join(dir, 'config.json');
  if (fs.existsSync(file)) {
    try {
      fs.copyFileSync(file, `${file}.bak`);
    } catch {
      // ignore backup failure
    }
  }
  atomicWriteJson(file, config);
  return file;
}

export function expandHome(p) {
  if (!p) return p;
  if (p === '~') return getHomeDir();
  if (p.startsWith('~/')) return path.join(getHomeDir(), p.slice(2));
  return p;
}
