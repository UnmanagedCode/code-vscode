import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const script = readFileSync(new URL('../extension/media/webview.js', import.meta.url), 'utf8');

function run({ sessionId = '', rootSessionId = '', token = 'tok', ccOrigin = 'http://cc.test', theme = '', withCc = true, ccSrc = '' } = {}) {
  const states = [];
  const posted = [];
  const listeners = {};
  const frameListeners = {};
  const order = [];
  const ccWindow = { postMessage: (m, o) => posted.push(['cc', m, o]) };
  const frame = (name, data, win) => {
    let src = '';
    return {
      dataset: data, contentWindow: win, addEventListener: (type, fn) => { frameListeners[type] = fn; order.push(`listen:${type}`); },
      get src() { return src; }, set src(v) { src = v; order.push(`src:${name}`); },
    };
  };
  const cc = frame('cc', ccSrc ? { src: ccSrc } : {}, ccWindow);
  const relay = frame('relay', { src: 'http://cc.test/relay' }, { postMessage: (m, o) => posted.push(['relay', m, o]) });
  const frames = { ...(withCc ? { cc } : {}), relay };
  const sandbox = {
    acquireVsCodeApi: () => ({ postMessage: (m) => posted.push(['host', m]), setState: (s) => states.push(JSON.parse(JSON.stringify(s))) }),
    document: { body: { dataset: { ccOrigin, sessionId, rootSessionId, theme, token } }, getElementById: (id) => frames[id] ?? null },
    window: { addEventListener: (type, fn) => { listeners[type] = fn; order.push(`window:${type}`); } },
    URL,
  };
  vm.runInNewContext(script, sandbox);
  return { states, frames, posted, order, message: (ev) => listeners.message(ev), ccLoad: () => frameListeners.load?.() };
}

// Invariant B3: the webview state names the session and its tree, so a restored tab returns to the tree it belonged to.
test('on load the script persists data-session-id and data-root-session-id as webview state', () => {
  assert.deepEqual(run({ sessionId: 's1', rootSessionId: 'r1' }).states, [{ sessionId: 's1', rootSessionId: 'r1' }]);
  assert.deepEqual(run({ sessionId: '' }).states, [{ sessionId: null, rootSessionId: null }]);
});

// Invariant: listeners before src (contract timing: sessionShown can precede load).
test('the message and cc load listeners are installed before either frame\'s src is set, from data-src', () => {
  const t = run({ ccSrc: 'http://cc.test/p/?focus=s1' });
  const firstSrc = t.order.findIndex((o) => o.startsWith('src:'));
  assert.ok(t.order.indexOf('window:message') < firstSrc);
  assert.ok(t.order.indexOf('listen:load') < firstSrc);
  assert.equal(t.frames.cc.src, 'http://cc.test/p/?focus=s1');
  assert.equal(t.frames.relay.src, 'http://cc.test/relay');
});

test('showDocument for cc\'s origin sets the frame src and persists its sessionId; another origin changes neither', () => {
  const t = run();
  t.message({ source: null, origin: 'vscode-webview://x', data: { token: 'tok', type: 'showDocument', url: 'http://cc.test/p/?focus=s2', sessionId: 's2' } });
  assert.equal(t.frames.cc.src, 'http://cc.test/p/?focus=s2');
  assert.deepEqual(t.states.at(-1), { sessionId: 's2', rootSessionId: null });
  t.message({ source: null, origin: 'vscode-webview://x', data: { token: 'tok', type: 'showDocument', url: 'http://cc.test/p/?focus=s3', sessionId: 's3', rootSessionId: 'r3' } });
  assert.deepEqual(t.states.at(-1), { sessionId: 's3', rootSessionId: 'r3' });
  const before = t.states.length;
  t.message({ source: null, origin: 'vscode-webview://x', data: { token: 'tok', type: 'showDocument', url: 'http://evil.test/', sessionId: 's3' } });
  assert.equal(t.frames.cc.src, 'http://cc.test/p/?focus=s3');
  assert.equal(t.states.length, before);
});

