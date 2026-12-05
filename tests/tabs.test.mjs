import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createFakeVscode, settle } from './fakes/vscode.mjs';
import { createFakeProxies } from './fakes/proxies.mjs';
const require = createRequire(import.meta.url);
const { createTabs } = require('../extension/src/tabs.js');
const { SESSION_KEY, takeLegacySessionId } = require('../extension/src/migrations.js');

const live = [{ sessionId: 's1', displayLabel: 'Refactor auth', status: 'idle' }, { sessionId: 's2', displayLabel: 'Fix build', status: 'busy' }];
const chip = { kind: 'selection', title: 'a.ts:1', data: 'x', seq: 1 };
const chip2 = { kind: 'selection', title: 'a.ts:2', data: 'y', seq: 2 };

// A fake link opener: records each call and answers what `answer` says (a value or a function of the target).
function fakeOpener() {
  const calls = [];
  const opener = { answer: 'handled', calls, open: async (target, column) => { calls.push({ target, column }); return typeof opener.answer === 'function' ? opener.answer(target) : opener.answer; } };
  return opener;
}

function setup({ conductors = live, stored, current = null, relay, serverUrl } = {}) {
  const fake = createFakeVscode({ conductors, relay, serverUrl });
  const store = new Map(stored ? [[SESSION_KEY, stored]] : []);
  const workspaceState = { get: (k) => store.get(k), update: async (k, v) => { if (v === undefined) store.delete(k); else store.set(k, v); } };
  const source = { current, shown: null, columns: [], refresh: () => source.current, latestShown: (c) => { source.columns.push(c); return source.shown; } };
  const opener = fakeOpener();
  const tabs = createTabs({ opener,
    vscode: fake.vscode, extensionUri: 'ext', randomBytes: () => ({ toString: () => 'n' }),
    getServerUrl: () => fake.config.serverUrl, proxies: createFakeProxies(), source, extensionKind: fake.vscode.ExtensionKind.Workspace,
    takeLegacySessionId: () => takeLegacySessionId(workspaceState),
  });
  const pickLabel = (label) => (items) => items.find((i) => i.label === label);
  const pickSid = (sid) => (items) => items.find((i) => i.sessionId === sid);
  const NEW = '$(add) New conductor';
  const writes = (sid) => fake.requests('setChip').filter((m) => !sid || m.sid === sid);
  return { fake, tabs, store, source, opener, pickLabel, pickSid, NEW, writes };
}

async function openTwo(t) {
  t.fake.pickScript.push(t.pickSid('s1'));
  await t.tabs.open();
  t.fake.pickScript.push(t.pickSid('s2'));
  await t.tabs.open();
}

test('picker lists live conductors, then open-but-unlisted tabs, then New conductor; open ones are marked', async () => {
  const t = setup({ conductors: live });
  t.fake.pickScript.push(t.pickLabel(t.NEW));
  await t.tabs.open();
  t.fake.pickScript.push(undefined);
  await t.tabs.open();
  const { items, options } = t.fake.quickPicks[1];
  assert.deepEqual(items.map((i) => i.label), ['Refactor auth', 'Fix build', 'New conductor', t.NEW]);
  assert.deepEqual(items.map((i) => i.description), ['idle', 'busy', 'open', undefined]);
  assert.ok(options.placeHolder);
  t.fake.pickScript.push(t.pickSid('s1'));
  await t.tabs.open(); // s1 opens in a second tab
  t.fake.pickScript.push(undefined);
  await t.tabs.open();
  assert.equal(t.fake.quickPicks[3].items[0].description, 'idle · open');
});

test('picking a session already in a tab reveals it and creates no panel', async () => {
  const t = setup();
  t.fake.pickScript.push(t.pickLabel(t.NEW));
  await t.tabs.open();
  assert.equal(t.fake.panels.length, 1);
  t.fake.pickScript.push((items) => items.find((i) => i.sessionId === 'new-sid'));
  await t.tabs.open();
  assert.equal(t.fake.panels.length, 1);
  assert.equal(t.fake.panels[0].revealed, 1);
});

test('picking an unopened session with a ready tab open creates a new tab bound to it', async () => {
  const t = setup();
  await openTwo(t);
  assert.equal(t.fake.panels.length, 2);
  assert.match(t.fake.panels[1].webview.html, /focus=s2/);
  assert.match(t.fake.panels[1].webview.html, /data-session-id="s2"/);
  assert.equal(t.fake.panels[1].title, 'cc: Fix build');
  assert.equal(t.fake.panels[0].disposed, false);
});

test('with no tab open, the picker runs on a new tab that the pick binds; cancel disposes it', async () => {
  const t = setup();
  t.fake.pickScript.push(t.pickSid('s1'));
  await t.tabs.open();
  assert.equal(t.fake.panels.length, 1);
  assert.equal(t.fake.panels[0].disposed, false);
  assert.ok(t.fake.panels[0].webview.posted.some((m) => m.type === 'showDocument' && m.sessionId === 's1'));

  const u = setup();
  u.fake.pickScript.push(undefined);
  await u.tabs.open();
  assert.equal(u.fake.panels.length, 1);
  assert.equal(u.fake.panels[0].disposed, true);
  assert.equal(u.fake.statusBars[0].text, 'cc: no tab open');
});

test('New conductor starts one through the host relay and binds a tab to it; a failed start disposes a transient host', async () => {
  const t = setup();
  t.fake.pickScript.push(t.pickLabel(t.NEW));
  await t.tabs.open();
  assert.equal(t.fake.requests('newConductor').length, 1);
  assert.ok(t.fake.panels[0].webview.posted.some((m) => m.type === 'showDocument' && m.sessionId === 'new-sid'));
  assert.equal(t.fake.panels[0].title, 'cc: New conductor');

  const u = setup({ relay: (m) => (m.op === 'newConductor' ? { ok: false, code: 'HOST_ERROR', error: 'nope' } : null) });
  u.fake.pickScript.push(u.pickLabel(u.NEW));
  await u.tabs.open();
  assert.equal(u.fake.panels[0].disposed, true);
  assert.equal(u.fake.messages[0][0], 'error');
});

