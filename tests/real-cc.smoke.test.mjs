// Runs against a scratch cc with this plugin enabled:
//   RUN_REAL_CC=1 CC_URL=http://127.0.0.1:<port> npm test
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRelay } from '../plugin/relayCore.mjs';
import { createRequire } from 'node:module';
import http from 'node:http';

const require = createRequire(import.meta.url);
const { shapeChip } = require('../extension/src/chipShape.js');
const { createProxy } = require('../extension/src/proxy.js');
const { FRAME_ANCESTORS_POLICY } = require('../extension/src/proxyHeaders.js');

// With RUN_REAL_CC=1 a missing CC_URL fails (the first test); only an unset RUN_REAL_CC skips.
const skip = process.env.RUN_REAL_CC === '1' ? false : 'set RUN_REAL_CC=1 and CC_URL to run against a scratch cc';
const cc = (process.env.CC_URL ?? '').replace(/\/+$/, '');

// The extension's real proxy in front of the scratch cc; the relay and the framing checks go through it.
let proxy;
let via = '';
before(async () => {
  if (skip || !cc) return;
  proxy = await createProxy({ upstream: new URL(cc).origin, preferredPort: null });
  via = proxy.url;
});
after(async () => { await proxy?.close(); });

/** A request with a Host/Origin of our choosing (fetch forbids setting them); resolves to {status, headers, body}. */
function raw(path, { headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: proxy.port, path, headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, rawHeaders: res.rawHeaders, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end();
  });
}

const policies = (res) => res.rawHeaders.flatMap((v, i) => (i % 2 === 0 && /^content-security-policy$/i.test(v) ? [res.rawHeaders[i + 1]] : []));

function upgradeStatus(origin) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: proxy.port, path: '/ws', agent: false, headers: {
      Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', ...(origin ? { Origin: origin } : {}),
    } });
    req.on('upgrade', (res, socket) => { socket.destroy(); resolve(res.statusCode); });
    req.on('response', (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    req.end();
  });
}

function realRelay() {
  const parent = {};
  const replies = [];
  parent.postMessage = (msg) => replies.push(msg);
  // The relay's URLs are origin-relative; in node they need cc's origin.
  const relay = createRelay({ fetch: (path, init) => fetch(via + path, init), root: '', parent });
  let n = 0;
  return async (op, args = {}) => {
    const reqId = String(++n);
    await relay.onMessage({ source: parent, origin: 'vscode-webview://smoke', data: { reqId, op, ...args } });
    return replies.find((r) => r.reqId === reqId);
  };
}

test('CC_URL names the scratch cc', { skip }, () => {
  assert.ok(process.env.CC_URL, 'CC_URL is not set');
});

test('through the proxy: the plugin document, the relay and cc\'s own page carry our frame-ancestors and no X-Frame-Options', { skip }, async () => {
  const doc = await fetch(`${via}/plugins/code-vscode/?focus=x`);
  assert.equal(doc.status, 200);
  assert.match(await doc.text(), /<head><base href="\/">/);
  const relay = await fetch(`${via}/plugins/code-vscode/relay`);
  assert.equal(relay.status, 200);
  const home = await fetch(`${via}/`);
  assert.equal(home.status, 200);
  for (const res of [doc, relay, home]) {
    assert.equal(res.headers.get('x-frame-options'), null);
    const csp = res.headers.get('content-security-policy');
    assert.ok(csp.includes(FRAME_ANCESTORS_POLICY), csp);
    assert.equal((csp.match(/frame-ancestors/g) ?? []).length, 1, csp);
  }
});

test('through the proxy: cc\'s /ws accepts the proxy\'s own Origin and refuses a foreign one; a foreign Host gets 421', { skip }, async () => {
  assert.equal(await upgradeStatus(via), 101);
  assert.equal(await upgradeStatus('https://evil.example'), 403);
  const refused = await raw('/', { headers: { host: 'rebind.example' } });
  assert.equal(refused.status, 421);
});

test('through the proxy: a response of another enabled plugin has the framing policy too (skipped when none is enabled)', { skip }, async (t) => {
  const list = await (await fetch(`${via}/api/plugins`)).json();
  assert.ok(Array.isArray(list.rows), 'cc\'s /api/plugins answers {rows, notices}');
  const other = list.rows.find((p) => p?.id && p.id !== 'code-vscode' && p.enabled);
  if (!other) { t.skip('no second plugin enabled in the scratch cc'); return; }
  const res = await fetch(`${via}/plugins/${other.id}/`);
  assert.equal(res.status, 200, `the other plugin's own page, not an error page`);
  assert.equal(res.headers.get('x-frame-options'), null);
  assert.ok((res.headers.get('content-security-policy') ?? '').includes(FRAME_ANCESTORS_POLICY));
});

test('the relay starts a conductor, sets and clears its chip', { skip }, async () => {
  const call = realRelay();
  const made = await call('newConductor');
  assert.equal(made.ok, true, JSON.stringify(made));
  const sid = made.value.sessionId;
  assert.ok(sid);

  const set = await call('setChip', { sid, title: 'smoke.ts:1', data: 'path: smoke.ts' });
  assert.equal(set.ok, true, JSON.stringify(set));
  // A path-only file chip, as the extension writes for an empty selection in a file.
  const file = shapeChip({
    fileName: '/work/smoke.ts', path: '/work/smoke.ts', languageId: 'typescript', scheme: 'file', isClosed: false,
    selection: { start: { line: 4, character: 2 }, end: { line: 4, character: 2 } }, text: '',
  });
  assert.equal(file.kind, 'file');
  const setFile = await call('setChip', { sid, title: file.title, data: file.data });
  assert.equal(setFile.ok, true, JSON.stringify(setFile));
  const clear = await call('clearChip', { sid });
  assert.equal(clear.ok, true, JSON.stringify(clear));

  const list = await call('listConductors');
  assert.equal(list.ok, true);
  assert.ok(Array.isArray(list.value));
  for (const row of list.value) assert.deepEqual(Object.keys(row).sort(), ['displayLabel', 'sessionId', 'status']);

  const missing = await call('setChip', { sid: 'no-such-session', title: 't', data: 'd' });
  assert.equal(missing.code, 'SESSION_NOT_LIVE');
  const health = await call('health');
  assert.equal(health.ok, true);
  assert.equal(typeof health.value.uiMode, 'string');
});