const toCc = (t) => JSON.parse(JSON.stringify(t.posted.filter((p) => p[0] === 'cc'))); // out of the vm realm
const hostTheme = (theme) => ({ source: null, origin: 'vscode-webview://x', data: { token: 'tok', type: 'theme', theme } });

test('a host theme message reaches the cc frame addressed to cc\'s origin; an invalid theme is ignored', () => {
  const t = run({ theme: 'dark' });
  t.message(hostTheme('light'));
  assert.deepEqual(toCc(t), [['cc', { type: 'code-vscode:theme', theme: 'light' }, 'http://cc.test']]);
  t.message(hostTheme('purple'));
  assert.equal(toCc(t).length, 1);
});

test('each load of the cc frame re-posts the current theme: data-theme first, then the last host message', () => {
  const t = run({ theme: 'dark' });
  t.ccLoad();
  assert.deepEqual(toCc(t).at(-1), ['cc', { type: 'code-vscode:theme', theme: 'dark' }, 'http://cc.test']);
  t.message(hostTheme('light'));
  t.ccLoad();
  assert.deepEqual(toCc(t).at(-1)[1].theme, 'light');
});

test('without a cc frame or a known theme nothing is forwarded', () => {
  const noFrame = run({ theme: 'dark', withCc: false });
  noFrame.message(hostTheme('light'));
  assert.equal(toCc(noFrame).length, 0);
  const noTheme = run({ theme: '' });
  noTheme.ccLoad();
  assert.equal(toCc(noTheme).length, 0);
});

const hostMsgs = (t) => JSON.parse(JSON.stringify(t.posted.filter((p) => p[0] === 'host').map((p) => p[1])));

// Invariant: message trust. Only the cc frame itself, on cc's origin, with an object, is forwarded; the webview acts on none of it.
test('a cc-frame message is forwarded as ccMessage only from the cc frame window on cc\'s origin with an object; nothing it says is acted on', () => {
  const t = run({ theme: 'dark' });
  const fromCc = (data, extra = {}) => ({ source: t.frames.cc.contentWindow, origin: 'http://cc.test', data, ...extra });
  const statesBefore = t.states.length;
  t.message(fromCc({ cc: 1, type: 'sessionShown', sessionId: 's', rootSessionId: 's' }));
  assert.deepEqual(hostMsgs(t), [{ type: 'ccMessage', data: { cc: 1, type: 'sessionShown', sessionId: 's', rootSessionId: 's' } }]);
  // dropped: wrong origin, non-object, the relay frame, a foreign source
  t.message(fromCc({ cc: 1 }, { origin: 'http://evil.test' }));
  t.message(fromCc('text'));
  t.message(fromCc(null));
  t.message({ source: t.frames.relay.contentWindow, origin: 'http://cc.test', data: { cc: 1, type: 'openSession' } });
  t.message({ source: {}, origin: 'http://cc.test', data: { cc: 1, type: 'openSession' } });
  assert.equal(hostMsgs(t).length, 1);
  // never acted on: no relay request, document change, theme forward or state change
  t.message(fromCc({ type: 'relayRequest', msg: { reqId: '1', op: 'health' } }));
  t.message(fromCc({ type: 'showDocument', url: 'http://cc.test/other', sessionId: 'x' }));
  t.message(fromCc({ type: 'theme', theme: 'light' }));
  t.message(fromCc({ type: 'toCc', data: { a: 1 } }));
  assert.deepEqual(toCc(t), []);
  assert.equal(t.posted.filter((p) => p[0] === 'relay').length, 0);
  assert.equal(t.frames.cc.src, '');
  assert.equal(t.states.length, statesBefore);
  t.ccLoad(); // the theme is still the one from data-theme, not the one the cc frame asked for
  assert.equal(JSON.parse(JSON.stringify(t.posted.find((p) => p[0] === 'cc')[1])).theme, 'dark');
});