test('a failed list reports an error and disposes a transient host', async () => {
  const t = setup({ relay: (m) => (m.op === 'listConductors' ? { ok: false, code: 'REQUEST_FAILED', error: 'x' } : null) });
  await t.tabs.open();
  assert.equal(t.fake.messages[0][0], 'error');
  assert.equal(t.fake.panels[0].disposed, true);
  assert.equal(t.fake.quickPicks.length, 0);
});

test('a second open while the picker is showing is ignored', async () => {
  const t = setup();
  let release;
  t.fake.pickScript.push(() => new Promise((r) => { release = r; }));
  const first = t.tabs.open();
  await settle();
  await t.tabs.open();
  assert.equal(t.fake.quickPicks.length, 1);
  release(undefined);
  await first;
});

test('a restored panel binds to its state\'s sessionId; a second restored panel for a bound sid is disposed', async () => {
  const t = setup();
  const p1 = t.fake.makePanel();
  const p2 = t.fake.makePanel();
  await t.tabs.serializer.deserializeWebviewPanel(p1, { sessionId: 's1' });
  await t.tabs.serializer.deserializeWebviewPanel(p2, { sessionId: 's1' });
  await settle();
  assert.match(p1.webview.html, /data-session-id="s1"/);
  assert.equal(p1.title, 'cc: Refactor auth');
  assert.equal(p2.disposed, true);
  assert.equal(p1.disposed, false);
});

test('two restored panels bind to their own sessions', async () => {
  const t = setup();
  const p1 = t.fake.makePanel();
  const p2 = t.fake.makePanel();
  await t.tabs.serializer.deserializeWebviewPanel(p1, { sessionId: 's1' });
  await t.tabs.serializer.deserializeWebviewPanel(p2, { sessionId: 's2' });
  await settle();
  assert.deepEqual([p1.title, p2.title], ['cc: Refactor auth', 'cc: Fix build']);
});

test('a restored panel without state adopts the legacy stored id once and deletes the key; the next stateless restore is unbound', async () => {
  const t = setup({ stored: 's1' });
  const p1 = t.fake.makePanel();
  const p2 = t.fake.makePanel();
  await t.tabs.serializer.deserializeWebviewPanel(p1, undefined);
  await settle();
  assert.match(p1.webview.html, /data-session-id="s1"/);
  assert.equal(t.store.has(SESSION_KEY), false);
  await t.tabs.serializer.deserializeWebviewPanel(p2, null);
  await settle();
  assert.doesNotMatch(p2.webview.html, /<iframe/);
  assert.match(p2.webview.html, /id="connect"/);
  assert.equal(p2.disposed, false);
});

test('a chip goes to visible bound tabs only', async () => {
  const t = setup();
  await openTwo(t);
  t.fake.panels[1].setVisible(false);
  t.tabs.onChip(chip);
  await settle();
  assert.deepEqual(t.writes().map((m) => m.sid), ['s1']);
});

test('a forced push (bind, start, relay ready) writes only to a visible tab', async () => {
  const t = setup({ current: chip });
  // restore while hidden: no write from start's push
  const hidden = t.fake.makePanel({ visible: false });
  await t.tabs.serializer.deserializeWebviewPanel(hidden, { sessionId: 's1' });
  await settle();
  assert.equal(t.writes('s1').length, 0);
  // relay ready while hidden: still none
  hidden.webview.handler({ type: 'relayReady' });
  await settle();
  assert.equal(t.writes('s1').length, 0);
  // relay ready while visible: one forced write
  hidden.setVisible(true);
  hidden.webview.handler({ type: 'relayReady' });
  await settle();
  assert.equal(t.writes('s1').length, 1);
  // a restore while visible writes on connect
  const shown = t.fake.makePanel({ visible: true });
  await t.tabs.serializer.deserializeWebviewPanel(shown, { sessionId: 's2' });
  await settle();
  assert.equal(t.writes('s2').length, 1);
  // a bind from the picker onto a visible host writes too
  const u = setup({ current: chip });
  u.fake.pickScript.push(u.pickSid('s1'));
  await u.tabs.open();
  assert.equal(u.writes('s1').length, 1);
});

test('an ended tab receives no chips; its button reruns the picker targeting it and a pick rebinds it', async () => {
  const t = setup({ relay: (m) => (m.op === 'setChip' && m.sid === 's1' ? { ok: false, code: 'SESSION_NOT_LIVE', error: 'gone' } : null) });
  t.fake.pickScript.push(t.pickSid('s1'));
  await t.tabs.open();
  const panel = t.fake.panels[0];
  t.tabs.onChip(chip);
  await settle();
  assert.equal(t.writes('s1').length, 1);
  assert.doesNotMatch(panel.webview.html, /<iframe/);
  assert.match(panel.webview.html, /id="connect"/);
  assert.equal(t.fake.statusBars[0].text, 'cc: session ended');
  t.tabs.onChip(chip);
  await settle();
  assert.equal(t.writes('s1').length, 1);

  t.fake.pickScript.push(t.pickSid('s2'));
  panel.webview.handler({ type: 'connect' });
  await settle();
  assert.equal(t.fake.panels.length, 1, 'rebinds in place');
  assert.ok(panel.webview.posted.some((m) => m.type === 'showDocument' && m.sessionId === 's2'));
  assert.equal(panel.title, 'cc: Fix build');
  t.tabs.onChip(chip);
  await settle();
  assert.equal(t.writes('s2').length, 1);
});

test('cancelling the picker on an ended tab leaves it ended with its button', async () => {
  const t = setup({ relay: (m) => (m.op === 'setChip' ? { ok: false, code: 'SESSION_NOT_LIVE' } : null) });
  t.fake.pickScript.push(t.pickSid('s1'));
  await t.tabs.open();
  t.tabs.onChip(chip);
  await settle();
  t.fake.pickScript.push(undefined);
  t.fake.panels[0].webview.handler({ type: 'connect' });
  await settle();
  assert.equal(t.fake.panels[0].disposed, false);
  assert.match(t.fake.panels[0].webview.html, /id="connect"/);
  assert.doesNotMatch(t.fake.panels[0].webview.html, /<iframe/);
});

