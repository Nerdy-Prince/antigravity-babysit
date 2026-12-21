import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { getHomeDir, getSpoolDir, ensureDir, getGeminiRoot } from './config.mjs';
import { resolveAppDataDir } from './agy.mjs';

export function classifyRecoveryError(message = '') {
  const m = String(message).toLowerCase();
  if (!m) return { category: 'unknown', retryable: true, resetMs: 0 };

  // Rate limit / quota
  if (
    m.includes('429') ||
    m.includes('free_tier_limit_reached') ||
    m.includes('quota') ||
    m.includes('rate limit') ||
    m.includes('rate_limit') ||
    m.includes('too many requests') ||
    m.includes('free allowance')
  ) {
    const resetMatch = m.match(/reset after\s+(?:(\d+)m\s*)?(?:(\d+)s)?/i);
    let resetMs = 0;
    if (resetMatch) {
      const min = Number(resetMatch[1] || 0);
      const sec = Number(resetMatch[2] || 0);
      resetMs = (min * 60 + sec) * 1000;
    }
    return { category: 'rate_limit', retryable: true, resetMs };
  }

  // Network / DNS / timeout / offline
  if (
    m.includes('econnrefused') ||
    m.includes('etimedout') ||
    m.includes('enotfound') ||
    m.includes('eai_again') ||
    m.includes('econnreset') ||
    m.includes('epipe') ||
    m.includes('network') ||
    m.includes('fetch failed') ||
    m.includes('socket') ||
    m.includes('timeout') ||
    m.includes('deadline_exceeded') ||
    m.includes('progress deadline') ||
    m.includes('connection reset') ||
    m.includes('connection refused') ||
    m.includes('no route to host') ||
    m.includes('dns')
  ) {
    return { category: 'network', retryable: true, resetMs: 0 };
  }

  // Provider 5xx / upstream
  if (
    m.includes('503') ||
    m.includes('502') ||
    m.includes('504') ||
    m.includes('500') ||
    m.includes('service unavailable') ||
    m.includes('bad gateway') ||
    m.includes('overloaded') ||
    m.includes('upstream') ||
    m.includes('provider returned error') ||
    m.includes('chunk-parse') ||
    m.includes('stream error') ||
    m.includes('internal error')
  ) {
    return { category: 'provider', retryable: true, resetMs: 0 };
  }

  // Auth/payment/model unavailable
  if (
    m.includes('401') ||
    m.includes('402') ||
    m.includes('403') ||
    m.includes('permission_denied') ||
    m.includes('unauthorized') ||
    m.includes('authentication') ||
    m.includes('model_not_found') ||
    m.includes('model not found') ||
    m.includes('does not exist')
  ) {
    return { category: 'model_unavailable', retryable: true, resetMs: 0 };
  }

  return { category: 'unknown', retryable: true, resetMs: 0 };
}

export function extractErrorFromStreamLine(line) {
  if (!line) return null;
  const trimmed = line.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('AGY_ERROR:')) {
    try {
      const obj = JSON.parse(trimmed.slice('AGY_ERROR:'.length).trim());
      return {
        shortError: obj.short_error || obj.error || trimmed,
        retryable: obj.retryable !== false,
        status: obj.status || '',
        reason: obj.reason || '',
      };
    } catch {
      return { shortError: trimmed, retryable: true };
    }
  }
  try {
    const obj = JSON.parse(trimmed);
    if (obj.event === 'result' && obj.result) {
      const r = obj.result;
      if (r.status && r.status !== 'SUCCESS' && r.status !== 'OK') {
        return {
          shortError: r.error || r.finished_reason || r.status,
          retryable: true,
          finishedReason: r.finished_reason || '',
          durationSec: r.duration_seconds || 0,
          usage: r.usage || null,
          status: r.status,
        };
      }
      return {
        ok: true,
        response: r.response || '',
        finishedReason: r.finished_reason || 'completed',
        durationSec: r.duration_seconds || 0,
        usage: r.usage || null,
      };
    }
  } catch {
    // not json
  }
  if (/^error:/i.test(trimmed) && !trimmed.includes('print timeout')) {
    return { shortError: trimmed.slice(0, 500), retryable: true };
  }
  return null;
}