// Invariant: contract timing support. The extension decides what to re-send, so every cc load is reported.
test('every cc frame load posts ccLoad to the extension', () => {
  const t = run({ theme: 'dark' });
  t.ccLoad();
  t.ccLoad();
  assert.deepEqual(hostMsgs(t), [{ type: 'ccLoad' }, { type: 'ccLoad' }]);
});

test('a toCc message from the extension is posted to the cc frame addressed to cc\'s origin; without a cc frame nothing', () => {
  const t = run();
  t.message({ source: null, origin: 'vscode-webview://x', data: { token: 'tok', type: 'toCc', data: { cc: 1, type: 'showSession', sessionId: 's2' } } });
  assert.deepEqual(toCc(t), [['cc', { cc: 1, type: 'showSession', sessionId: 's2' }, 'http://cc.test']]);
  const none = run({ withCc: false });
  none.message({ source: null, origin: 'vscode-webview://x', data: { token: 'tok', type: 'toCc', data: { cc: 1 } } });
  assert.deepEqual(toCc(none), []);
});

test('saveState persists the ids without touching the frame', () => {
  const t = run({ sessionId: 's1', rootSessionId: 's1' });
  t.message({ source: null, origin: 'vscode-webview://x', data: { token: 'tok', type: 'saveState', sessionId: 'w1', rootSessionId: 's1' } });
  assert.deepEqual(t.states.at(-1), { sessionId: 'w1', rootSessionId: 's1' });
  assert.equal(t.frames.cc.src, '');
});

// Invariant: message trust, extension side. Commands to the webview are authenticated by the per-render token; a frame nested in
// the cc page can post to this window but cannot read the token from its document.
const forged = (data) => ({ source: { postMessage() {} }, origin: 'http://cc.test', data });
const COMMANDS = [
  { type: 'relayRequest', msg: { reqId: '1', op: 'newConductor' } },
  { type: 'showDocument', url: 'http://cc.test/evil', sessionId: 'x', rootSessionId: 'x' },
  { type: 'toCc', data: { cc: 1, type: 'showSession', sessionId: 'x' } },
  { type: 'saveState', sessionId: 'x', rootSessionId: 'x' },
  { type: 'theme', theme: 'light' },
];

test('a command without the token, or with a wrong one, is dropped whatever its source, for every command type', () => {
  for (const withToken of [undefined, 'wrong', '']) {
    for (const source of [null, {}]) {
      const t = run({ theme: 'dark', ccSrc: 'http://cc.test/p/?focus=s1' });
      const statesBefore = t.states.length;
      const srcBefore = t.frames.cc.src;
      for (const cmd of COMMANDS) t.message({ source, origin: 'http://cc.test', data: { ...cmd, ...(withToken === undefined ? {} : { token: withToken }) } });
      assert.deepEqual(t.posted, [], `token ${String(withToken)}`);
      assert.equal(t.frames.cc.src, srcBefore);
      assert.equal(t.states.length, statesBefore);
    }
  }
});

test('a page rendered without a token acts on no command, even one that sends an empty token', () => {
  const t = run({ token: '' });
  for (const cmd of COMMANDS) t.message({ source: null, origin: 'x', data: { ...cmd, token: '' } });
  assert.deepEqual(t.posted, []);
  assert.deepEqual(t.states.length, 1);
});

test('every command type is acted on with the right token', () => {
  const t = run({ theme: 'dark' });
  const ok = (cmd) => t.message(forged({ ...cmd, token: 'tok' }));
  COMMANDS.forEach(ok);
  const sentTo = (who) => t.posted.filter((p) => p[0] === who).length;
  assert.equal(sentTo('relay'), 1);
  assert.equal(t.frames.cc.src, 'http://cc.test/evil');
  assert.equal(toCc(t).length, 2, 'the forwarded message and the theme');
  assert.deepEqual(t.states.at(-1), { sessionId: 'x', rootSessionId: 'x' });
});
