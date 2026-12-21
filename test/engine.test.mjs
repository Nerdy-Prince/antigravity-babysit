import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BabysitEngine } from '../src/engine.mjs';
import { StateStore } from '../src/store.mjs';
import { EventBus } from '../src/events.mjs';
import { HealthProber } from '../src/probe.mjs';
import { ModelRegistry } from '../src/models.mjs';
import { DEFAULT_CONFIG } from '../src/config.mjs';

function makeHarness({ online = true, cliHandler }) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-babysit-test-'));
  const config = structuredClone(DEFAULT_CONFIG);
  config.engine.checkIntervalMs = 60000;
  config.engine.monitorConversations = false;
  config.engine.baseBackoffMs = 1000;
  config.engine.maxBackoffMs = 2000;
  config.engine.primaryReprobeMs = 1000;
  config.engine.modelCooldownMs = 1000;
  config.probe.enabled = true;

  const store = new StateStore(tmpDir);
  const bus = new EventBus();
  const prober = new HealthProber(config);
  prober.state.status = online ? 'online' : 'offline';
  prober.state.lastCheckAt = new Date().toISOString();
  prober.state.internetOk = online;
  prober.state.gatewayOk = online;

  const models = new ModelRegistry(config);
  models.cache = {
    fetchedAt: Date.now(),
    source: 'test',
    defaultModelId: 'primary-model',
    models: [
      { modelId: 'primary-model' },
      { modelId: 'fallback-model-1' },
      { modelId: 'fallback-model-2' },
    ],
  };
  // Stub probeModel on registry
  models.probeModel = async (id) => ({ ok: globalThis.__primaryHealthy !== false, modelId: id });

  const engine = new BabysitEngine({
    config,
    store,
    bus,
    prober,
    models,
    customCliRunner: cliHandler,
    customInspector: async () => ({
      id: 'conv-1',
      dbExists: true,
      stepCount: 5,
      lastStepIdx: 4,
      lastStepType: 'TOOL_CALL',
      lastStepError: null,
      hasErrorMarker: false,
      dbMtimeMs: Date.now(),
    }),
    customHubLister: async () => [],
    overrideHome: tmpDir,
  });

  engine.store.load();
  engine.store.markBooting();

  return { tmpDir, config, store, bus, prober, models, engine };
}

test('engine prioritizes primary model on recovery', async () => {
  const usedModels = [];
  const h = makeHarness({
    cliHandler: async (session, cfg, { model }) => {
      usedModels.push(model);
      return { ok: true, response: 'Recovered fine' };
    },
  });

  const s = h.engine.addSession({
    conversationId: 'conv-1',
    title: 'Night Build',
    primaryModel: 'primary-model',
    fallbackModels: ['fallback-model-1', 'fallback-model-2'],
  });

  h.engine.signalSession(s.id, { cause: 'network', error: 'ECONNRESET', source: 'test' });
  await h.engine.tick();
  await h.engine.waitForIdle();

  assert.deepEqual(usedModels, ['primary-model']);
  const after = h.store.getSession(s.id);
  assert.equal(after.status, 'watching');
  assert.equal(after.activeModel, 'primary-model');
  assert.equal(after.isOnFallback, false);
  assert.equal(after.recoveriesCount, 1);
});

test('engine fails over on 429/503 and then restores primary when healthy', async () => {
  const usedModels = [];
  globalThis.__primaryHealthy = false;

  const h = makeHarness({
    cliHandler: async (session, cfg, { model }) => {
      usedModels.push(model);
      if (model === 'primary-model') {
        return { ok: false, error: '[429] free_tier_limit_reached (reset after 1m 00s)' };
      }
      return { ok: true, response: 'Fallback succeeded' };
    },
  });

  const s = h.engine.addSession({
    conversationId: 'conv-1',
    title: 'Failover Test',
    primaryModel: 'primary-model',
    fallbackModels: ['fallback-model-1', 'fallback-model-2'],
  });

  h.engine.signalSession(s.id, { cause: 'rate_limit', error: '429', source: 'test' });
  await h.engine.tick();
  await h.engine.waitForIdle();

  assert.deepEqual(usedModels, ['primary-model', 'fallback-model-1']);
  let after = h.store.getSession(s.id);
  assert.equal(after.activeModel, 'fallback-model-1');
  assert.equal(after.isOnFallback, true);
  assert.equal(after.failoverCount, 1);
  assert.ok(h.store.getCooldown('primary-model'));

  // Now primary becomes healthy and cooldown expires
  globalThis.__primaryHealthy = true;
  h.store.clearCooldown('primary-model');
  after = await h.engine.maybeRestorePrimary(after);
  assert.equal(after.activeModel, 'primary-model');
  assert.equal(after.isOnFallback, false);
  assert.equal(after.primaryRestoreCount, 1);
});

test('engine holds recovery while network is offline and resumes once online', async () => {
  let calls = 0;
  const h = makeHarness({
    online: false,
    cliHandler: async () => {
      calls += 1;
      return { ok: true, response: 'Done after outage' };
    },
  });
  // Keep prober offline during first tick
  let networkUp = false;
  h.prober.probeOnce = async () => {
    h.prober.state.status = networkUp ? 'online' : 'offline';
    h.prober.state.online = networkUp;
    h.prober.state.internetOk = networkUp;
    h.prober.state.gatewayOk = networkUp;
    h.prober.state.lastCheckAt = new Date().toISOString();
    return h.prober.get();
  };
  // Override isOnline to reflect mutable probeOnce state
  h.prober.isOnline = () => h.prober.state.online;

  const s = h.engine.addSession({
    conversationId: 'conv-1',
    primaryModel: 'primary-model',
  });

  h.engine.signalSession(s.id, { cause: 'network', error: 'offline', source: 'test' });
  await h.engine.tick();
  await h.engine.waitForIdle();

  assert.equal(calls, 0);
  assert.equal(h.store.getSession(s.id).status, 'waiting_network');

  // Bring network back
  networkUp = true;
  h.prober.state.status = 'online';
  h.prober.state.online = true;
  h.prober.state.internetOk = true;
  h.prober.state.gatewayOk = true;
  await h.engine.tick();
  await h.engine.waitForIdle();

  assert.equal(calls, 1);
  assert.equal(h.store.getSession(s.id).status, 'watching');
});

test('engine respects per-session hourly recovery cap', async () => {
  let calls = 0;
  const h = makeHarness({
    cliHandler: async () => {
      calls += 1;
      return { ok: true, response: 'ok' };
    },
  });

  const now = Date.now();
  const s = h.engine.addSession({
    conversationId: 'conv-1',
    primaryModel: 'primary-model',
    maxRecoveriesPerHour: 2,
  });
  const existing = h.store.getSession(s.id);
  existing.recentRecoveries = [
    { ts: now - 10000, model: 'primary-model' },
    { ts: now - 5000, model: 'primary-model' },
  ];
  h.store.upsertSession(existing);

  h.engine.signalSession(s.id, { cause: 'network', error: 'offline', source: 'test' });
  await h.engine.tick();

  assert.equal(calls, 0);
  assert.equal(h.store.getSession(s.id).status, 'attention');
});