export function parseStreamOutput(stdout, stderr = '') {
  const lines = String(stdout || '').split(/\r?\n/);
  let result = null;
  let lastError = null;
  let conversationId = null;
  let modelUsed = null;
  const stepUpdates = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('{')) {
      try {
        const obj = JSON.parse(trimmed);
        if (obj.event === 'init') {
          conversationId = obj.conversation_id || conversationId;
          modelUsed = obj.init?.model || modelUsed;
        } else if (obj.event === 'step_update' && obj.step_update) {
          stepUpdates.push(obj.step_update);
        } else if (obj.event === 'result' && obj.result) {
          const r = obj.result;
          conversationId = r.conversation_id || conversationId;
          if (r.status === 'SUCCESS' || r.status === 'OK' || r.finished_reason === 'completed' || r.finished_reason === 'no_tool_call') {
            result = { ok: true, ...r };
          } else {
            result = { ok: false, error: r.error || r.finished_reason || r.status, ...r };
          }
        }
      } catch {
        // ignore non-json
      }
    } else if (trimmed.startsWith('AGY_ERROR:')) {
      lastError = trimmed.slice('AGY_ERROR:'.length).trim();
    } else if (/^error:/i.test(trimmed)) {
      lastError = trimmed;
    }
  }

  if (result && result.ok) {
    return { ok: true, conversationId, modelUsed, response: result.response || '', finishedReason: result.finished_reason || 'completed', durationSec: result.duration_seconds || 0, usage: result.usage || null, stepUpdates };
  }

  const errMsg = result?.error || lastError || (stderr ? stderr.slice(0, 600) : 'Unknown agy CLI failure');
  return {
    ok: false,
    conversationId,
    modelUsed,
    error: String(errMsg),
    finishedReason: result?.finished_reason || 'error',
    durationSec: result?.duration_seconds || 0,
    stepUpdates,
  };
}

export function buildAgyArgs(session, config, { prompt, model, extraFlags = [] }) {
  const geminiRoot = getGeminiRoot();
  const appDataDir = resolveAppDataDir(session, config);
  const agyBin = process.env.AGY_BIN || 'agy';
  const args = [];

  if (appDataDir) {
    args.push('--app_data_dir', appDataDir);
  }
  if (session.conversationId) {
    args.push('--conversation', session.conversationId);
  }
  if (model) {
    args.push('--model', model);
  }
  if (session.workspacePath && fs.existsSync(session.workspacePath)) {
    args.push('--add-dir', session.workspacePath);
  }

  const skipPerms =
    session.skipPermissions === true ||
    config.recovery?.preferSkipPermissions === true;
  if (skipPerms) {
    args.push('--dangerously-skip-permissions');
  }

  // Session-specific or config-driven effort / mode
  if (session.effort) args.push('--effort', session.effort);
  if (session.mode) args.push('--mode', session.mode);

  args.push(
    '-p', prompt,
    '--output-format', 'stream-json',
    '--disable-slash-commands',
    '--print-timeout', `${config.engine?.turnTimeoutSec || 900}s`,
    ...extraFlags
  );

  return { agyBin, args, appDataDir, geminiRoot };
}

export function runAgyTurn(session, config, { prompt, model, timeoutSec, onSpawn } = {}) {
  return new Promise((resolve) => {
    const { agyBin, args } = buildAgyArgs(session, config, { prompt, model });
    const env = { ...process.env };
    if (!env.AGY_BIN) env.PATH = env.PATH || `${getHomeDir()}/.local/bin:/usr/local/bin:/usr/bin:/bin`;
    const hardTimeMs = Math.max(15000, ((timeoutSec || config.engine?.turnTimeoutSec || 900) + 25) * 1000);

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let child;

    try {
      child = execFile(
        agyBin,
        args,
        {
          timeout: hardTimeMs,
          maxBuffer: 8 * 1024 * 1024,
          env,
          cwd: session.workspacePath && fs.existsSync(session.workspacePath) ? session.workspacePath : getHomeDir(),
        },
        (err, out, errOut) => {
          stdout = String(out || '');
          stderr = String(errOut || '');
          const parsed = parseStreamOutput(stdout, stderr);
          if (err?.killed || parsed.finishedReason === 'print_timeout') {
            timedOut = true;
          }
          if (timedOut) {
            resolve({
              ok: false,
              timedOut: true,
              finishedReason: 'print_timeout',
              error: `agy CLI timed out after ${Math.round(hardTimeMs / 1000)}s`,
              stdout,
              stderr,
            });
            return;
          }
          if (!parsed.ok && err && !parsed.error) {
            parsed.error = err.message || String(err);
          }
          resolve({ ...parsed, exitCode: err?.code ?? 0, stdout, stderr });
        }
      );
      if (onSpawn && child?.pid) onSpawn({ pid: child.pid, agyBin, args });
    } catch (err) {
      resolve({ ok: false, error: err?.message || String(err), stdout, stderr });
    }
  });
}

export function writeSpoolEntry(entry) {
  const dir = getSpoolDir();
  ensureDir(dir);
  const file = path.join(dir, `${Date.now()}-${entry.conversationId || 'unknown'}.json`);
  fs.writeFileSync(file, JSON.stringify(entry, null, 2) + '\n', { mode: 0o600 });
  return file;
}
