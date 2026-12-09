import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createFakeVscode, settle } from './fakes/vscode.mjs';
const require = createRequire(import.meta.url);
const { createSidebar, VIEW_ID } = require('../extension/src/sidebar.js');

const SIDEBAR_URL = 'http://127.0.0.1:50000/plugins/code-vscode/?view=sidebar&lenses=conductors&themeToggle=0&theme=dark';

function setup({ endpointsFail = false } = {}) {
  const fake = createFakeVscode();
  const opened = [];
  let lookups = 0;
  const sidebar = createSidebar({
    vscode: fake.vscode, extensionUri: 'ext', randomBytes: () => ({ toString: () => 'n' }),
    getTheme: () => 'dark',
    endpoints: async () => {
      lookups += 1;
      if (endpointsFail) throw new Error('bad url');
      return { serverUrl: 'http://127.0.0.1:8787', ccOrigin: 'http://127.0.0.1:50000', relayUrl: 'http://127.0.0.1:50000/plugins/code-vscode/relay', sidebarUrl: SIDEBAR_URL };
    },
    onOpenSession: (r) => opened.push(r),
    relayTimeoutMs: 50,
  });
  const resolve = (opts) => { const view = fake.makeWebviewView(opts); sidebar.provider.resolveWebviewView(view); return view; };
  return { fake, sidebar, opened, resolve, lookups: () => lookups };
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
