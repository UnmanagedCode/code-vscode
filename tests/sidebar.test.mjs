import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createFakeVscode, settle } from './fakes/vscode.mjs';
const require = createRequire(import.meta.url);
const { createSidebar, VIEW_ID } = require('../extension/src/sidebar.js');

const BASE = 'http://127.0.0.1:50000/plugins/code-vscode/';
// The page URL of a scope, spelled as endpoints.js does it (the same contract builder).
const { sidebarParams } = require('../extension/src/ccContract.js');
const sidebarUrl = (scope) => `${BASE}?${new URLSearchParams({ ...Object.fromEntries(sidebarParams(scope)), theme: 'dark' })}`;
const SCOPE = { system: 'docker', remoteId: 'cc-box', paths: ['/app'] };

function setup({ endpointsFail = false, scope: initial = null, gate = null } = {}) {
  const fake = createFakeVscode();
  // The window scope: `set(next)` changes it and notifies, as windowScope.js does on a change.
  const scope = { value: initial, fns: [], current: () => scope.value, onDidChange: (fn) => { scope.fns.push(fn); return { dispose() { scope.fns = scope.fns.filter((f) => f !== fn); } }; }, set(next) { scope.value = next; scope.fns.forEach((fn) => fn(next)); } };
  const opened = [];
  let lookups = 0;
  const sidebar = createSidebar({
    vscode: fake.vscode, extensionUri: 'ext', randomBytes: () => ({ toString: () => 'n' }),
    getTheme: () => 'dark',
    endpoints: async () => {
      lookups += 1;
      if (gate) await gate();
      if (endpointsFail) throw new Error('bad url');
      return { serverUrl: 'http://127.0.0.1:8787', ccOrigin: 'http://127.0.0.1:50000', relayUrl: 'http://127.0.0.1:50000/plugins/code-vscode/relay', sidebarUrl };
    },
    onOpenSession: (r) => opened.push(r),
    scope,
    relayTimeoutMs: 50,
  });
  const resolve = (opts) => { const view = fake.makeWebviewView(opts); sidebar.provider.resolveWebviewView(view); return view; };
  return { fake, sidebar, opened, resolve, scope, lookups: () => lookups };
}
const shown = (extra = {}) => ({ cc: 1, type: 'openSession', sessionId: 's1', rootSessionId: 's1', ...extra });

test('resolving renders the side bar page with the relay, theme and the view id is the contributed one', async () => {
  const t = setup();
  const view = t.resolve();
  await settle();
  assert.equal(VIEW_ID, 'codeConductor.sidebar');
  assert.match(view.webview.html, /data-src="http:\/\/127\.0\.0\.1:50000\/plugins\/code-vscode\/\?view=sidebar&amp;lenses=conductors&amp;themeToggle=0&amp;theme=dark"/);
  assert.match(view.webview.html, /data-src="http:\/\/127\.0\.0\.1:50000\/plugins\/code-vscode\/relay"/);
  assert.match(view.webview.html, /data-theme="dark"/);
  assert.equal(view.webview.options.enableScripts, true);
});

// Invariant B6 (side bar half): activeSession after every load, current value, null included.
test('every cc load is answered with activeSession for the current session, null too', async () => {
  const t = setup();
  const view = t.resolve();
  await settle();
  view.webview.ccLoad();
  assert.deepEqual(view.webview.toCc(), [{ cc: 1, type: 'activeSession', sessionId: null }]);
  t.sidebar.setActive('s1');
  view.webview.ccLoad();
  assert.deepEqual(view.webview.toCc().slice(1), [{ cc: 1, type: 'activeSession', sessionId: 's1' }, { cc: 1, type: 'activeSession', sessionId: 's1' }]);
});