test('the status bar follows the last-active tab and reads no tab open when none', async () => {
  const t = setup();
  const bar = t.fake.statusBars[0];
  assert.equal(bar.text, 'cc: no tab open');
  assert.equal(bar.command, 'codeConductor.open');
  await openTwo(t);
  assert.equal(bar.text, 'cc: Fix build');
  t.fake.panels[0].setActive(true);
  assert.equal(bar.text, 'cc: Refactor auth');
  t.fake.panels[0].dispose();
  assert.equal(bar.text, 'cc: Fix build');
  t.fake.panels[1].dispose();
  assert.equal(bar.text, 'cc: no tab open');
});

test('a closed tab releases its session so it can be opened again', async () => {
  const t = setup();
  t.fake.pickScript.push(t.pickSid('s1'));
  await t.tabs.open();
  t.fake.panels[0].dispose();
  t.fake.pickScript.push(t.pickSid('s1'));
  await t.tabs.open();
  assert.equal(t.fake.panels.length, 2);
  assert.equal(t.fake.panels[1].disposed, false);
});

test('a failing endpoints lookup (bad serverUrl) reports the error and disposes the transient host', async () => {
  const t = setup({ serverUrl: 'not a url' });
  await t.tabs.open();
  assert.equal(t.fake.messages[0][0], 'error');
  assert.equal(t.fake.panels.length, 1);
  assert.equal(t.fake.panels[0].disposed, true);
  assert.equal(t.fake.statusBars[0].text, 'cc: no tab open');
  // the picker is free again
  t.fake.config.serverUrl = 'http://127.0.0.1:8787';
  t.fake.pickScript.push(undefined);
  await t.tabs.open();
  assert.equal(t.fake.quickPicks.length, 1);
});

test('a relay reload re-sends a repeat file chip despite the dedupe baseline', async () => {
  const file = { kind: 'file', key: '/a.ts', title: 'a.ts', data: 'path: /a.ts' };
  const t = setup({ current: file });
  t.fake.pickScript.push(t.pickSid('s1'));
  await t.tabs.open();
  assert.equal(t.writes('s1').length, 1);
  t.fake.panels[0].webview.handler({ type: 'relayReady' });
  await settle();
  const writes = t.writes('s1');
  assert.equal(writes.length, 2);
  assert.deepEqual([writes[1].title, writes[1].data], [writes[0].title, writes[0].data]);
});

test('a restored panel whose state has a null sessionId stays unbound and leaves the legacy key', async () => {
  const t = setup({ stored: 's1' });
  const p = t.fake.makePanel();
  await t.tabs.serializer.deserializeWebviewPanel(p, { sessionId: null });
  await settle();
  assert.doesNotMatch(p.webview.html, /<iframe/);
  assert.match(p.webview.html, /id="connect"/);
  assert.equal(t.store.get(SESSION_KEY), 's1');
});

const hideShow = (panel) => { panel.setVisible(false); panel.setVisible(true); };

test('a tab shown again gets the latest chip it missed, once', async () => {
  const t = setup();
  await openTwo(t);
  t.fake.panels[0].setVisible(false);
  t.tabs.onChip(chip);
  await settle();
  assert.deepEqual(t.writes().map((m) => m.sid), ['s2']);
  t.source.shown = chip;
  t.fake.panels[0].setVisible(true);
  await settle();
  assert.equal(t.writes('s1').length, 1);
  assert.deepEqual([t.writes('s1')[0].title, t.writes('s1')[0].data], [chip.title, chip.data]);
  assert.ok(t.source.columns.includes(2));
  hideShow(t.fake.panels[0]);
  await settle();
  assert.equal(t.writes('s1').length, 1);
});

test('a tab shown again gets nothing it already received, so a x stays cleared', async () => {
  const t = setup();
  await openTwo(t);
  t.tabs.onChip(chip);
  await settle();
  assert.equal(t.writes('s2').length, 1);
  t.source.shown = chip;
  hideShow(t.fake.panels[1]);
  await settle();
  assert.equal(t.writes('s2').length, 1);
});

test('a selection produced while the tab was hidden is caught up after an earlier one it had', async () => {
  const t = setup();
  await openTwo(t);
  t.tabs.onChip(chip);
  t.fake.panels[1].setVisible(false);
  t.tabs.onChip(chip2);
  await settle();
  t.source.shown = chip2;
  t.fake.panels[1].setVisible(true);
  await settle();
  assert.equal(t.writes('s2').at(-1).title, chip2.title);
});

test('a failed catch-up write is retried on the next show', async () => {
  let failed = 0;
  const t = setup({ relay: (m) => (m.op === 'setChip' && m.sid === 's2' && failed++ === 0 ? { ok: false, code: 'REQUEST_FAILED', error: 'x' } : null) });
  await openTwo(t);
  t.fake.panels[1].setVisible(false);
  t.tabs.onChip(chip);
  await settle();
  t.source.shown = chip;
  t.fake.panels[1].setVisible(true);
  await settle();
  hideShow(t.fake.panels[1]);
  await settle();
  assert.equal(t.writes('s2').length, 2);
});

test('only a hidden-to-visible transition catches up; a revived visible tab is written once', async () => {
  const t = setup({ current: chip });
  t.source.shown = chip;
  const p = t.fake.makePanel({ visible: true });
  await t.tabs.serializer.deserializeWebviewPanel(p, { sessionId: 's1' });
  await settle();
  assert.equal(t.writes('s1').length, 1);
  p.setActive(true);
  p.setVisible(true);
  await settle();
  assert.equal(t.writes('s1').length, 1);
  hideShow(p);
  await settle();
  assert.equal(t.writes('s1').length, 1);
});

