import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

test('dashboard ui/app.mjs loads and renders without runtime errors', async () => {
  const html = fs.readFileSync(path.join(ROOT, 'ui', 'index.html'), 'utf8');
  const ids = [...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1]);
  const fakeEl = () => ({
    textContent: '',
    innerHTML: '',
    value: '',
    checked: false,
    hidden: false,
    style: {},
    dataset: {},
    elements: new Proxy({}, { get: () => fakeEl() }),
    classList: { toggle() {}, add() {}, remove() {} },
    addEventListener() {},
    appendChild() {},
    querySelectorAll: () => [],
    querySelector: () => null,
    closest: () => null,
    disabled: false,
    focus() {},
  });
  const map = new Map(ids.map((id) => [id, fakeEl()]));
  globalThis.document = {
    documentElement: { style: { setProperty() {} }, scrollWidth: 1200, scrollHeight: 800 },
    hidden: false,
    getElementById: (id) => map.get(id) || fakeEl(),
    querySelector: (sel) => (sel.startsWith('#') ? map.get(sel.slice(1)) || fakeEl() : fakeEl()),
    querySelectorAll: () => [],
    createElement: () => fakeEl(),
  };
  globalThis.window = { location: { hash: '', pathname: '/' }, addEventListener() {} };
  globalThis.history = { replaceState() {} };
  globalThis.EventSource = class {
    addEventListener() {}
  };
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({
      ok: true,
      version: '1.1.0',
      sessions: [],
      queues: [],
      queueRuns: [],
      events: [],
      models: [],
      probe: {},
      config: {},
      stats: {},
      conversations: [],
    }),
  });
  globalThis.setInterval = () => 0;
  globalThis.URL = { createObjectURL: () => '', revokeObjectURL() {} };
  globalThis.Blob = class {};

  await import(`${pathToFileURL(path.join(ROOT, 'ui', 'app.mjs')).href}?t=${Date.now()}`);
  await new Promise((r) => setTimeout(r, 80));

  // Verify Queue view markup and rendering ran
  assert.ok(html.includes('id="view-queue"'));
  assert.ok(html.includes('data-view="queue"'));
  assert.ok(String(map.get('queueList')?.innerHTML || '').includes('queue-empty'));
});

test('installed panel.html has Queue tab and no [hidden] CSS override bug', () => {
  const panel = fs.readFileSync(path.join(ROOT, 'plugin', 'mcp', 'panel.html'), 'utf8');
  assert.ok(panel.includes('id="tabQueue"'));
  assert.ok(panel.includes('id="quickQueueBox"'));
  assert.ok(panel.includes('[hidden] { display: none !important; }'));
  // Verify inline script parses cleanly
  const m = panel.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(m && m[1]);
  assert.doesNotThrow(() => new Function(m[1]));
});
