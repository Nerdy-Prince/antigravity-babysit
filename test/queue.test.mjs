import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { QueueManager, parseWhen, normalizeTrigger, normalizeAction, describeTrigger, describeAction } from '../src/queue.mjs';
import { StateStore } from '../src/store.mjs';
import { EventBus } from '../src/events.mjs';
import { DEFAULT_CONFIG } from '../src/config.mjs';

function makeQueueHarness({ sessionStates = {}, sendHandler, createHandler, online = true } = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-queue-test-'));
  const config = structuredClone(DEFAULT_CONFIG);
  config.queue.pollMs = 60000;
  config.queue.settleMs = 0;
  config.queue.sessionCacheMs = 0;

  const store = new StateStore(tmpDir);
  store.load();
  store.markBooting();
  const bus = new EventBus();
  const prober = {
    get: () => ({ online, lastError: online ? null : 'offline' }),
    probeOnce: async () => ({ online }),
  };

  const states = new Map(Object.entries(sessionStates));
  const sent = [];
  const created = [];

  const queue = new QueueManager({
    config,
    store,
    bus,
    prober,
    overrideHome: tmpDir,
    customGetSessionState: async (convId) => {
      const st = states.get(convId);
      if (!st) return { conversationId: convId, isIdle: true, isRunning: false, runState: 'idle', source: 'test' };
      return { conversationId: convId, ...st };
    },
    customSend: async ({ conversationId, text }) => {
      sent.push({ conversationId, text });
      if (sendHandler) return sendHandler({ conversationId, text });
      return { ok: true, response: 'Mock response' };
    },
    customCreate: async (opts) => {
      created.push(opts);
      if (createHandler) return createHandler(opts);
      return { id: 'new-conv-id-0001', annotations: { title: opts.title } };
    },
  });

  return { tmpDir, config, store, bus, queue, states, sent, created };
}

test('parseWhen parses relative durations and timestamps', () => {
  const now = Date.now();
  const plus30 = parseWhen('30s');
  assert.ok(plus30 >= now + 29000 && plus30 <= now + 31000);
  const plus2m = parseWhen('+2m');
  assert.ok(plus2m >= now + 119000 && plus2m <= now + 121000);
  const abs = parseWhen('2030-01-01T00:00:00Z');
  assert.equal(abs, Date.UTC(2030, 0, 1, 0, 0, 0));
});

test('normalizeTrigger and normalizeAction handle common shorthands', () => {
  const t = normalizeTrigger({ type: 'after_session', afterSessions: ['a', 'b'], delaySec: 5 });
  assert.equal(t.type, 'after_sessions');
  assert.deepEqual(t.conversationIds, ['a', 'b']);
  const a = normalizeAction({ targetConversationId: '', message: 'hello', conversationId: 'conv-1' });
  assert.equal(a.type, 'send_message');
  assert.deepEqual(a.messages, ['hello']);
  assert.match(describeTrigger(t), /after ALL of/);
  assert.match(describeAction(a), /Send 1 message/);
});

test('queue waits for all watched sessions to become idle, then sends message', async () => {
  const h = makeQueueHarness({
    sessionStates: {
      'conv-a': { isIdle: false, isRunning: true, runState: 'running', idleSince: null },
      'conv-b': { isIdle: true, isRunning: false, runState: 'idle', idleSince: Date.now() - 5000 },
    },
  });

  const item = h.queue.addQueueItem({
    title: 'After A and B',
    trigger: { type: 'after_sessions', conversationIds: ['conv-a', 'conv-b'], mode: 'all' },
    action: { type: 'send_message', conversationId: 'target-1', messages: ['Continue from A+B'] },
    maxAttempts: 2,
  });
  assert.equal(item.status, 'waiting_sessions');

  // Tick 1: conv-a is still running -> must NOT send
  await h.queue.tick();
  await h.queue.waitForIdle?.();
  assert.equal(h.sent.length, 0);
  assert.equal(h.store.getQueueItem(item.id).status, 'waiting_sessions');

  // Mark conv-a idle -> next tick should dispatch
  h.states.set('conv-a', { isIdle: true, isRunning: false, runState: 'idle', idleSince: Date.now() - 5000 });
  await h.queue.tick();
  await new Promise((r) => setTimeout(r, 50));

  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].conversationId, 'target-1');
  assert.equal(h.sent[0].text, 'Continue from A+B');
  const done = h.store.getQueueItem(item.id);
  assert.equal(done.status, 'done');
  assert.equal(done.result.ok, true);
});

