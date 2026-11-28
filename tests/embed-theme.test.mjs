import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installThemeShim, themeScript, THEME_STORAGE_KEY, THEME_MESSAGE_TYPE } from '../plugin/embedTheme.mjs';

// A fresh Storage class per window, so patching its prototype never leaks between tests.
function fakeWindow(search) {
  class Storage {
    constructor(data = {}) { this.data = data; this.writes = []; }
    getItem(k) { return k in this.data ? this.data[k] : null; }
    setItem(k, v) { this.writes.push(['set', k, v]); this.data[k] = v; }
    removeItem(k) { this.writes.push(['remove', k]); delete this.data[k]; }
  }
  // Like a real Storage (measured in Chromium), `localStorage.getItem = fn` both shadows the method and stores a "getItem"
  // item, so the `set` trap records it as a write. `Object.defineProperty(localStorage, 'getItem', ...)` shadows without
  // writing; the trap rejects it anyway (the call throws), because an instance patch is forbidden regardless of writes.
  const storage = (data) => {
    const raw = new Storage(data);
    const record = (p, v) => { raw.writes.push(['set', p, v]); raw.data[p] = v; return true; };
    return new Proxy(raw, {
      set: (_t, p, v) => (typeof p === 'string' ? record(p, v) : false),
      defineProperty: () => false,
    });
  };
  const win = new EventTarget();
  const dark = new Set();
  const originalQueries = [];
  Object.assign(win, {
    EventTarget, Event, Storage,
    MediaQueryListEvent: class extends Event { constructor(type, init) { super(type); Object.assign(this, init); } },
    location: { search },
    parent: { id: 'parent' },
    localStorage: storage({ [THEME_STORAGE_KEY]: 'light', other: 'x' }),
    sessionStorage: storage({ [THEME_STORAGE_KEY]: 'sess' }),
    matchMedia(q) { originalQueries.push(q); return { original: true, q }; },
    document: { documentElement: { classList: { toggle: (c, on) => { if (on) dark.add(c); else dark.delete(c); }, contains: (c) => dark.has(c) } } },
  });
  win.originalQueries = originalQueries;
  win.isDark = () => dark.has('dark');
  win.post = (data, { source = win.parent, origin = 'vscode-webview://abc' } = {}) => {
    const ev = new Event('message');
    Object.assign(ev, { data, source, origin });
    win.dispatchEvent(ev);
  };
  return win;
}

const DARK_QUERY = '(prefers-color-scheme: dark)';
const install = (search) => { const win = fakeWindow(search); installThemeShim(win, THEME_STORAGE_KEY, THEME_MESSAGE_TYPE); return win; };
// Nothing may reach either storage: no write call, no instance assignment, the seeded items intact.
const assertNoStorageWrites = (win) => {
  assert.deepEqual(win.localStorage.writes, []);
  assert.deepEqual(win.sessionStorage.writes, []);
  assert.deepEqual(win.localStorage.data, { [THEME_STORAGE_KEY]: 'light', other: 'x' });
  assert.deepEqual(win.sessionStorage.data, { [THEME_STORAGE_KEY]: 'sess' });
};
const msg = (theme) => ({ type: THEME_MESSAGE_TYPE, theme });

test('?theme=dark: first paint is dark and the emulated dark query matches', () => {
  const win = install('?focus=s1&theme=dark');
  assert.equal(win.isDark(), true);
  assert.equal(win.matchMedia(DARK_QUERY).matches, true);
});

test('?theme=light: first paint is light and the emulated dark query does not match', () => {
  const win = install('?theme=light');
  assert.equal(win.isDark(), false);
  assert.equal(win.matchMedia('(prefers-color-scheme:dark)').matches, false);
});

test('other media queries reach the original matchMedia', () => {
  const win = install('?theme=dark');
  assert.equal(win.matchMedia('(min-width: 600px)').original, true);
  assert.equal(win.matchMedia('(prefers-color-scheme: light)').original, true);
  assert.deepEqual(win.originalQueries, ['(min-width: 600px)', '(prefers-color-scheme: light)']);
});

test('the stored choice reads as absent from localStorage only; other keys and sessionStorage read through; nothing is written', () => {
  const win = install('?theme=dark');
  assert.equal(win.localStorage.getItem(THEME_STORAGE_KEY), null);
  assert.equal(win.localStorage.getItem('other'), 'x');
  assert.equal(win.sessionStorage.getItem(THEME_STORAGE_KEY), 'sess');
  assertNoStorageWrites(win);
});

test('a theme message from the parent webview flips the query and fires change once on every kind of listener', () => {
  const win = install('?theme=dark');
  const q = win.matchMedia(DARK_QUERY);
  const events = [];
  q.addEventListener('change', (e) => events.push(['listener', e.matches]));
  q.addListener((e) => events.push(['legacy', e.matches]));
  q.onchange = (e) => events.push(['onchange', e.matches]);
  win.post(msg('light'));
  assert.equal(q.matches, false);
  assert.deepEqual(events, [['listener', false], ['legacy', false], ['onchange', false]]);
  assertNoStorageWrites(win);
});

test('a removed listener is not called', () => {
  const win = install('?theme=dark');
  const q = win.matchMedia(DARK_QUERY);
  let calls = 0;
  const fn = () => { calls += 1; };
  q.addListener(fn);
  q.removeListener(fn);
  win.post(msg('light'));
  assert.equal(calls, 0);
});

test('messages from a wrong origin, wrong source, wrong type, invalid theme or an unchanged theme change nothing', () => {
  const win = install('?theme=dark');
  const q = win.matchMedia(DARK_QUERY);
  let fired = 0;
  q.addEventListener('change', () => { fired += 1; });
  win.post(msg('light'), { origin: 'https://evil.example' });
  win.post(msg('light'), { source: { id: 'other' } });
  win.post({ type: 'something-else', theme: 'light' });
  win.post(msg('purple'));
  win.post(msg('dark'));
  win.post(null);
  assert.equal(fired, 0);
  assert.equal(q.matches, true);
  assertNoStorageWrites(win);
});

test('without ?theme=dark|light nothing is patched', () => {
  for (const search of ['', '?focus=s1', '?theme=blue']) {
    const win = fakeWindow(search);
    const { matchMedia } = win;
    const { getItem } = win.Storage.prototype;
    installThemeShim(win, THEME_STORAGE_KEY, THEME_MESSAGE_TYPE);
    assert.equal(win.matchMedia, matchMedia);
    assert.equal(win.Storage.prototype.getItem, getItem);
    assert.equal(win.localStorage.getItem(THEME_STORAGE_KEY), 'light');
    assert.equal(win.isDark(), false);
  }
});

test('the shipped themeScript() text, run against a window, hides the real key, paints, and obeys the real message type', () => {
  const win = fakeWindow('?theme=dark');
  new Function('window', themeScript())(win); // no module scope: a closure over this file or the module would throw here
  assert.equal(win.isDark(), true);
  assert.equal(win.matchMedia(DARK_QUERY).matches, true);
  assert.equal(win.localStorage.getItem(THEME_STORAGE_KEY), null, 'bound to the storage key, not the message type');
  assert.equal(win.localStorage.getItem('other'), 'x');
  const q = win.matchMedia(DARK_QUERY);
  let fired = 0;
  q.addEventListener('change', () => { fired += 1; });
  win.post({ type: THEME_STORAGE_KEY, theme: 'light' });
  assert.equal(fired, 0, 'the storage key is not the message type');
  win.post(msg('light'));
  assert.equal(fired, 1);
  assert.equal(q.matches, false);
  assertNoStorageWrites(win);
});
