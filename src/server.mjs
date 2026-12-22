import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, saveConfig, getConfigPath, getStatePath, VERSION, APP_NAME } from './config.mjs';
import { StateStore } from './store.mjs';
import { EventBus } from './events.mjs';
import { HealthProber } from './probe.mjs';
import { ModelRegistry } from './models.mjs';
import { BabysitEngine } from './engine.mjs';
import { QueueManager } from './queue.mjs';
import { renderBrandWatermark } from './branding.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const UI_DIR = path.resolve(__dirname, '..', 'ui');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readBody(req, limitBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > limitBytes) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text.trim() ? JSON.parse(text) : {});
      } catch (err) {
        reject(new Error(`Invalid JSON body: ${err.message}`));
      }
    });
    req.on('error', reject);
  });
}

function serveStatic(res, urlPath) {
  const safe = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const target = path.resolve(UI_DIR, safe);
  const uiRoot = UI_DIR.endsWith(path.sep) ? UI_DIR : UI_DIR + path.sep;
  if ((target !== UI_DIR && !target.startsWith(uiRoot)) || !fs.existsSync(target) || !fs.statSync(target).isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return;
  }
  const ext = path.extname(target);
  const mime = MIME[ext] || 'application/octet-stream';
  let buf = fs.readFileSync(target);
  if (safe === 'index.html') {
    const html = buf.toString('utf8').replace('<!-- NP_WATERMARK -->', renderBrandWatermark());
    buf = Buffer.from(html, 'utf8');
  }
  res.writeHead(200, {
    'Content-Type': mime,
    'Cache-Control': 'no-cache',
    'Content-Length': buf.length,
  });
  res.end(buf);
}