test('a catch-up file chip respects the tab\'s file dedupe', async () => {
  const file1 = { kind: 'file', key: '/a.ts', title: 'a.ts', data: 'path: /a.ts', seq: 1 };
  const file2 = { ...file1, seq: 2 };
  const t = setup();
  await openTwo(t);
  t.tabs.onChip(file1);
  await settle();
  assert.equal(t.writes('s2').length, 1);
  t.fake.panels[1].setVisible(false);
  t.tabs.onChip(file2);
  t.source.shown = file2;
  t.fake.panels[1].setVisible(true);
  await settle();
  assert.equal(t.writes('s2').length, 1);
});

test('a visible tab whose write failed is retried only by a real hidden-to-visible transition', async () => {
  let failed = 0;
  const t = setup({ relay: (m) => (m.op === 'setChip' && m.sid === 's2' && failed++ === 0 ? { ok: false, code: 'REQUEST_FAILED', error: 'x' } : null) });
  await openTwo(t);
  t.tabs.onChip(chip); // s2's write fails and forgets the seq
  await settle();
  assert.equal(t.writes('s2').length, 1);
  t.source.shown = chip;
  const p = t.fake.panels[1];
  p.setActive(false);
  p.setActive(true);
  p.setVisible(true);
  await settle();
  assert.equal(t.writes('s2').length, 1);
  p.setVisible(false); // hiding alone writes nothing
  await settle();
  assert.equal(t.writes('s2').length, 1);
  hideShow(p);
  await settle();
  assert.equal(t.writes('s2').length, 2);
});

const themeMsgs = (panel) => panel.webview.posted.filter((m) => m.type === 'theme').map(({ token, ...m }) => m);

test('a color theme change tells every tab: visible, hidden and unbound; high contrast maps to its light or dark', async () => {
  const t = setup();
  await openTwo(t);
  t.fake.panels[1].setVisible(false);
  const unbound = t.fake.makePanel({ auto: false });
  await t.tabs.serializer.deserializeWebviewPanel(unbound, { sessionId: null });
  const K = t.fake.vscode.ColorThemeKind;

  t.fake.fireColorTheme(K.HighContrastLight);
  for (const p of [t.fake.panels[0], t.fake.panels[1], unbound]) assert.deepEqual(themeMsgs(p), [{ type: 'theme', theme: 'light' }]);

  t.fake.fireColorTheme(K.HighContrast);
  for (const p of [t.fake.panels[0], t.fake.panels[1], unbound]) assert.deepEqual(themeMsgs(p).at(-1), { type: 'theme', theme: 'dark' });
});

test('a tab opened after a theme change renders the current theme in its document URL and body', async () => {
  const t = setup();
  t.fake.fireColorTheme(t.fake.vscode.ColorThemeKind.Light);
  t.fake.pickScript.push(t.pickSid('s1'));
  await t.tabs.open();
  const shown = t.fake.panels[0].webview.posted.find((m) => m.type === 'showDocument');
  assert.match(shown.url, /focus=s1&hostOpens=file&theme=light$/);
  assert.match(t.fake.panels[0].webview.html, /data-theme="light"/);
});

test('after dispose no theme change is posted', async () => {
  const t = setup();
  await openTwo(t);
  t.tabs.dispose();
  t.fake.fireColorTheme(t.fake.vscode.ColorThemeKind.Light);
  assert.deepEqual(themeMsgs(t.fake.panels[0]), []);
});

// ---- one tab per session tree ----

const reportShown = (panel, sessionId, rootSessionId) => panel.webview.ccMessage({ cc: 1, type: 'sessionShown', sessionId, rootSessionId });
const asked = (panel) => panel.webview.toCc();
const showSession = (sessionId) => ({ cc: 1, type: 'showSession', sessionId });
const savedState = (panel) => { const { token, ...m } = panel.webview.posted.filter((m) => m.type === 'saveState').at(-1); return m; };

// Invariant B5: a session opened from the side bar that the list does not know (a pristine conductor) still gets a bound tab.
test('openSession with no tab for the tree opens one on that session, bound to the tree, labelled by its root', async () => {
  const t = setup();
  await t.tabs.openSession({ sessionId: 'w1', rootSessionId: 's1' });
  await settle();
  assert.equal(t.fake.panels.length, 1);
  assert.match(t.fake.panels[0].webview.html, /focus=w1/);
  assert.match(t.fake.panels[0].webview.html, /data-root-session-id="s1"/);
  assert.equal(t.fake.panels[0].title, 'cc: Refactor auth');
  const u = setup({ conductors: [] });
  await u.tabs.openSession({ sessionId: 'pristine-1', rootSessionId: 'pristine-1' });
  await settle();
  assert.equal(u.fake.panels[0].title, 'cc: pristine');
  assert.equal(u.fake.statusBars[0].text, 'cc: pristine');
});

// Invariants B2/B4: the tree's tab is revealed and navigated; no second tab.
test('openSession for a tree whose tab shows another session reveals it and asks it to show the session; the same session only reveals', async () => {
  const t = setup();
  t.fake.pickScript.push(t.pickSid('s1'));
  await t.tabs.open();
  const panel = t.fake.panels[0];
  panel.webview.ccLoad();
  const before = asked(panel).length;
  await t.tabs.openSession({ sessionId: 'w1', rootSessionId: 's1' });
  assert.equal(t.fake.panels.length, 1);
  assert.equal(panel.revealed, 1);
  assert.deepEqual(asked(panel).slice(before), [showSession('w1')]);
  await t.tabs.openSession({ sessionId: 's1', rootSessionId: 's1' });
  assert.equal(panel.revealed, 2);
  assert.equal(asked(panel).length, before + 1);
});

test('two fast openSession requests for one tree make one tab', async () => {
  const t = setup();
  await Promise.all([t.tabs.openSession({ sessionId: 'w1', rootSessionId: 's1' }), t.tabs.openSession({ sessionId: 'w2', rootSessionId: 's1' })]);
  await settle();
  assert.equal(t.fake.panels.length, 1);
  assert.equal(t.fake.panels[0].revealed, 1);
});