test('setActive waits for the first load, then posts only changes (null included)', async () => {
  const t = setup();
  const view = t.resolve();
  await settle();
  t.sidebar.setActive('s1');
  assert.deepEqual(view.webview.toCc(), []);
  view.webview.ccLoad();
  assert.equal(view.webview.toCc().length, 1);
  t.sidebar.setActive('s1');
  assert.equal(view.webview.toCc().length, 1);
  t.sidebar.setActive('s2');
  t.sidebar.setActive(null);
  assert.deepEqual(view.webview.toCc().slice(1), [{ cc: 1, type: 'activeSession', sessionId: 's2' }, { cc: 1, type: 'activeSession', sessionId: null }]);
});

// Invariant: message trust. Only openSession from the side bar page is acted on.
test('openSession is handed to the host; sessionShown, openView, wrong version and malformed messages are ignored', async () => {
  const t = setup();
  const view = t.resolve();
  await settle();
  view.webview.ccMessage(shown({ sessionId: 'w1', rootSessionId: 's1', extra: 1 }));
  assert.deepEqual(t.opened, [{ type: 'openSession', sessionId: 'w1', rootSessionId: 's1' }]);
  for (const bad of [shown({ type: 'sessionShown' }), shown({ type: 'openView' }), shown({ cc: 2 }), shown({ sessionId: 'a b' }), shown({ rootSessionId: undefined }), 'openSession', null]) view.webview.ccMessage(bad);
  assert.equal(t.opened.length, 1);
});

// Invariant: the side bar declares no hostOpens, so a linkOpen from its page is not a request it takes: never answered.
test('a linkOpen from the side bar page is ignored and not answered', async () => {
  const t = setup();
  const view = t.resolve();
  await settle();
  view.webview.ccLoad();
  const before = view.webview.posted.length;
  view.webview.ccMessage({ cc: 1, type: 'linkOpen', reqId: 'link-1', verb: 'open', kind: 'file', label: 'a', target: { absPath: '/a', system: 'local', remoteId: null, line: null, endLine: null, col: null, endCol: null } });
  await settle();
  assert.equal(view.webview.posted.length, before);
  assert.deepEqual(t.opened, []);
});

// Invariant B8: an unreachable cc shows a page with Connect; Connect recovers without a window reload.
test('a relay that never reports ready shows the message page with Connect; Connect reconnects and recovers', async () => {
  const t = setup();
  mock.timers.enable({ apis: ['setTimeout'] });
  let view;
  try {
    view = t.resolve({ auto: false });
    await settle(); // the lookup is done and the relay wait has started
    mock.timers.tick(50);
  } finally { mock.timers.reset(); }
  await settle();
  assert.match(view.webview.html, /id="connect"/);
  assert.match(view.webview.html, /cc is not reachable from the side bar at http:\/\/127\.0\.0\.1:8787/);
  assert.doesNotMatch(view.webview.html, /<iframe/);
  assert.deepEqual(t.fake.messages, []);

  const lookups = t.lookups();
  view.webview.handler({ type: 'connect' });
  await settle();
  assert.equal(t.lookups(), lookups + 1);
  assert.match(view.webview.html, /data-src=".*view=sidebar/);
  view.webview.handler({ type: 'relayReady' });
  await settle();
  assert.doesNotMatch(view.webview.html, /id="connect"/);
});

test('a failing endpoints lookup shows the message page with Connect', async () => {
  const t = setup({ endpointsFail: true });
  const view = t.resolve();
  await settle();
  assert.match(view.webview.html, /bad url/);
  assert.match(view.webview.html, /id="connect"/);
});

test('a colour theme change is posted to the page; after the view is disposed nothing is, and a new resolve starts afresh', async () => {
  const t = setup();
  const view = t.resolve();
  await settle();
  t.fake.fireColorTheme(t.fake.vscode.ColorThemeKind.Light);
  assert.deepEqual(view.webview.posted.filter((m) => m.type === 'theme').map(({ token, ...m }) => m), [{ type: 'theme', theme: 'light' }]);
  t.sidebar.setActive('s1');
  view.dispose();
  const n = view.webview.posted.length;
  t.sidebar.setActive('s2');
  view.webview.ccLoad();
  assert.equal(view.webview.posted.length, n);
  const again = t.resolve();
  await settle();
  assert.match(again.webview.html, /data-src=".*view=sidebar/);
  again.webview.ccLoad();
  assert.deepEqual(again.webview.toCc(), [{ cc: 1, type: 'activeSession', sessionId: 's2' }]);
});

// Invariant: no leaked subscriptions. Each resolved view holds one theme subscription, released when that view goes.
test('disposing a view releases its theme subscription: after dispose and re-resolve only one is live', async () => {
  const t = setup();
  const before = t.fake.colorThemeListeners();
  const first = t.resolve();
  await settle();
  assert.equal(t.fake.colorThemeListeners(), before + 1);
  first.dispose();
  assert.equal(t.fake.colorThemeListeners(), before);
  const second = t.resolve();
  await settle();
  assert.equal(t.fake.colorThemeListeners(), before + 1);
  t.sidebar.dispose();
  assert.equal(t.fake.colorThemeListeners(), before);
  second.dispose();
  assert.equal(t.fake.colorThemeListeners(), before);
});

const projectsScopeMsgs = (view) => view.webview.toCc().filter((m) => m.type === 'projectsScope');
const htmlSrc = (view) => /id="cc" data-src="([^"]*)"/.exec(view.webview.html)?.[1].replaceAll('&amp;', '&');