test('queue creates a new session after one session finishes and optionally babysits it', async () => {
  const h = makeQueueHarness({
    sessionStates: {
      'conv-source': { isIdle: true, isRunning: false, runState: 'idle', idleSince: Date.now() - 10000 },
    },
  });
  let babysat = [];
  h.queue.engine = { addSession: (s) => babysat.push(s), listSessions: () => [] };

  const item = h.queue.addQueueItem({
    title: 'Follow-up build',
    trigger: { type: 'after_session', conversationId: 'conv-source' },
    action: {
      type: 'create_session',
      title: 'Phase 2',
      projectId: 'test-proj',
      messages: ['Start phase 2 now.', 'Also run tests.'],
      stepDelaySec: 0,
      babysit: true,
    },
  });

  await h.queue.tick();
  await new Promise((r) => setTimeout(r, 120));

  assert.equal(h.created.length, 1);
  assert.equal(h.created[0].title, 'Phase 2');
  assert.equal(h.created[0].projectId, 'test-proj');
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].conversationId, 'new-conv-id-0001');
  assert.equal(h.sent[0].text, 'Also run tests.');
  assert.equal(babysat.length, 1);
  assert.equal(babysat[0].conversationId, 'new-conv-id-0001');
  assert.equal(h.store.getQueueItem(item.id).status, 'done');
});

test('queue retries on failure and succeeds on later attempt', async () => {
  let attempts = 0;
  const h = makeQueueHarness({
    sendHandler: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('503 service unavailable');
      return { ok: true, response: 'OK' };
    },
  });
  h.config.queue.defaultRetryBackoffMs = 100;

  const item = h.queue.addQueueItem({
    title: 'Retry me',
    trigger: { type: 'manual' },
    action: { type: 'send_message', conversationId: 'conv-x', messages: ['hello'] },
    maxAttempts: 3,
  });

  // First tick fails and schedules retry
  await h.queue.tick();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(attempts, 1);
  let cur = h.store.getQueueItem(item.id);
  assert.equal(cur.status, 'pending');
  assert.equal(cur.attempts, 1);
  assert.match(cur.lastError, /503/);

  // Wait past retry backoff (100ms) and tick again
  await new Promise((r) => setTimeout(r, 130));
  await h.queue.tick();
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(attempts, 2);
  cur = h.store.getQueueItem(item.id);
  assert.equal(cur.status, 'done');
});

test('queue cancels cleanly and chains after_queue_item', async () => {
  const h = makeQueueHarness({ sendHandler: async () => ({ ok: true }) });

  const first = h.queue.addQueueItem({
    title: 'First',
    trigger: { type: 'manual' },
    action: { type: 'send_message', conversationId: 'c1', messages: ['first msg'] },
  });

  const second = h.queue.addQueueItem({
    title: 'Second',
    trigger: { type: 'after_queue_item', fromItemIds: [first.id] },
    dependsOn: [first.id],
    action: { type: 'send_message', conversationId: 'c2', messages: ['second msg'] },
  });

  const toCancel = h.queue.addQueueItem({
    title: 'Cancel me',
    trigger: { type: 'manual' },
    action: { type: 'send_message', conversationId: 'c3', messages: ['never'] },
  });

  h.queue.cancelQueueItem(toCancel.id);

  await h.queue.tick();
  await new Promise((r) => setTimeout(r, 60));
  // Follow-up tick after first completes so dependent second item executes
  await h.queue.tick();
  await new Promise((r) => setTimeout(r, 150));

  assert.equal(h.sent.length, 2);
  assert.equal(h.sent[0].text, 'first msg');
  assert.equal(h.sent[1].text, 'second msg');
  assert.equal(h.store.getQueueItem(first.id).status, 'done');
  assert.equal(h.store.getQueueItem(second.id).status, 'done');
  assert.equal(h.store.getQueueItem(toCancel.id).status, 'cancelled');
});
