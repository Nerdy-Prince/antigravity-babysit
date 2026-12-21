import fs from 'node:fs';
import path from 'node:path';
import { expandHome, getHomeDir } from './config.mjs';

export class ModelRegistry {
  constructor(config) {
    this.config = config;
    this.cache = {
      fetchedAt: 0,
      models: [],
      source: 'none',
    };
  }

  getGatewayConfig() {
    const paths = this.config.gateway?.settingsPaths || [
      '/etc/antigravity/admin_settings.json',
      '~/.config/antigravity-9router/admin_settings.json',
      '~/.gemini/antigravity/custom_models.json',
    ];
    for (const p of paths) {
      const resolved = expandHome(p);
      if (!fs.existsSync(resolved)) continue;
      try {
        const raw = JSON.parse(fs.readFileSync(resolved, 'utf8'));
        if (raw && raw.gateway && raw.gateway.url) {
          return {
            url: raw.gateway.url,
            apiKey: raw.gateway.apiKey || '',
            wireProtocol: raw.gateway.wireProtocol || 'openai',
            defaultModelId: raw.models?.defaultModelId || '',
            sourceFile: resolved,
            modelList: (raw.models?.list || []).map((m) => ({
              modelId: m.modelId,
              displayName: m.displayName || m.modelId,
              maxTokens: m.maxTokens || 0,
              maxOutputTokens: m.maxOutputTokens || 0,
              supportsThinking: Boolean(m.supportsThinking),
              supportsImages: m.supportsImages !== false,
            })),
          };
        }
        if (raw && Array.isArray(raw.models)) {
          return {
            url: raw.models[0]?.apiUrl || 'http://127.0.0.1:20128/v1',
            apiKey: '',
            wireProtocol: raw.models[0]?.apiFormat || 'openai',
            defaultModelId: raw.models[0]?.externalModelName || raw.models[0]?.displayName || '',
            sourceFile: resolved,
            modelList: raw.models
              .filter((m) => m.enabled !== false)
              .map((m) => ({
                modelId: m.externalModelName || m.displayName || m.name,
                displayName: m.displayName || m.externalModelName || m.name,
                maxTokens: m.contextWindow || 0,
                maxOutputTokens: m.maxOutputTokens || 0,
                supportsThinking: Boolean(m.supportsThinking),
                supportsImages: m.supportsVision !== false,
              })),
          };
        }
      } catch {
        // try next candidate
      }
    }
    return {
      url: this.config.probe?.gatewayUrl || 'http://127.0.0.1:20128/v1',
      apiKey: '',
      wireProtocol: 'openai',
      defaultModelId: '',
      sourceFile: null,
      modelList: [],
    };
  }

  async refresh(force = false) {
    const ttl = this.config.engine?.discoveryCacheMs || 15000;
    const now = Date.now();
    if (!force && now - this.cache.fetchedAt < ttl && this.cache.models.length > 0) {
      return this.cache;
    }

    const gw = this.getGatewayConfig();
    let models = [];
    let source = 'config';

    // Try live endpoint first
    const baseUrl = gw.url.replace(/\/$/, '').replace(/\/v1$/, '');
    const modelsUrl = `${baseUrl}/v1/models`;
    try {
      const headers = {};
      if (gw.apiKey) headers.Authorization = `Bearer ${gw.apiKey}`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      const res = await fetch(modelsUrl, { headers, signal: controller.signal });
      clearTimeout(timer);
      if (res.ok) {
        const data = await res.json();
        const list = Array.isArray(data.data) ? data.data : [];
        if (list.length > 0) {
          models = list.map((m) => ({
            modelId: m.id,
            displayName: m.id,
            contextWindow: m.context_length || m.capabilities?.contextWindow || 0,
            maxOutputTokens: m.max_completion_tokens || m.capabilities?.maxOutput || 0,
            ownedBy: m.owned_by || '',
          }));
          source = 'live';
        }
      }
    } catch {
      // fallback to config list
    }

    if (models.length === 0 && gw.modelList.length > 0) {
      models = gw.modelList;
      source = `config:${path.basename(gw.sourceFile || '')}`;
    }

    // Preserve custom ordering preference from config if present
    if (source !== 'config' && gw.modelList.length > 0) {
      const order = new Map(gw.modelList.map((m, i) => [m.modelId, i]));
      models.sort((a, b) => {
        const ai = order.has(a.modelId) ? order.get(a.modelId) : 9999;
        const bi = order.has(b.modelId) ? order.get(b.modelId) : 9999;
        return ai - bi;
      });
    }

    this.cache = {
      fetchedAt: now,
      models,
      source,
      defaultModelId: gw.defaultModelId,
    };
    return this.cache;
  }

  async getAvailableModels() {
    return this.refresh(false);
  }

  async findModel(query) {
    if (!query) return null;
    const { models } = await this.refresh(false);
    const q = String(query).trim().toLowerCase();
    return (
      models.find((m) => m.modelId.toLowerCase() === q) ||
      models.find((m) => m.displayName.toLowerCase() === q) ||
      models.find((m) => m.modelId.toLowerCase().includes(q)) ||
      null
    );
  }

  async probeModel(modelId) {
    if (!modelId) return { ok: false, error: 'Empty model id' };
    const gw = this.getGatewayConfig();
    const timeoutMs = this.config.engine?.modelProbeTimeoutMs || 12000;
    const baseUrl = gw.url.replace(/\/$/, '');
    const endpoint = baseUrl.endsWith('/v1') ? `${baseUrl}/chat/completions` : `${baseUrl}/v1/chat/completions`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const start = Date.now();
    try {
      const headers = { 'Content-Type': 'application/json' };
      if (gw.apiKey) headers.Authorization = `Bearer ${gw.apiKey}`;
      const res = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: modelId,
          messages: [{ role: 'user', content: 'Reply with OK' }],
          max_tokens: 32,
          stream: false,
        }),
        signal: controller.signal,
      });
      const text = await res.text();
      const latencyMs = Date.now() - start;
      if (res.ok) {
        return { ok: true, status: res.status, latencyMs, modelId };
      }
      let detail = text.slice(0, 500);
      try {
        const parsed = JSON.parse(text);
        detail = parsed?.error?.message || parsed?.message || detail;
      } catch {
        // keep raw text
      }
      return { ok: false, status: res.status, latencyMs, error: detail, modelId };
    } catch (err) {
      return { ok: false, status: 0, latencyMs: Date.now() - start, error: err?.message || String(err), modelId };
    } finally {
      clearTimeout(timer);
    }
  }
}