// B6
test('an unmapped window loads the Conductors lens only; a mapped one loads both lenses with the scope in the URL', async () => {
  const unmapped = setup();
  const a = unmapped.resolve();
  await settle();
  assert.equal(htmlSrc(a), sidebarUrl(null));
  assert.equal(new URL(htmlSrc(a)).searchParams.get('lenses'), 'conductors');

  const mapped = setup({ scope: SCOPE });
  const b = mapped.resolve();
  await settle();
  assert.equal(htmlSrc(b), sidebarUrl(SCOPE));
  const u = new URL(htmlSrc(b));
  assert.equal(u.searchParams.get('lenses'), 'conductors,projects');
  assert.deepEqual(JSON.parse(u.searchParams.get('projectsScope')), SCOPE);
});

// B7
test('every cc load of a page with the Projects lens is answered with activeSession, then projectsScope for the current scope', async () => {
  const t = setup({ scope: SCOPE });
  const view = t.resolve();
  await settle();
  view.webview.ccLoad();
  assert.deepEqual(view.webview.toCc(), [{ cc: 1, type: 'activeSession', sessionId: null }, { cc: 1, type: 'projectsScope', scope: SCOPE }]);
  // A self-reload keeps only the URL's scope; the current one is sent again.
  t.scope.value = { ...SCOPE, paths: ['/app', '/b'] };
  view.webview.ccLoad();
  assert.deepEqual(projectsScopeMsgs(view).at(-1).scope.paths, ['/app', '/b']);
  assert.equal(projectsScopeMsgs(view).length, 2);
});

// B7
test('a page loaded without the Projects lens is never sent a projectsScope', async () => {
  const t = setup();
  const view = t.resolve();
  await settle();
  view.webview.ccLoad();
  assert.deepEqual(projectsScopeMsgs(view), []);
});

// B7
test('a scope change that keeps the lens set is posted in place as projectsScope, with no reload', async () => {
  const t = setup({ scope: SCOPE });
  const view = t.resolve();
  await settle();
  view.webview.ccLoad();
  const html = view.webview.html;
  const lookups = t.lookups();
  const next = { ...SCOPE, paths: ['/app', '/b'] };
  t.scope.set(next);
  await settle();
  assert.deepEqual(projectsScopeMsgs(view).at(-1), { cc: 1, type: 'projectsScope', scope: next });
  assert.equal(view.webview.html, html);
  assert.equal(t.lookups(), lookups);
});