// Invariant B2: in-tab navigation moves the tab's session, not its ownership.
test('a report inside the tree moves the tab\'s session and state; the tree stays owned by the tab', async () => {
  const t = setup();
  t.fake.pickScript.push(t.pickSid('s1'));
  await t.tabs.open();
  const panel = t.fake.panels[0];
  reportShown(panel, 'w1', 's1');
  assert.deepEqual(savedState(panel), { type: 'saveState', sessionId: 'w1', rootSessionId: 's1' });
  assert.equal(t.fake.statusBars[0].text, 'cc: Refactor auth');
  assert.equal(t.fake.panels.length, 1);
  panel.webview.ccLoad();
  assert.deepEqual(asked(panel).at(-1), showSession('w1'), 'a cc reload returns to the last reported session');
});

test('malformed reports, wrong types and reports of a tab with no tree change nothing', async () => {
  const t = setup();
  t.fake.pickScript.push(t.pickSid('s1'));
  await t.tabs.open();
  const panel = t.fake.panels[0];
  const posted = panel.webview.posted.length;
  for (const bad of [{ cc: 2, type: 'sessionShown', sessionId: 'w', rootSessionId: 's1' }, { cc: 1, type: 'openSession', sessionId: 'w', rootSessionId: 's1' }, { cc: 1, type: 'sessionShown', sessionId: 'w x', rootSessionId: 's1' }, 'x', null]) panel.webview.ccMessage(bad);
  assert.equal(panel.webview.posted.length, posted);
  const unbound = t.fake.makePanel({ auto: false });
  await t.tabs.serializer.deserializeWebviewPanel(unbound, { sessionId: null });
  reportShown(unbound, 's9', 's9');
  assert.equal(unbound.webview.posted.length, 0);
});

// Invariants B2/B3: one tab per tree even when the report names a tree another tab owns: the existing owner wins.
test('a report naming a tree another tab owns reveals and navigates that owner and disposes the reporting tab', async () => {
  const t = setup();
  await openTwo(t);
  const [a, b] = t.fake.panels;
  a.webview.ccLoad();
  reportShown(b, 'w1', 's1');
  assert.equal(b.disposed, true);
  assert.equal(a.disposed, false);
  assert.equal(a.revealed, 1);
  assert.deepEqual(asked(a).at(-1), showSession('w1'));
  await t.tabs.openSession({ sessionId: 's2', rootSessionId: 's2' });
  assert.equal(t.fake.panels.length, 3, 'the disposed tab\'s tree is free again');
});

test('a report of a new top-level session re-keys the tab: its old tree is free, the chip writer restarts, the new root labels it', async () => {
  const t = setup({ current: chip });
  t.fake.pickScript.push(t.pickSid('s1'));
  await t.tabs.open();
  const panel = t.fake.panels[0];
  assert.equal(t.writes('s1').length, 1);
  reportShown(panel, 's2', 's2');
  await settle();
  assert.equal(t.writes('s2').length, 1, 'the new tree gets the current chip');
  assert.equal(panel.title, 'cc: Fix build');
  assert.deepEqual(savedState(panel), { type: 'saveState', sessionId: 's2', rootSessionId: 's2' });
  await t.tabs.openSession({ sessionId: 's1', rootSessionId: 's1' });
  assert.equal(t.fake.panels.length, 2, 'the old tree has no tab');
  await t.tabs.openSession({ sessionId: 's2', rootSessionId: 's2' });
  assert.equal(t.fake.panels.length, 2, 'the new tree is owned by the re-keyed tab');
});

// Invariant B3: restore.
test('a restored {session, tree} state starts that session bound to the tree; a second panel for the tree is disposed', async () => {
  const t = setup();
  const p1 = t.fake.makePanel();
  const p2 = t.fake.makePanel();
  await t.tabs.serializer.deserializeWebviewPanel(p1, { sessionId: 'w1', rootSessionId: 's1' });
  await t.tabs.serializer.deserializeWebviewPanel(p2, { sessionId: 's1', rootSessionId: 's1' });
  await settle();
  assert.match(p1.webview.html, /focus=w1/);
  assert.match(p1.webview.html, /data-root-session-id="s1"/);
  assert.equal(p1.title, 'cc: Refactor auth');
  assert.equal(p2.disposed, true);
  await t.tabs.openSession({ sessionId: 'w2', rootSessionId: 's1' });
  assert.equal(t.fake.panels.length, 0, 'the restored tab owns the tree');
});

test('a restored pre-upgrade state (session only) is its own tree; a stateless panel takes the legacy session as its own tree', async () => {
  const t = setup({ stored: 's2' });
  const p1 = t.fake.makePanel();
  const p2 = t.fake.makePanel();
  await t.tabs.serializer.deserializeWebviewPanel(p1, { sessionId: 's1' });
  await t.tabs.serializer.deserializeWebviewPanel(p2, undefined);
  await settle();
  assert.match(p1.webview.html, /data-root-session-id="s1"/);
  assert.match(p2.webview.html, /data-session-id="s2"/);
  assert.match(p2.webview.html, /data-root-session-id="s2"/);
  await t.tabs.openSession({ sessionId: 's1', rootSessionId: 's1' });
  await t.tabs.openSession({ sessionId: 's2', rootSessionId: 's2' });
  assert.equal(t.fake.panels.length, 0);
});

// Invariant B4: the picker works by tree.
test('the picker marks a conductor open when its tree has a tab, and picking it reveals and navigates that tab to the conductor', async () => {
  const t = setup();
  await t.tabs.openSession({ sessionId: 'w1', rootSessionId: 's1' });
  await settle();
  const panel = t.fake.panels[0];
  panel.webview.ccLoad();
  t.fake.pickScript.push(t.pickSid('s1'));
  await t.tabs.open();
  assert.equal(t.fake.quickPicks[0].items[0].description, 'idle · open');
  assert.equal(t.fake.panels.length, 1);
  assert.equal(panel.revealed, 1);
  assert.deepEqual(asked(panel).at(-1), showSession('s1'));
});

