import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createFakeProxies } from './fakes/proxies.mjs';
const require = createRequire(import.meta.url);
const { createTab, RELAY_READY_TIMEOUT_MS } = require('../extension/src/tab.js');
const { endpoints } = require('../extension/src/endpoints.js');

function setup({ theme: initialTheme = 'dark', serverUrl = 'http://127.0.0.1:8787', external = serverUrl, conductors = [], readyFails = false, readyGate = null } = {}) {
  const log = { view: [], messages: [], writer: [], pushes: 0, states: 0, unbound: [] };
  const vscode = {
    window: {
      showErrorMessage: (m) => log.messages.push(['error', m]),
      showWarningMessage: (m) => log.messages.push(['warning', m]),
      showInformationMessage: (m) => log.messages.push(['info', m]),
    },
    env: { asExternalUri: async () => ({ toString: () => external }) },
    Uri: { parse: (s) => s },
    ExtensionKind: { UI: 1, Workspace: 2 },
  };
  const proxies = createFakeProxies();
  const current = { theme: initialTheme };
  let disposed = false;
  const view = {
    isDisposed: () => disposed,
    isVisible: () => true,
    load: (a) => log.view.push(['load', a]),
    showMessage: (t, sid, root) => log.view.push(['message', t, sid, root]),
    setDocument: (u, ids) => log.view.push(['document', u, ids.sessionId, ids.rootSessionId]),
    toCc: (d) => log.view.push(['toCc', d]),
    saveState: (st) => log.view.push(['saveState', st]),
    setTitle: (t) => log.view.push(['title', t]),
    whenReady: (ms) => { log.view.push(['whenReady', ms]); return readyGate ?? (readyFails ? Promise.reject(new Error('timeout')) : Promise.resolve()); },
    request: async (msg) => (msg.op === 'listConductors' ? { ok: true, value: conductors } : { ok: true }),
  };
  const writer = { enable: () => log.writer.push('enable'), disable: () => log.writer.push('disable'), dispose: () => log.writer.push('dispose') };
  const tab = createTab({
    vscode, view, writer,
    endpoints: () => endpoints({ vscode, getServerUrl: () => serverUrl, getTheme: () => current.theme, extensionKind: vscode.ExtensionKind.Workspace, proxies }),
    onState: () => { log.states += 1; },
    onUnbound: (t, sid) => log.unbound.push(sid),
    pushTo: () => { log.pushes += 1; },
  });
  return { tab, log, current, close: () => { disposed = true; } };
}

const live = [{ sessionId: 's1', displayLabel: 'Refactor auth', status: 'idle' }, { sessionId: 's2', displayLabel: 'Fix build', status: 'busy' }];

test('start loads relay and document for the sid, labels from listConductors, enables the writer and pushes', async () => {
  const t = setup({ conductors: live });
  await t.tab.start('s2', 's2');
  const load = t.log.view.find((v) => v[0] === 'load')[1];
  assert.equal(load.documentUrl, 'http://127.0.0.1:8787/plugins/code-vscode/?focus=s2&hostOpens=file&theme=dark');
  assert.equal(load.sessionId, 's2');
  assert.equal(t.tab.sid, 's2');
  assert.deepEqual([t.tab.state.kind, t.tab.label], ['connected', 'Fix build']);
  assert.ok(t.log.writer.includes('enable'));
  assert.equal(t.log.pushes, 1);
});

test('start labels an unlisted session with its sid prefix', async () => {
  const t = setup({ conductors: [] });
  await t.tab.start('abcdef0123456789', 'abcdef0123456789');
  assert.equal(t.tab.label, 'abcdef01');
});

test('a connected tab\'s title carries its label', async () => {
  const t = setup({ conductors: live });
  await t.tab.start('s1', 's1');
  assert.deepEqual(t.log.view.filter((v) => v[0] === 'title').at(-1), ['title', 'cc: Refactor auth']);
});

test('bind uses the already loaded relay: shows the document for the sid and connects with the given label', async () => {
  const t = setup();
  await t.tab.bind('s9', 's9', 'New conductor');
  assert.equal(t.log.view.some((v) => v[0] === 'load'), false);
  assert.deepEqual(t.log.view.find((v) => v[0] === 'document'), ['document', 'http://127.0.0.1:8787/plugins/code-vscode/?focus=s9&hostOpens=file&theme=dark', 's9', 's9']);
  assert.equal(t.tab.state.kind, 'connected');
  assert.equal(t.log.pushes, 1);
});