// B6, B7
test('mapping or unmapping the window re-renders the page with the new URL', async () => {
  const t = setup();
  const view = t.resolve();
  await settle();
  view.webview.ccLoad();
  t.scope.set(SCOPE);
  await settle();
  assert.equal(htmlSrc(view), sidebarUrl(SCOPE));
  assert.equal(projectsScopeMsgs(view).length, 0);
  view.webview.ccLoad();
  assert.deepEqual(projectsScopeMsgs(view).map((m) => m.scope), [SCOPE]);
  t.scope.set(null);
  await settle();
  assert.equal(htmlSrc(view), sidebarUrl(null));
  view.webview.ccLoad();
  assert.equal(projectsScopeMsgs(view).length, 1);
});

// B7
test('a scope change before the first load posts nothing; the load sends the current scope', async () => {
  const t = setup({ scope: SCOPE });
  const view = t.resolve();
  await settle();
  t.scope.set({ ...SCOPE, paths: ['/other'] });
  await settle();
  assert.deepEqual(view.webview.toCc(), []);
  view.webview.ccLoad();
  assert.deepEqual(projectsScopeMsgs(view).map((m) => m.scope.paths), [['/other']]);
});

// B3
test('request reveals an unresolved side bar, waits for its relay and forwards the request', async () => {
  const t = setup();
  t.fake.state.relay = (m) => (m.op === 'listSystems' ? { ok: true, value: [{ id: 'local' }] } : null);
  t.fake.vscode.window.registerWebviewViewProvider(VIEW_ID, t.sidebar.provider);
  const answer = await t.sidebar.request({ op: 'listSystems' });
  assert.deepEqual(t.fake.executed, [[`${VIEW_ID}.focus`]]);
  assert.equal(answer.ok, true);
  assert.deepEqual(answer.value, [{ id: 'local' }]);
  assert.equal(t.fake.requests('listSystems').length, 1);
  // Resolved now: no further reveal.
  await t.sidebar.request({ op: 'listSystems' });
  assert.equal(t.fake.executed.length, 1);
});

// B3
test('request answers RELAY_TIMEOUT when the relay never becomes ready, and REQUEST_FAILED when the view never appears', async () => {
  const t = setup();
  mock.timers.enable({ apis: ['setTimeout'] });
  let pending;
  try {
    t.resolve({ auto: false });
    await settle();
    mock.timers.tick(50);
    await settle();
    pending = t.sidebar.request({ op: 'listSystems' });
    await settle();
    mock.timers.tick(50);
  } finally { mock.timers.reset(); }
  const answer = await pending;
  assert.equal(answer.ok, false);
  assert.equal(answer.code, 'RELAY_TIMEOUT');

  const none = setup();
  mock.timers.enable({ apis: ['setTimeout'] });
  let noView;
  try {
    noView = none.sidebar.request({ op: 'listSystems' });
    await settle();
    mock.timers.tick(50);
  } finally { mock.timers.reset(); }
  assert.equal((await noView).code, 'REQUEST_FAILED');
});

// B6, B7
test('a connect superseded by a lens-set flip never loads: only the newer URL is rendered', async () => {
  const releases = [];
  const t = setup({ gate: () => new Promise((resolve) => releases.push(resolve)) });
  const view = t.fake.makeWebviewView();
  const renders = [];
  const d = Object.getOwnPropertyDescriptor(view.webview, 'html');
  Object.defineProperty(view.webview, 'html', { get: d.get, set: (v) => { if (v.includes('id="cc"')) renders.push(v); d.set(v); } });
  t.sidebar.provider.resolveWebviewView(view);
  await settle();
  assert.equal(releases.length, 1);
  t.scope.set(SCOPE); // the lens set flips while the first lookup is still pending
  await settle();
  assert.equal(releases.length, 2);
  releases[1]();
  await settle();
  releases[0](); // the first lookup answers late
  await settle();
  assert.equal(renders.length, 1);
  assert.equal(htmlSrc(view), sidebarUrl(SCOPE));
});

// B7
test('disposing the side bar releases its scope subscription', async () => {
  const t = setup({ scope: SCOPE });
  assert.equal(t.scope.fns.length, 1);
  t.sidebar.dispose();
  assert.equal(t.scope.fns.length, 0);
});