test('the picker lists an open tree whose root is not listed, once', async () => {
  const t = setup({ conductors: live });
  await t.tabs.openSession({ sessionId: 'h1', rootSessionId: 'h1' });
  await settle();
  t.fake.pickScript.push(undefined);
  await t.tabs.open();
  const items = t.fake.quickPicks[0].items;
  assert.deepEqual(items.filter((i) => i.sessionId === 'h1').map((i) => i.description), ['open']);
});

// Invariant B6: the side bar is told which session the last-active tab shows.
test('the active session follows activation, switching and in-tab navigation of the last-active tab, and is null after the last close', async () => {
  const t = setup();
  const seen = [];
  t.tabs.onActiveSession((sid) => seen.push(sid));
  await openTwo(t);
  await settle();
  assert.deepEqual(seen, ['s1', 's2']);
  t.fake.panels[0].setActive(true);
  await settle();
  assert.equal(seen.at(-1), 's1');
  reportShown(t.fake.panels[0], 'w1', 's1');
  await settle();
  assert.equal(seen.at(-1), 'w1');
  reportShown(t.fake.panels[1], 'w2', 's2'); // not the last-active tab
  await settle();
  assert.equal(seen.at(-1), 'w1');
  t.fake.panels[0].dispose();
  await settle();
  assert.equal(seen.at(-1), 'w2');
  t.fake.panels[1].dispose();
  await settle();
  assert.equal(seen.at(-1), null);
  assert.deepEqual(seen, ['s1', 's2', 's1', 'w1', 'w2', null], 'only changes are reported, and a tab bound as it opens never reports no session');
});

// Invariant B7: chips go only to tabs showing a top-level session, aimed at the tree's root.
test('a chip reaches a tab on a top-level session, targeting its root; none while it shows a worker; navigating back catches up once, not forced', async () => {
  const t = setup();
  t.fake.pickScript.push(t.pickSid('s1'));
  await t.tabs.open();
  const panel = t.fake.panels[0];
  t.tabs.onChip(chip);
  await settle();
  assert.deepEqual(t.writes().map((m) => m.sid), ['s1']);

  reportShown(panel, 'w1', 's1');
  t.tabs.onChip(chip2);
  await settle();
  assert.equal(t.writes().length, 1, 'no chip while the tab shows a worker');

  t.source.shown = chip2;
  reportShown(panel, 's1', 's1');
  await settle();
  assert.deepEqual(t.writes().map((m) => [m.sid, m.title]), [['s1', chip.title], ['s1', chip2.title]]);

  reportShown(panel, 'w1', 's1');
  reportShown(panel, 's1', 's1');
  await settle();
  assert.equal(t.writes().length, 2, 'a chip the tab received is not re-sent');
});

test('catching up on navigating back respects a x: a file chip the tab already has is not re-sent, and a hidden tab gets nothing', async () => {
  const file = { kind: 'file', key: '/a.ts', title: 'a.ts', data: 'path: /a.ts', seq: 1 };
  const t = setup();
  t.fake.pickScript.push(t.pickSid('s1'));
  await t.tabs.open();
  const panel = t.fake.panels[0];
  t.tabs.onChip(file);
  await settle();
  reportShown(panel, 'w1', 's1');
  t.source.shown = { ...file, seq: 2 };
  reportShown(panel, 's1', 's1');
  await settle();
  assert.equal(t.writes().length, 1);

  const other = setup();
  other.fake.pickScript.push(other.pickSid('s1'));
  await other.tabs.open();
  const p = other.fake.panels[0];
  reportShown(p, 'w1', 's1');
  p.setVisible(false);
  other.source.shown = chip;
  reportShown(p, 's1', 's1');
  await settle();
  assert.equal(other.writes().length, 0);
});

test('a worker-session tab is not pushed the current chip when it opens', async () => {
  const t = setup({ current: chip });
  await t.tabs.openSession({ sessionId: 'w1', rootSessionId: 's1' });
  await settle();
  assert.equal(t.writes().length, 0);
});

// Placement: a new tab opens in the group of the most recently active cc tab; beside the active editor when none exists.
const BESIDE = -2;
const withTabs = async (t, columns) => {
  for (const [i, sid] of ['s1', 's2'].slice(0, columns.length).entries()) {
    t.fake.pickScript.push(t.pickSid(sid));
    await t.tabs.open();
    t.fake.panels[i].viewColumn = columns[i];
  }
};
const pickThird = async (t, opts) => {
  t.fake.pickScript.push(t.pickSid('s3'));
  await t.tabs.open(opts);
  return t.fake.panels[2];
};
const three = [...live, { sessionId: 's3', displayLabel: 'Third', status: 'idle' }];

test('placement: a picked unopened tree opens in the column of the most recently active cc tab, following activation', async () => {
  const t = setup({ conductors: three });
  await withTabs(t, [1, 3]);
  t.fake.panels[0].setActive(true); // s1 in column 1 is now the most recent
  const p = await pickThird(t);
  assert.equal(p.created.show.viewColumn, 1);

  const u = setup({ conductors: three });
  await withTabs(u, [1, 3]);
  assert.equal((await pickThird(u)).created.show.viewColumn, 3);
});

test('placement: after closing the most recently active tab the next tab goes to the previously active one, not the newest', async () => {
  const t = setup({ conductors: [...three, { sessionId: 's4', displayLabel: 'Fourth', status: 'idle' }] });
  for (const [i, sid] of ['s1', 's2', 's3'].entries()) { t.fake.pickScript.push(t.pickSid(sid)); await t.tabs.open(); t.fake.panels[i].viewColumn = i + 1; }
  t.fake.panels[0].setActive(true);
  t.fake.panels[1].setActive(true); // order: s2, s1, s3
  t.fake.panels[1].dispose();
  t.fake.pickScript.push(t.pickSid('s4'));
  await t.tabs.open();
  assert.equal(t.fake.panels[3].created.show.viewColumn, 1);
});