test('a relay that never reports ready gives RELAY_TIMEOUT naming the URL', async () => {
  const t = setup({ serverUrl: 'http://10.0.0.5:8787', readyFails: true });
  await t.tab.start('s1', 's1');
  const [kind, text] = t.log.messages[0];
  assert.equal(kind, 'error');
  assert.ok(text.includes('http://10.0.0.5:8787'));
  assert.match(text, /proxy/);
  assert.doesNotMatch(text, /mixed content/);
  assert.deepEqual([t.tab.state.kind, t.tab.state.code], ['error', 'RELAY_TIMEOUT']);
  assert.ok(t.log.view.some((v) => v[0] === 'whenReady' && v[1] === RELAY_READY_TIMEOUT_MS));
  assert.equal(t.log.pushes, 0);
});

test('relay URLs are the external origin plus the setting\'s base path, with and without one', async () => {
  const root = setup({ external: 'http://127.0.0.1:50001' });
  await root.tab.start('s1', 's1');
  const l = root.log.view.find((v) => v[0] === 'load')[1];
  assert.deepEqual([l.ccOrigin, l.relayUrl], ['http://127.0.0.1:50001', 'http://127.0.0.1:50001/plugins/code-vscode/relay']);
  const based = setup({ serverUrl: 'http://127.0.0.1:8787/cc', external: 'https://host.example/ignored' });
  await based.tab.start('s1', 's1');
  const b = based.log.view.find((v) => v[0] === 'load')[1];
  assert.deepEqual([b.ccOrigin, b.relayUrl, b.documentUrl], ['https://host.example', 'https://host.example/cc/plugins/code-vscode/relay', 'https://host.example/cc/plugins/code-vscode/?focus=s1&hostOpens=file&theme=dark']);
});

test('SESSION_NOT_LIVE unbinds the tab: writer disabled, ended page shown, sid released, warning names the label', async () => {
  const t = setup({ conductors: live });
  await t.tab.start('s1', 's1');
  await t.tab.onChipResult({ ok: false, code: 'SESSION_NOT_LIVE' });
  assert.equal(t.tab.sid, null);
  assert.equal(t.tab.state.kind, 'ended');
  assert.deepEqual(t.log.unbound, ['s1']);
  assert.equal(t.log.writer.at(-1), 'disable');
  const page = t.log.view.filter((v) => v[0] === 'message').at(-1);
  assert.match(page[1], /Session ended/);
  assert.equal(page[2] ?? null, null);
  assert.match(t.log.messages.at(-1)[1], /Refactor auth/);
  // further results of an ended tab change nothing
  const n = t.log.messages.length;
  await t.tab.onChipResult({ ok: false, code: 'REQUEST_FAILED' });
  assert.equal(t.log.messages.length, n);
});

test('VIEW_ONLY notifies once per state change, prefixed with the label; success returns to connected', async () => {
  const t = setup({ conductors: live });
  await t.tab.start('s1', 's1');
  await t.tab.onChipResult({ ok: false, code: 'VIEW_ONLY' });
  await t.tab.onChipResult({ ok: false, code: 'VIEW_ONLY' });
  assert.equal(t.tab.state.kind, 'view-only');
  assert.equal(t.log.messages.length, 1);
  assert.match(t.log.messages[0][1], /Refactor auth/);
  await t.tab.onChipResult({ ok: true });
  assert.equal(t.tab.state.kind, 'connected');
});

test('a tab closed mid-start abandons its remaining steps', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const t = setup({ conductors: live, readyGate: gate });
  const started = t.tab.start('s1', 's1');
  await new Promise((r) => setImmediate(r));
  t.tab.dispose();
  t.close();
  release();
  await started;
  assert.equal(t.log.writer.includes('enable'), false);
  assert.equal(t.log.pushes, 0);
  assert.notEqual(t.tab.state?.kind, 'connected');
});

test('relay ready while connected pushes; while not connected it does not', async () => {
  const t = setup();
  t.tab.onRelayReady();
  assert.equal(t.log.pushes, 0);
  await t.tab.start('s1', 's1');
  const n = t.log.pushes;
  t.tab.onRelayReady();
  assert.equal(t.log.pushes, n + 1);
});

test('a chip result that arrives after the tab closed notifies nothing and changes no state', async () => {
  const t = setup({ conductors: live });
  await t.tab.start('s1', 's1');
  t.tab.dispose();
  t.close();
  const states = t.log.states;
  const shown = t.log.view.length;
  for (const code of ['REQUEST_FAILED', 'SESSION_NOT_LIVE', 'VIEW_ONLY']) await t.tab.onChipResult({ ok: false, code });
  assert.equal(t.log.messages.length, 0);
  assert.equal(t.log.states, states);
  assert.equal(t.log.view.length, shown);
  assert.equal(t.tab.state.kind, 'connected');
  assert.deepEqual(t.log.unbound, []);
});

