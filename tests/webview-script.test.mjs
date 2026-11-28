import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const script = readFileSync(new URL('../extension/media/webview.js', import.meta.url), 'utf8');

function run({ sessionId = '', ccOrigin = 'http://cc.test', theme = '', withCc = true } = {}) {
  const states = [];
  const posted = [];
  const listeners = {};
  const frameListeners = {};
  const ccWindow = { postMessage: (m, o) => posted.push(['cc', m, o]) };
  const cc = { src: '', contentWindow: ccWindow, addEventListener: (type, fn) => { frameListeners[type] = fn; } };
  const frames = { ...(withCc ? { cc } : {}), relay: { contentWindow: { postMessage: (m, o) => posted.push(['relay', m, o]) } } };
  const sandbox = {
    acquireVsCodeApi: () => ({ postMessage: (m) => posted.push(['host', m]), setState: (s) => states.push(JSON.parse(JSON.stringify(s))) }),
    document: { body: { dataset: { ccOrigin, sessionId, theme } }, getElementById: (id) => frames[id] ?? null },
    window: { addEventListener: (type, fn) => { listeners[type] = fn; } },
    URL,
  };
  vm.runInNewContext(script, sandbox);
  return { states, frames, posted, message: (ev) => listeners.message(ev), ccLoad: () => frameListeners.load?.() };
}

test('on load the script persists data-session-id as webview state', () => {
  assert.deepEqual(run({ sessionId: 's1' }).states, [{ sessionId: 's1' }]);
  assert.deepEqual(run({ sessionId: '' }).states, [{ sessionId: null }]);
});

test('showDocument for cc\'s origin sets the frame src and persists its sessionId; another origin changes neither', () => {
  const t = run();
  t.message({ source: null, origin: 'vscode-webview://x', data: { type: 'showDocument', url: 'http://cc.test/p/?focus=s2', sessionId: 's2' } });
  assert.equal(t.frames.cc.src, 'http://cc.test/p/?focus=s2');
  assert.deepEqual(t.states.at(-1), { sessionId: 's2' });
  const before = t.states.length;
  t.message({ source: null, origin: 'vscode-webview://x', data: { type: 'showDocument', url: 'http://evil.test/', sessionId: 's3' } });
  assert.equal(t.frames.cc.src, 'http://cc.test/p/?focus=s2');
  assert.equal(t.states.length, before);
});

const toCc = (t) => JSON.parse(JSON.stringify(t.posted.filter((p) => p[0] === 'cc'))); // out of the vm realm
const hostTheme = (theme) => ({ source: null, origin: 'vscode-webview://x', data: { type: 'theme', theme } });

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

test('nothing the cc frame posts is acted on: no relay request, document change or theme forward', () => {
  const t = run({ theme: 'dark' });
  const fromCc = (data) => ({ source: t.frames.cc.contentWindow, origin: 'http://cc.test', data });
  const statesBefore = t.states.length;
  t.message(fromCc({ type: 'relayRequest', msg: { reqId: '1', op: 'health' } }));
  t.message(fromCc({ type: 'showDocument', url: 'http://cc.test/other', sessionId: 'x' }));
  t.message(fromCc({ type: 'theme', theme: 'light' }));
  assert.deepEqual(t.posted, []);
  assert.equal(t.frames.cc.src, '');
  assert.equal(t.states.length, statesBefore);
  t.ccLoad(); // the theme is still the one from data-theme, not the one the cc frame asked for
  assert.equal(JSON.parse(JSON.stringify(t.posted.at(-1)[1])).theme, 'dark');
});