test('placement: with no cc tab the picker host and the new tab open beside the active editor', async () => {
  const t = setup();
  t.fake.pickScript.push(t.pickSid('s1'));
  await t.tabs.open();
  assert.equal(t.fake.panels[0].created.show.viewColumn, BESIDE);
  const u = setup();
  await u.tabs.openSession({ sessionId: 's1', rootSessionId: 's1' });
  assert.equal(u.fake.panels[0].created.show.viewColumn, BESIDE);
});

test('placement: a side-bar request opens an unopened tree in the same column, and reveals an open tree in place', async () => {
  const t = setup({ conductors: three });
  await withTabs(t, [1, 3]);
  await t.tabs.openSession({ sessionId: 's3', rootSessionId: 's3' });
  assert.equal(t.fake.panels[2].created.show.viewColumn, 3);
  const before = t.fake.panels.length;
  await t.tabs.openSession({ sessionId: 's1', rootSessionId: 's1' });
  assert.equal(t.fake.panels.length, before);
  assert.equal(t.fake.panels[0].revealed, 1);
  assert.deepEqual(t.fake.panels[0].revealArgs, []);
});

test('placement: from a cc tab button only visible cc tabs count; the palette follows the most recent regardless', async () => {
  const t = setup({ conductors: three });
  await withTabs(t, [1, 3]);
  t.fake.panels[1].setVisible(false); // s2 (column 3) is the most recent but hidden
  assert.equal((await pickThird(t, { fromCcTabButton: true })).created.show.viewColumn, 1);
  const u = setup({ conductors: three });
  await withTabs(u, [1, 3]);
  u.fake.panels[1].setVisible(false);
  assert.equal((await pickThird(u)).created.show.viewColumn, 3);
});

test('placement: the button on a visible unbound cc tab rebinds that tab in place', async () => {
  const t = setup({ relay: (m) => (m.op === 'setChip' ? { ok: false, code: 'SESSION_NOT_LIVE' } : null) });
  t.fake.pickScript.push(t.pickSid('s1'));
  await t.tabs.open();
  t.tabs.onChip(chip);
  await settle(); // s1's tab ended
  t.fake.pickScript.push(t.pickSid('s2'));
  await t.tabs.open({ fromCcTabButton: true });
  assert.equal(t.fake.panels.length, 1);
  assert.ok(t.fake.panels[0].webview.posted.some((m) => m.type === 'showDocument' && m.sessionId === 's2'));
});

// A restored panel whose relay never loads: a cc tab that is never ready, so it is never the picker host.
// Each is disposed after its test: a start with a session waits on a real relay timeout that disposing clears.
const stuckPanels = [];
afterEach(() => { for (const p of stuckPanels.splice(0)) p.dispose(); });
const restoreStuck = async (t, state, opts) => {
  const panel = t.fake.makePanel({ auto: false, ...opts });
  stuckPanels.push(panel);
  t.fake.panels.push(panel);
  await t.tabs.serializer.deserializeWebviewPanel(panel, state);
  await settle();
  return panel;
};

test('placement: a ready host outside the rule\'s group whose session ends during the pick is not bound; the pick opens in the rule\'s group and the host shows its notice', async () => {
  const t = setup({ conductors: three, relay: (m) => (m.op === 'setChip' && m.sid === 's1' ? { ok: false, code: 'SESSION_NOT_LIVE' } : null) });
  t.fake.pickScript.push(t.pickSid('s1'));
  await t.tabs.open();
  const host = t.fake.panels[0];
  host.viewColumn = 1;
  // The most recently active cc tab is in column 3 but not ready, so the picker host is the ready tab in column 1.
  await restoreStuck(t, null, { viewColumn: 3 });
  const count = t.fake.panels.length;
  assert.doesNotMatch(host.webview.html, /id="connect"/);
  let renders = 0;
  const html = Object.getOwnPropertyDescriptor(host.webview, 'html');
  Object.defineProperty(host.webview, 'html', { get: html.get, set(v) { renders += 1; html.set(v); } });

  t.fake.pickScript.push(async (items) => { t.tabs.onChip(chip); await settle(); renders = 0; return t.pickSid('s3')(items); }); // s1 ends during the pick
  await t.tabs.open();

  assert.equal(t.fake.panels.length, count + 1);
  const made = t.fake.panels.at(-1);
  assert.equal(made.created.show.viewColumn, 3);
  assert.match(host.webview.html, /id="connect"/);
  assert.equal(renders, 1, 'the host is given its notice back after the pick');
});

test('placement: a host whose session ends during the pick, already in the rule\'s group, is rebound in place', async () => {
  const t = setup({ conductors: three, relay: (m) => (m.op === 'setChip' && m.sid === 's1' ? { ok: false, code: 'SESSION_NOT_LIVE' } : null) });
  t.fake.pickScript.push(t.pickSid('s1'));
  await t.tabs.open();
  const host = t.fake.panels[0];
  host.viewColumn = 1;
  await restoreStuck(t, null, { viewColumn: 1 }); // most recent, not ready: the rule's group is the host's own
  const count = t.fake.panels.length;
  const shown = () => host.webview.posted.filter((m) => m.type === 'showDocument' && m.sessionId === 's3').length;
  assert.equal(shown(), 0);

  t.fake.pickScript.push(async (items) => { t.tabs.onChip(chip); await settle(); return t.pickSid('s3')(items); });
  await t.tabs.open();

  assert.equal(t.fake.panels.length, count, 'no new tab');
  assert.equal(shown(), 1, 'the host was rebound to the pick');
});