test('the document URL carries the theme current at each call: a theme change between start and bind shows in the later URL', async () => {
  const t = setup({ theme: 'light' });
  await t.tab.start('s1', 's1');
  assert.match(t.log.view.find((v) => v[0] === 'load')[1].documentUrl, /&theme=light$/);
  t.current.theme = 'dark';
  await t.tab.bind('s2', 's2', 'x');
  assert.match(t.log.view.find((v) => v[0] === 'document')[1], /&theme=dark$/);
});

const sent = (t) => t.log.view.filter((v) => v[0] === 'toCc').map((v) => v[1]);
const showSession = (sessionId) => ({ cc: 1, type: 'showSession', sessionId });

// Invariants: contract timing (showSession again after every load) and navigate never waits.
test('navigate before the cc frame has loaded is queued and sent on the load; after the load it is sent at once', async () => {
  const t = setup({ conductors: live });
  await t.tab.start('s1', 's1');
  t.tab.navigate('w1');
  assert.deepEqual(sent(t), []);
  t.tab.onCcLoad();
  assert.deepEqual(sent(t), [showSession('w1')]);
  t.tab.navigate('w2');
  assert.deepEqual(sent(t).at(-1), showSession('w2'));
  assert.equal(sent(t).length, 2);
});

test('every cc load re-sends showSession for the session last reported, not the one in the URL', async () => {
  const t = setup({ conductors: live });
  await t.tab.start('s1', 's1');
  t.tab.onCcLoad();
  t.tab.onShown({ sessionId: 'w1', rootSessionId: 's1' });
  t.tab.onCcLoad();
  t.tab.onCcLoad();
  assert.deepEqual(sent(t), [showSession('s1'), showSession('w1'), showSession('w1')]);
});

test('a showSession for an unknown session leaves the tab as it was: no report, and a later navigate works normally', async () => {
  const t = setup({ conductors: live });
  await t.tab.start('s1', 's1');
  t.tab.onCcLoad();
  t.tab.navigate('nope');
  assert.deepEqual([t.tab.sid, t.tab.root], ['s1', 's1']);
  t.tab.navigate('w1');
  assert.deepEqual(sent(t).slice(-2), [showSession('nope'), showSession('w1')]);
  t.tab.onShown({ sessionId: 'w1', rootSessionId: 's1' });
  assert.equal(t.tab.sid, 'w1');
});

test('navigate on an unbound tab does nothing', () => {
  const t = setup();
  t.tab.navigate('w1');
  t.tab.onCcLoad();
  assert.deepEqual(sent(t), []);
});

test('onShown follows the session and persists both ids as the panel state; a new tree relabels the tab with its root', async () => {
  const t = setup({ conductors: live });
  await t.tab.start('s1', 's1');
  t.tab.onShown({ sessionId: 'w1', rootSessionId: 's1' });
  assert.deepEqual([t.tab.sid, t.tab.root, t.tab.label], ['w1', 's1', 'Refactor auth']);
  assert.deepEqual(t.log.view.filter((v) => v[0] === 'saveState').at(-1)[1], { sessionId: 'w1', rootSessionId: 's1' });
  t.tab.onShown({ sessionId: 's2', rootSessionId: 's2' });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual([t.tab.root, t.tab.label], ['s2', 'Fix build']);
  assert.deepEqual(t.log.view.filter((v) => v[0] === 'title').at(-1), ['title', 'cc: Fix build']);
});

// Invariant B3: a failed connect keeps both ids in the panel state so a reload retries.
test('start persists session and tree; a failed connect keeps both in the state of the message page', async () => {
  const t = setup({ readyFails: true });
  await t.tab.start('w1', 'r1');
  assert.equal(t.log.view.find((v) => v[0] === 'load')[1].rootSessionId, 'r1');
  assert.deepEqual(t.log.view.filter((v) => v[0] === 'message').at(-1).slice(1), ['cc is not reachable from the tab.', 'w1', 'r1']);
  assert.deepEqual(t.log.unbound, ['r1']);
});

// Invariant: contract timing across a re-key. A navigation queued for the old tree is not sent into the new one.
test('a report of a different tree before the load drops the queued navigation: the load sends showSession for the reported session', async () => {
  const t = setup({ conductors: live });
  await t.tab.start('s1', 's1');
  t.tab.navigate('w1');
  t.tab.onShown({ sessionId: 's2', rootSessionId: 's2' });
  t.tab.onCcLoad();
  assert.deepEqual(sent(t), [showSession('s2')]);
});

test('a report inside the same tree keeps the queued navigation', async () => {
  const t = setup({ conductors: live });
  await t.tab.start('s1', 's1');
  t.tab.navigate('w1');
  t.tab.onShown({ sessionId: 'w2', rootSessionId: 's1' });
  t.tab.onCcLoad();
  assert.deepEqual(sent(t), [showSession('w1')]);
});
