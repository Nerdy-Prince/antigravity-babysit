import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { expandHome, getHomeDir } from './config.mjs';

export class HealthProber {
  constructor(config, { fetchImpl = globalThis.fetch } = {}) {
    this.config = config;
    this.fetchImpl = fetchImpl;
    this.state = {
      lastCheckAt: null,
      internetOk: true,
      gatewayOk: true,
      gatewayLatencyMs: null,
      internetLatencyMs: null,
      proxyOk: null,
      proxyUrl: '',
      lastError: null,
      checks: [],
      checkedCount: 0,
      failureCount: 0,
      lastTransitionAt: null,
      status: 'unknown', // 'online' | 'degraded' | 'offline' | 'unknown'
    };
  }

  getConfig() {
    return this.config.probe || {};
  }

  async checkWithTimeout(url, timeoutMs) {
    const start = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await this.fetchImpl(url, {
        method: 'GET',
        cache: 'no-store',
        signal: controller.signal,
        headers: { 'User-Agent': 'agy-babysit/1.0' },
      });
      const latency = Date.now() - start;
      return { ok: res.status < 500, status: res.status, latency };
    } catch (err) {
      return { ok: false, status: 0, latency: Date.now() - start, error: err?.message || String(err) };
    } finally {
      clearTimeout(timer);
    }
  }

  async probeGateway(cfg) {
    const url = (cfg.gatewayUrl || 'http://127.0.0.1:20128') + (cfg.gatewayHealthPath || '/api/health');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), cfg.timeoutMs || 4000);
    const start = Date.now();
    try {
      const res = await this.fetchImpl(url, { method: 'GET', cache: 'no-store', signal: controller.signal });
      const latency = Date.now() - start;
      if (!res.ok) {
        return { ok: false, latency, status: res.status, error: `Gateway HTTP ${res.status}` };
      }
      let body = null;
      try { body = await res.json(); } catch { /* ignore */ }
      if (body && body.ok === false) {
        return { ok: false, latency, status: res.status, error: body.error || 'Gateway reported unhealthy' };
      }
      return { ok: true, latency, status: res.status, body };
    } catch (err) {
      return { ok: false, latency: Date.now() - start, status: 0, error: err?.message || String(err) };
    } finally {
      clearTimeout(timer);
    }
  }

  async probeInternet(cfg) {
    const urls = Array.isArray(cfg.internetUrls) && cfg.internetUrls.length > 0
      ? cfg.internetUrls
      : ['https://www.google.com/generate_204', 'https://cp.cloudflare.com/generate_204'];
    let lastErr = null;
    let bestLatency = null;
    for (const url of urls) {
      const res = await this.checkWithTimeout(url, cfg.timeoutMs || 4000);
      if (res.ok) {
        bestLatency = res.latency;
        return { ok: true, latency: res.latency, url, status: res.status };
      }
      lastErr = res.error || `HTTP ${res.status}`;
    }
    return { ok: false, latency: bestLatency, error: lastErr || 'All internet probes failed' };
  }

  async probeOnce() {
    const cfg = this.getConfig();
    if (!cfg.enabled) return this.get();
    const prevStatus = this.state.status;

    const [internet, gateway] = await Promise.all([
      this.probeInternet(cfg),
      cfg.gatewayUrl ? this.probeGateway(cfg) : Promise.resolve({ ok: true, latency: 0 }),
    ]);

    const now = new Date().toISOString();
    const requireInternet = Boolean(cfg.requireInternet);
    // In gateway mode (e.g. local 9Router), internet reachability directly matters if local gateway hangs on upstream.
    // If requireInternet is false (default), gateway health is the primary readiness check when gatewayUrl is configured,
    // but if internet is down and gateway is reachable locally, we still stay 'online' unless requireInternet=true.
    let status = 'online';
    let lastError = null;

    if (!gateway.ok) {
      status = 'offline';
      lastError = `gateway: ${gateway.error || 'unreachable'}`;
    } else if (requireInternet && !internet.ok) {
      status = 'offline';
      lastError = `internet: ${internet.error || 'unreachable'}`;
    } else if (!internet.ok && !cfg.gatewayUrl) {
      status = 'offline';
      lastError = `internet: ${internet.error || 'unreachable'}`;
    }

    this.state.lastCheckAt = now;
    this.state.checkedCount += 1;
    this.state.internetOk = internet.ok;
    this.state.internetLatencyMs = internet.latency ?? null;
    this.state.gatewayOk = gateway.ok;
    this.state.gatewayLatencyMs = gateway.latency ?? null;
    this.state.lastError = lastError;
    this.state.status = status;
    this.state.checks = [
      ...this.state.checks.slice(-19),
      {
        ts: now,
        status,
        internetOk: internet.ok,
        internetLatencyMs: internet.latency ?? null,
        gatewayOk: gateway.ok,
        gatewayLatencyMs: gateway.latency ?? null,
      },
    ];
    if (status !== prevStatus) {
      this.state.lastTransitionAt = now;
    }
    if (status === 'online') {
      this.state.failureCount = 0;
    } else {
      this.state.failureCount += 1;
    }
    return this.get();
  }

  isOnline() {
    return this.state.status === 'online';
  }

  get() {
    return {
      ...this.state,
      internetOk: this.state.internetOk,
      gatewayOk: this.state.gatewayOk,
      online: this.isOnline(),
    };
  }
}