test('placement: Connect on an ended tab rebinds that tab in place even when it is not in the most recent tab\'s group', async () => {
  const t = setup({ conductors: three, relay: (m) => (m.op === 'setChip' && m.sid === 's1' ? { ok: false, code: 'SESSION_NOT_LIVE' } : null) });
  await withTabs(t, [1, 3]); // s1 in column 1 (older), s2 in column 3 (most recent)
  const [ended] = t.fake.panels;
  t.tabs.onChip(chip);
  await settle();
  assert.match(ended.webview.html, /id="connect"/);
  const count = t.fake.panels.length;

  t.fake.pickScript.push(t.pickSid('s3'));
  ended.webview.handler({ type: 'connect' });
  await settle();

  assert.equal(t.fake.panels.length, count, 'no new tab');
  assert.ok(ended.webview.posted.some((m) => m.type === 'showDocument' && m.sessionId === 's3'));
});

test('placement: from a cc tab button the most recent visible tab is the one clicked, however recent a hidden unbound tab is', async () => {
  const t = setup({ conductors: three });
  t.fake.pickScript.push(t.pickSid('s1'));
  await t.tabs.open();
  t.fake.panels[0].viewColumn = 1;
  const hidden = await restoreStuck(t, null, { viewColumn: 3, visible: false }); // unbound, most recent
  const html = hidden.webview.html;
  const posted = hidden.webview.posted.length;
  const count = t.fake.panels.length;

  t.fake.pickScript.push(t.pickSid('s2'));
  await t.tabs.open({ fromCcTabButton: true });

  assert.equal(t.fake.panels.length, count + 1);
  assert.equal(t.fake.panels.at(-1).created.show.viewColumn, 1);
  assert.equal(hidden.webview.html, html, 'the hidden tab is not reloaded or rebound');
  assert.equal(hidden.webview.posted.length, posted);
  assert.equal(hidden.disposed, false);
});

test('placement: a clicked visible tab that is bound but not ready is never made the target: it is not reloaded and the pick opens by the rule', async () => {
  const t = setup({ conductors: three });
  t.fake.pickScript.push(t.pickSid('s2'));
  await t.tabs.open();
  t.fake.panels[0].viewColumn = 3;
  t.fake.panels[0].setVisible(false); // the ready tab is hidden, so the clicked tab is the stuck one
  const stuck = await restoreStuck(t, { sessionId: 's1', rootSessionId: 's1' }, { viewColumn: 1 });
  const html = stuck.webview.html;
  const posted = stuck.webview.posted.length;
  const count = t.fake.panels.length;

  t.fake.pickScript.push(t.pickSid('s3'));
  await t.tabs.open({ fromCcTabButton: true });

  assert.equal(t.fake.panels.length, count + 1);
  assert.equal(t.fake.panels.at(-1).created.show.viewColumn, 1);
  assert.equal(stuck.webview.html, html, 'the bound tab is not reloaded');
  assert.equal(stuck.webview.posted.length, posted);
  assert.equal(stuck.disposed, false);
});

test('the status bar falls back to the most recently active remaining tab on close, not the most recently created', async () => {
  const t = setup({ conductors: three });
  const bar = t.fake.statusBars[0];
  for (const sid of ['s1', 's2', 's3']) { t.fake.pickScript.push(t.pickSid(sid)); await t.tabs.open(); }
  t.fake.panels[0].setActive(true);
  t.fake.panels[1].setActive(true); // order: s2, s1, s3
  t.fake.panels[1].dispose();
  assert.equal(bar.text, 'cc: Refactor auth');
});

const fileTarget = (absPath = '/w/a.ts') => ({ project: null, worktree: null, system: 'local', remoteId: null, root: null, path: absPath, absPath, line: 2, endLine: null, col: null, endCol: null });
const linkOpen = (reqId, absPath) => ({ cc: 1, type: 'linkOpen', reqId, verb: 'open', kind: 'file', label: absPath, target: fileTarget(absPath) });
const results = (panel) => panel.webview.toCc().filter((m) => m.type === 'linkOpenResult');

// Invariant: a tab's linkOpen reaches the opener with that tab's column, and the answer goes back only through that tab, with its reqId.
test('a tab\'s linkOpen is opened beside that tab and answered through that tab with its reqId', async () => {
  const t = setup();
  await openTwo(t);
  const [a, b] = t.fake.panels;
  a.viewColumn = 1; b.viewColumn = 3;
  b.webview.ccMessage(linkOpen('link-7', '/w/b.ts'));
  await settle();
  assert.deepEqual(t.opener.calls.map((c) => [c.target.absPath, c.target.line, c.column]), [['/w/b.ts', 2, 3]]);
  assert.deepEqual(results(b), [{ cc: 1, type: 'linkOpenResult', reqId: 'link-7', result: 'handled' }]);
  assert.deepEqual(results(a), []);
});

// Invariant: a decline is passed on to cc as declined, so cc runs its plugins at once.
test('a declined link is answered declined', async () => {
  const t = setup();
  t.fake.pickScript.push(t.pickSid('s1'));
  await t.tabs.open();
  t.opener.answer = 'declined';
  t.fake.panels[0].webview.ccMessage(linkOpen('link-1', '/w/a.ts'));
  await settle();
  assert.deepEqual(results(t.fake.panels[0]), [{ cc: 1, type: 'linkOpenResult', reqId: 'link-1', result: 'declined' }]);
});

// Invariant: a malformed linkOpen is not a request: the opener is not called and nothing is answered (cc times out to its plugins).
test('a malformed linkOpen is neither opened nor answered', async () => {
  const t = setup();
  t.fake.pickScript.push(t.pickSid('s1'));
  await t.tabs.open();
  const panel = t.fake.panels[0];
  for (const bad of [{ ...linkOpen('link-1', '/a'), cc: 2 }, { ...linkOpen('bad id', '/a') }, { ...linkOpen('link-1', '/a'), kind: 'url' }, { ...linkOpen('link-1', '/a'), target: { ...fileTarget('/a'), absPath: '' } }]) panel.webview.ccMessage(bad);
  await settle();
  assert.deepEqual(t.opener.calls, []);
  assert.deepEqual(results(panel), []);
});