export async function createServer({ overrideHome = null, portOverride = null, hostOverride = null } = {}) {
  const config = loadConfig(overrideHome);
  const store = new StateStore(overrideHome);
  const bus = new EventBus();
  const prober = new HealthProber(config);
  const models = new ModelRegistry(config);
  const engine = new BabysitEngine({ config, store, bus, prober, models, overrideHome });
  const queue = new QueueManager({ config, store, bus, prober, models, engine, overrideHome });
  engine.queue = queue;

  // Preload models & initial probe before first request
  await models.refresh(false).catch(() => {});
  await prober.probeOnce().catch(() => {});
  engine.start();
  queue.start();

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const pathname = url.pathname;
      const method = req.method || 'GET';

      if (pathname.startsWith('/api/')) {
        await handleApi({ req, res, url, pathname, method, config, store, bus, prober, models, engine, queue, overrideHome });
        return;
      }

      if (pathname === '/events') {
        bus.addSseClient(req, res);
        return;
      }

      serveStatic(res, pathname);
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err?.message || String(err) });
    }
  });

  const host = hostOverride || config.server?.host || '127.0.0.1';
  const port = portOverride ?? config.server?.port ?? 4789;

  return {
    server,
    engine,
    queue,
    config,
    store,
    bus,
    prober,
    models,
    async listen() {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          resolve();
        });
      });
      const addr = server.address();
      return { host: addr.address, port: addr.port };
    },
    async close() {
      bus.closeAll();
      await queue.stop();
      await engine.stop();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

async function handleApi({ req, res, url, pathname, method, config, store, bus, prober, models, engine, queue, overrideHome }) {
  // GET /api/status — full dashboard payload
  if (pathname === '/api/status' && method === 'GET') {
    const queueItems = queue.listQueueItems();
    return sendJson(res, 200, {
      ok: true,
      app: APP_NAME,
      version: VERSION,
      daemon: store.state.daemon,
      stats: store.state.stats,
      probe: prober.get(),
      sessions: engine.listSessions(),
      queues: queueItems,
      queueRuns: (store.state.queueRuns || []).slice(-40).reverse(),
      models: models.cache.models,
      modelSource: models.cache.source,
      cooldowns: store.state.modelCooldowns,
      events: bus.list({ limit: 120 }),
      config,
      paths: {
        config: getConfigPath(),
        state: getStatePath(),
      },
    });
  }

  // GET /api/events
  if (pathname === '/api/events' && method === 'GET') {
    const sessionId = url.searchParams.get('sessionId');
    const level = url.searchParams.get('level');
    const type = url.searchParams.get('type');
    const limit = Number(url.searchParams.get('limit')) || 150;
    return sendJson(res, 200, { ok: true, events: bus.list({ limit, sessionId, level, type }) });
  }

  // GET /api/health
  if (pathname === '/api/health' && method === 'GET') {
    return sendJson(res, 200, { ok: true, version: VERSION, online: prober.isOnline(), pid: process.pid });
  }

  // GET /api/models
  if (pathname === '/api/models' && method === 'GET') {
    const force = url.searchParams.get('refresh') === '1';
    const data = await models.refresh(force);
    engine.store.pruneExpiredCooldowns();
    return sendJson(res, 200, {
      ok: true,
      source: data.source,
      gateway: models.getGatewayConfig(),
      models: data.models,
      cooldowns: store.state.modelCooldowns,
    });
  }

  // POST /api/models/probe
  if (pathname === '/api/models/probe' && method === 'POST') {
    const body = await readBody(req);
    const result = await models.probeModel(body.modelId);
    if (result.ok) {
      store.clearCooldown(body.modelId);
    }
    return sendJson(res, 200, { ok: true, result });
  }

  // POST /api/probe/run
  if (pathname === '/api/probe/run' && method === 'POST') {
    const result = await prober.probeOnce();
    return sendJson(res, 200, { ok: true, probe: result });
  }

  // GET /api/conversations — invalidate cache when force=1
  if (pathname === '/api/conversations' && method === 'GET') {
    const appDataDir = url.searchParams.get('app') || 'antigravity';
    const live = url.searchParams.get('live') === '1';
    if (url.searchParams.get('force') === '1' && engine._discoveryCache) engine._discoveryCache.clear();
    const conversations = await engine.discoverConversations({ appDataDir, live });
    const sessions = engine.listSessions();
    const babysatIds = new Set(sessions.map((s) => s.conversationId));
    return sendJson(res, 200, {
      ok: true,
      appDataDir,
      conversations: conversations.map((c) => ({
        ...c,
        isBabysat: babysatIds.has(c.id),
        session: sessions.find((s) => s.conversationId === c.id) || null,
      })),
    });
  }

  // GET /api/conversations/:id/inspect
  if (pathname.startsWith('/api/conversations/') && pathname.endsWith('/inspect') && method === 'GET') {
    const parts = pathname.split('/');
    const conversationId = parts[3];
    const appDataDir = url.searchParams.get('app') || 'antigravity';
    const info = await engine.inspectConversation(conversationId, appDataDir);
    return sendJson(res, 200, { ok: true, info });
  }

  // GET /api/sessions
  if (pathname === '/api/sessions' && method === 'GET') {
    return sendJson(res, 200, { ok: true, sessions: engine.listSessions() });
  }

  // POST /api/sessions
  if (pathname === '/api/sessions' && method === 'POST') {
    const body = await readBody(req);
    if (!body.conversationId && !body.id) {
      return sendJson(res, 400, { ok: false, error: 'conversationId is required' });
    }
    const session = engine.addSession(body);
    if (engine._discoveryCache) engine._discoveryCache.clear();
    return sendJson(res, 201, { ok: true, session });
  }

  // /api/sessions/:id routes
  if (pathname.startsWith('/api/sessions/')) {
    const parts = pathname.split('/');
    const id = parts[3];
    const action = parts[4];

    if (!action && method === 'GET') {
      const s = store.getSession(id);
      if (!s) return sendJson(res, 404, { ok: false, error: 'Session not found' });
      return sendJson(res, 200, { ok: true, session: engine.decorateSession(s) });
    }

    if (!action && method === 'PATCH') {
      const body = await readBody(req);
      const updated = engine.updateSession(id, body);
      if (!updated) return sendJson(res, 404, { ok: false, error: 'Session not found' });
      return sendJson(res, 200, { ok: true, session: updated });
    }

    if (!action && method === 'DELETE') {
      const removed = engine.removeSession(id);
      if (!removed) return sendJson(res, 404, { ok: false, error: 'Session not found' });
      return sendJson(res, 200, { ok: true, removed });
    }

    if (action === 'pause' && method === 'POST') {
      const updated = engine.updateSession(id, { enabled: false, status: 'paused' });
      if (!updated) return sendJson(res, 404, { ok: false, error: 'Session not found' });
      return sendJson(res, 200, { ok: true, session: updated });
    }

    if (action === 'resume' && method === 'POST') {
      const updated = engine.updateSession(id, {
        enabled: true,
        status: 'watching',
        backoffUntil: null,
        consecutiveFailures: 0,
        failureCount: 0,
      });
      if (!updated) return sendJson(res, 404, { ok: false, error: 'Session not found' });
      return sendJson(res, 200, { ok: true, session: updated });
    }

    if (action === 'complete' && method === 'POST') {
      const updated = engine.updateSession(id, { enabled: false, status: 'completed' });
      if (!updated) return sendJson(res, 404, { ok: false, error: 'Session not found' });
      return sendJson(res, 200, { ok: true, session: updated });
    }

    if (action === 'recover' && method === 'POST') {
      const body = await readBody(req);
      const result = engine.signalSession(id, {
        cause: body.cause || 'manual',
        error: body.error || '',
        source: 'manual',
      });
      if (!result.matched) return sendJson(res, 404, { ok: false, error: 'Session not found' });
      return sendJson(res, 200, { ok: true, fired: true, sessionId: result.sessionId });
    }

    if (action === 'restore-primary' && method === 'POST') {
      const s = store.getSession(id);
      if (!s) return sendJson(res, 404, { ok: false, error: 'Session not found' });
      const updated = engine.updateSession(id, {
        activeModel: s.primaryModel,
        isOnFallback: false,
        status: s.enabled ? 'watching' : 'paused',
      });
      if (s.primaryModel) store.clearCooldown(s.primaryModel);
      bus.emit('model_restored', `Switched “${s.title}” back to primary model ${s.primaryModel}`, { sessionId: id }, 'success');
      return sendJson(res, 200, { ok: true, session: updated });
    }
  }

  // POST /api/signal — called by hooks (Stop, PreInvocation, etc.) and external scripts
  if (pathname === '/api/signal' && method === 'POST') {
    const body = await readBody(req);
    const conversationId = body.conversationId || body.id;
    if (!conversationId) {
      return sendJson(res, 400, { ok: false, error: 'conversationId is required' });
    }
    const result = engine.signalSession(conversationId, {
      cause: body.cause || body.terminationReason || body.reason || 'interrupted',
      error: body.error || '',
      source: body.source || 'signal',
      conversationId,
    });
    return sendJson(res, 200, { ok: true, ...result });
  }

  // GET /api/queue — list queue items
  if (pathname === '/api/queue' && method === 'GET') {
    return sendJson(res, 200, {
      ok: true,
      items: queue.listQueueItems(),
      runs: (store.state.queueRuns || []).slice(-40).reverse(),
    });
  }

  // POST /api/queue — create queue item
  if (pathname === '/api/queue' && method === 'POST') {
    const body = await readBody(req);
    try {
      const item = queue.addQueueItem(body);
      // Trigger immediate evaluation in background
      setTimeout(() => queue.tick().catch(() => {}), 150);
      return sendJson(res, 201, { ok: true, item });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err?.message || String(err) });
    }
  }

  // GET /api/queue/:id
  if (pathname.startsWith('/api/queue/') && method === 'GET') {
    const parts = pathname.split('/');
    const id = parts[3];
    const action = parts[4];
    if (!action) {
      const item = store.getQueueItem(id);
      if (!item) return sendJson(res, 404, { ok: false, error: 'Queue item not found' });
      return sendJson(res, 200, { ok: true, item: queue.decorateQueueItem(item) });
    }
  }

  // PATCH /api/queue/:id
  if (pathname.startsWith('/api/queue/') && method === 'PATCH') {
    const parts = pathname.split('/');
    const id = parts[3];
    const body = await readBody(req);
    try {
      const item = queue.updateQueueItem(id, body);
      if (!item) return sendJson(res, 404, { ok: false, error: 'Queue item not found' });
      setTimeout(() => queue.tick().catch(() => {}), 150);
      return sendJson(res, 200, { ok: true, item });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err?.message || String(err) });
    }
  }

  // DELETE /api/queue/:id
  if (pathname.startsWith('/api/queue/') && method === 'DELETE') {
    const parts = pathname.split('/');
    const id = parts[3];
    const removed = queue.removeQueueItem(id);
    if (!removed) return sendJson(res, 404, { ok: false, error: 'Queue item not found' });
    return sendJson(res, 200, { ok: true, removed });
  }

  // POST /api/queue/:id/cancel | run | retry
  if (pathname.startsWith('/api/queue/') && method === 'POST') {
    const parts = pathname.split('/');
    const id = parts[3];
    const action = parts[4];
    if (action === 'cancel') {
      const item = queue.cancelQueueItem(id);
      if (!item) return sendJson(res, 404, { ok: false, error: 'Queue item not found' });
      return sendJson(res, 200, { ok: true, item });
    }
    if (action === 'run' || action === 'retry') {
      const item = queue.runQueueItemNow(id);
      if (!item) return sendJson(res, 404, { ok: false, error: 'Queue item not found' });
      setTimeout(() => queue.tick().catch(() => {}), 100);
      return sendJson(res, 200, { ok: true, item });
    }
    return sendJson(res, 404, { ok: false, error: `Unknown queue action: ${action}` });
  }

  // GET/PUT /api/config
  if (pathname === '/api/config' && method === 'GET') {
    return sendJson(res, 200, { ok: true, config, path: getConfigPath() });
  }

  if (pathname === '/api/config' && (method === 'PUT' || method === 'PATCH')) {
    const body = await readBody(req);
    const { deepMerge } = await import('./config.mjs');
    const merged = deepMerge(config, body);
    saveConfig(merged, overrideHome);
    engine.config = merged;
    prober.config = merged;
    models.config = merged;
    if (queue) queue.config = merged;
    bus.emit('config_updated', 'Configuration saved.', {}, 'info');
    return sendJson(res, 200, { ok: true, config: merged });
  }

  // GET /api/export — export/backup config + sessions (no secrets)
  if (pathname === '/api/export' && method === 'GET') {
    const cleanConfig = structuredClone(config);
    if (cleanConfig.probe?.proxyUrl) cleanConfig.probe.proxyUrl = '';
    return sendJson(res, 200, {
      ok: true,
      exportedAt: new Date().toISOString(),
      version: VERSION,
      config: cleanConfig,
      sessions: engine.listSessions().map((s) => ({
        conversationId: s.conversationId,
        title: s.title,
        workspacePath: s.workspacePath,
        appDataDir: s.appDataDir,
        primaryModel: s.primaryModel,
        fallbackModels: s.fallbackModels,
        continuationPrompt: s.continuationPrompt,
        skipPermissions: s.skipPermissions,
        effort: s.effort,
        mode: s.mode,
        maxRecoveriesPerHour: s.maxRecoveriesPerHour,
      })),
      queue: queue.listQueueItems().map((q) => ({
        id: q.id,
        title: q.title,
        status: q.status,
        trigger: q.trigger,
        action: q.action,
      })),
    });
  }

  return sendJson(res, 404, { ok: false, error: `Unknown API route: ${method} ${pathname}` });
}
