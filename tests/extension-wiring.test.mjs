import { test, mock, beforeEach, afterEach } from 'node:test';
import net from 'node:net';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createFakeVscode, fakeUri, settle } from './fakes/vscode.mjs';
const require = createRequire(import.meta.url);
const { activate } = require('../extension/src/extension.js');
const { VIEW_TYPE } = require('../extension/src/view.js');
const { SELECTION_DEBOUNCE_MS } = require('../extension/src/chipSync.js');

// Real extension.js, tabs, tab, view, chipSync, chipWriter, picker, endpoints; only `vscode` is fake.
const live = [{ sessionId: 's1', displayLabel: 'Refactor auth', status: 'idle' }, { sessionId: 's2', displayLabel: 'Fix build', status: 'busy' }];

// Every activation starts a real loopback proxy on first use; each test's subscriptions are disposed so none outlives it.
const contexts = [];
beforeEach(() => mock.timers.enable({ apis: ['setTimeout'] }));
afterEach(async () => {
  mock.timers.reset();
  for (const context of contexts.splice(0)) context.subscriptions.forEach((s) => s.dispose());
  await new Promise((resolve) => setImmediate(resolve));
});

function boot({ extensionKind } = {}) {
  const fake = createFakeVscode({ conductors: live });
  const context = { extension: { extensionKind: extensionKind ?? fake.vscode.ExtensionKind.UI }, extensionUri: 'ext', subscriptions: [], workspaceState: { get: () => undefined, update: async () => {} } };
  contexts.push(context);
  activate(context, fake.vscode);
  const open = () => fake.commands.get('codeConductor.open')();
  const pickSid = (sid) => (items) => items.find((i) => i.sessionId === sid);
  return { fake, context, open, pickSid };
}

const editor = (text = 'foo') => ({
  document: { fileName: '/w/a.ts', languageId: 'typescript', isClosed: false, uri: { scheme: 'file', fsPath: '/w/a.ts', toString: () => 'file:///w/a.ts' }, getText: () => text },
  viewColumn: 1,
  selection: { start: { line: 0, character: 0 }, end: { line: 0, character: text.length } },
});

test('cc: Open → picker → panel: lists through a new tab\'s relay, binds it to the pick, and a second Open picking the same session reveals it', async () => {
  const t = boot();
  assert.deepEqual([...t.fake.commands.keys()], ['codeConductor.open', 'codeConductor.mapWindowToSystem']);
  t.fake.pickScript.push(t.pickSid('s1'));
  await t.open();
  assert.equal(t.fake.panels.length, 1);
  assert.equal(t.fake.requests('listConductors').length, 1);
  const show = t.fake.panels[0].webview.posted.find((m) => m.type === 'showDocument');
  assert.equal(show.sessionId, 's1');
  assert.match(show.url, /focus=s1/);
  assert.equal(t.fake.statusBars[0].text, 'cc: Refactor auth');

  t.fake.pickScript.push(t.pickSid('s1'));
  await t.open();
  assert.equal(t.fake.panels.length, 1);
  assert.equal(t.fake.panels[0].revealed, 1);
});

const connects = (port) => new Promise((resolve) => { const sock = net.connect(port, '127.0.0.1'); sock.on('connect', () => { sock.destroy(); resolve(true); }); sock.on('error', () => resolve(false)); });

test('the tab loads cc through the extension\'s loopback proxy on both sides; only the Workspace side calls asExternalUri, on the proxy URL; disposing the subscriptions closes the proxy', async () => {
  for (const side of ['UI', 'Workspace']) {
    const fake = createFakeVscode({ conductors: live, serverUrl: 'http://127.0.0.1:8787' });
    fake.vscode.env.asExternalUri = async (u) => { fake.externalCalls.push(u); return { toString: () => 'http://tunnel.invalid:5555' }; };
    const context = { extension: { extensionKind: fake.vscode.ExtensionKind[side] }, extensionUri: 'ext', subscriptions: [], workspaceState: { get: () => undefined, update: async () => {} } };
    contexts.push(context);
    activate(context, fake.vscode);
    fake.pickScript.push((items) => items.find((i) => i.sessionId === 's1'));
    await fake.commands.get('codeConductor.open')();
    const show = fake.panels[0].webview.posted.find((m) => m.type === 'showDocument');
    if (side === 'UI') {
      assert.deepEqual(fake.externalCalls, []);
      const proxyUrl = new URL(show.url);
      assert.equal(proxyUrl.hostname, '127.0.0.1');
      assert.notEqual(proxyUrl.port, '8787');
      assert.match(show.url, /\/plugins\/code-vscode\/\?focus=s1/);
      assert.equal(await connects(Number(proxyUrl.port)), true);
      context.subscriptions.forEach((s) => s.dispose());
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(await connects(Number(proxyUrl.port)), false);
    } else {
      assert.ok(fake.externalCalls.length > 0);
      for (const called of fake.externalCalls) assert.match(called, /^http:\/\/127\.0\.0\.1:\d+$/);
      assert.ok(!fake.externalCalls.includes('http://127.0.0.1:8787'));
      assert.ok(show.url.startsWith('http://tunnel.invalid:5555/'), show.url);
    }
  }
});

test('selection change → setChip reaches only the visible tab\'s relay', async () => {
  const t = boot();
  t.fake.pickScript.push(t.pickSid('s1'));
  await t.open();
  t.fake.pickScript.push(t.pickSid('s2'));
  await t.open();
  assert.equal(t.fake.panels.length, 2);
  t.fake.panels[1].setVisible(false);
  const before = t.fake.requests('setChip').length;
  t.fake.fireSelection(editor('foo'));
  mock.timers.tick(SELECTION_DEBOUNCE_MS);
  await settle();
  const writes = t.fake.requests('setChip').slice(before);
  assert.deepEqual(writes.map((m) => m.sid), ['s1']);
  assert.match(writes[0].title, /a\.ts/);
  assert.match(writes[0].data, /foo$/);
});

test('the serializer registered for VIEW_TYPE restores two panels bound to their own sessions', async () => {
  const t = boot();
  const serializer = t.fake.serializers.get(VIEW_TYPE);
  assert.ok(serializer);
  const p1 = t.fake.makePanel();
  const p2 = t.fake.makePanel();
  await serializer.deserializeWebviewPanel(p1, { sessionId: 's1' });
  await serializer.deserializeWebviewPanel(p2, { sessionId: 's2' });
  await settle();
  assert.deepEqual([p1.title, p2.title], ['cc: Refactor auth', 'cc: Fix build']);
  assert.match(p1.webview.html, /focus=s1/);
  assert.match(p2.webview.html, /focus=s2/);
});

async function openTwoTabs(t) {
  t.fake.pickScript.push(t.pickSid('s1'));
  await t.open();
  t.fake.pickScript.push(t.pickSid('s2'));
  await t.open();
}
const produce = async (t, ed) => { t.fake.fireSelection(ed); mock.timers.tick(SELECTION_DEBOUNCE_MS); await settle(); };
const hideShow = (panel) => { panel.setVisible(false); panel.setVisible(true); };

test('switching to a hidden cc tab catches it up with the chip from a still-visible editor, once', async () => {
  const t = boot();
  await openTwoTabs(t);
  const ed = editor('foo');
  t.fake.panels[0].setVisible(false);
  t.fake.vscode.window.visibleTextEditors = [ed];
  await produce(t, ed);
  const w1 = t.fake.requests('setChip').filter((m) => m.sid === 's2');
  assert.equal(w1.length, 1);
  assert.equal(t.fake.requests('setChip').filter((m) => m.sid === 's1').length, 0);
  t.fake.panels[0].setVisible(true);
  await settle();
  const s1 = t.fake.requests('setChip').filter((m) => m.sid === 's1');
  assert.equal(s1.length, 1);
  assert.deepEqual([s1[0].title, s1[0].data], [w1[0].title, w1[0].data]);
  hideShow(t.fake.panels[0]);
  await settle();
  assert.equal(t.fake.requests('setChip').filter((m) => m.sid === 's1').length, 1);
});

test('a switch writes nothing when the source editor is no longer visible', async () => {
  const t = boot();
  await openTwoTabs(t);
  const ed = editor('foo');
  t.fake.panels[0].setVisible(false);
  t.fake.vscode.window.visibleTextEditors = [ed];
  await produce(t, ed);
  t.fake.vscode.window.visibleTextEditors = [];
  t.fake.panels[0].setVisible(true);
  await settle();
  assert.equal(t.fake.requests('setChip').filter((m) => m.sid === 's1').length, 0);
  t.fake.vscode.window.visibleTextEditors = [{ ...ed }];
  hideShow(t.fake.panels[0]);
  await settle();
  assert.equal(t.fake.requests('setChip').filter((m) => m.sid === 's1').length, 0);
});

test('a cc tab in the source editor\'s own group gets nothing when shown', async () => {
  const t = boot();
  await openTwoTabs(t);
  const ed = editor('foo');
  t.fake.panels[0].setVisible(false);
  t.fake.vscode.window.visibleTextEditors = [ed];
  await produce(t, ed);
  t.fake.panels[0].viewColumn = 1;
  t.fake.panels[0].setVisible(true);
  await settle();
  assert.equal(t.fake.requests('setChip').filter((m) => m.sid === 's1').length, 0);
});

test('a chip the visible tab already received is not rewritten on a switch', async () => {
  const t = boot();
  await openTwoTabs(t);
  const ed = editor('foo');
  t.fake.vscode.window.visibleTextEditors = [ed];
  await produce(t, ed);
  assert.equal(t.fake.requests('setChip').filter((m) => m.sid === 's1').length, 1);
  assert.equal(t.fake.requests('setChip').filter((m) => m.sid === 's2').length, 1);
  hideShow(t.fake.panels[0]);
  await settle();
  assert.equal(t.fake.requests('setChip').filter((m) => m.sid === 's2').length, 1);
  assert.equal(t.fake.requests('setChip').filter((m) => m.sid === 's1').length, 1);
});

// Invariants B2/B6 end to end: the registered side bar view opens a tab on openSession and is told the active session.
test('the side bar view is registered retained; its openSession opens a tab, and activating a tab posts activeSession to the view', async () => {
  const t = boot();
  const { provider, options } = t.fake.viewProviders.get('codeConductor.sidebar');
  assert.equal(options.webviewOptions.retainContextWhenHidden, true);
  const view = t.fake.makeWebviewView();
  provider.resolveWebviewView(view);
  await settle();
  assert.match(view.webview.html, /view=sidebar/);
  view.webview.ccLoad();
  assert.deepEqual(view.webview.toCc(), [{ cc: 1, type: 'activeSession', sessionId: null }]);

  view.webview.ccMessage({ cc: 1, type: 'openSession', sessionId: 'w1', rootSessionId: 's1' });
  await settle();
  assert.equal(t.fake.panels.length, 1);
  assert.match(t.fake.panels[0].webview.html, /focus=w1/);
  assert.deepEqual(view.webview.toCc().at(-1), { cc: 1, type: 'activeSession', sessionId: 'w1' });

  t.fake.panels[0].webview.ccMessage({ cc: 1, type: 'sessionShown', sessionId: 's1', rootSessionId: 's1' });
  await settle();
  assert.deepEqual(view.webview.toCc().at(-1), { cc: 1, type: 'activeSession', sessionId: 's1' });
});

// Placement from the editor-title command's arguments: (resourceUri, {groupId}); a webview-panel resource marks a cc tab's button.
test('the command from a cc tab button places by visible cc tabs; a file resource with a groupId or no arguments follows the most recent tab', async () => {
  const run = async (args) => {
    const t = boot();
    t.fake.pickScript.push(t.pickSid('s1'));
    await t.open();
    t.fake.pickScript.push(t.pickSid('s2'));
    await t.open();
    t.fake.panels[0].viewColumn = 1;
    t.fake.panels[1].viewColumn = 3;
    t.fake.panels[1].setVisible(false); // the most recent is hidden
    t.fake.pickScript.push((items) => items.find((i) => i.label === 'New conductor' && !i.sessionId) ?? items.find((i) => i.isNew));
    await t.fake.commands.get('codeConductor.open')(...args);
    return t.fake.panels[2]?.created.show.viewColumn;
  };
  assert.equal(await run([{ scheme: 'webview-panel' }, { groupId: 7 }]), 1);
  assert.equal(await run([{ scheme: 'file' }, { groupId: 7 }]), 3);
  assert.equal(await run([]), 3);
});

// Invariant: end to end through the real activate(): a cc-frame linkOpen in a tab opens the file in an editor and is answered handled.
test('a linkOpen from a tab\'s cc frame opens the file through the real opener and is answered handled through that tab', async () => {
  const t = boot();
  t.fake.addFile('/w/a.ts', 'one\ntwo');
  t.fake.pickScript.push(t.pickSid('s1'));
  await t.open();
  const panel = t.fake.panels[0];
  assert.match(panel.webview.posted.find((m) => m.type === 'showDocument').url, /[?&]hostOpens=file(&|$)/);
  panel.webview.ccMessage({ cc: 1, type: 'linkOpen', reqId: 'link-1', verb: 'open', kind: 'file', label: 'a.ts:2', target: { project: null, worktree: null, system: 'local', remoteId: null, root: null, path: '/w/a.ts', absPath: '/w/a.ts', line: 2, endLine: null, col: null, endCol: null } });
  await settle();
  assert.deepEqual(panel.webview.toCc().filter((m) => m.type === 'linkOpenResult'), [{ cc: 1, type: 'linkOpenResult', reqId: 'link-1', result: 'handled' }]);
  assert.deepEqual(t.fake.shown.map((s) => [s.uri, s.options.selection.start.line]), [['file:///w/a.ts', 1]]);
});

// Invariant: extension.js wires the path map into both directions: incoming links and outgoing chips.
test('with pathMappings set, a linkOpen for the cc path opens the window file and a selection chip carries the cc path', async () => {
  const t = boot();
  t.fake.config.pathMappings = [{ ccPath: '/workspaces/projects', vscodePath: '/home/dev/cc-projects' }];
  t.fake.addFile('/home/dev/cc-projects/a.ts', 'one\ntwo');
  t.fake.pickScript.push(t.pickSid('s1'));
  await t.open();
  const panel = t.fake.panels[0];
  panel.webview.ccMessage({ cc: 1, type: 'linkOpen', reqId: 'link-2', verb: 'open', kind: 'file', label: 'a.ts:2', target: { project: null, worktree: null, system: 'local', remoteId: null, root: null, path: 'a.ts', absPath: '/workspaces/projects/a.ts', line: 2, endLine: null, col: null, endCol: null } });
  await settle();
  assert.deepEqual(panel.webview.toCc().filter((m) => m.type === 'linkOpenResult'), [{ cc: 1, type: 'linkOpenResult', reqId: 'link-2', result: 'handled' }]);
  assert.deepEqual(t.fake.shown.map((s) => s.uri), ['file:///home/dev/cc-projects/a.ts']);

  const ed = editor('foo');
  ed.document.fileName = ed.document.uri.fsPath = '/home/dev/cc-projects/a.ts';
  const before = t.fake.requests('setChip').length;
  t.fake.fireSelection(ed);
  mock.timers.tick(SELECTION_DEBOUNCE_MS);
  await settle();
  assert.match(t.fake.requests('setChip').slice(before)[0].data, /^path: \/workspaces\/projects\/a\.ts\n/);
});

// Invariant: end to end through the real activate(): a remote-System link in an unmapped UI-side Remote window is declined and
// offers a mapping; taking it records this window's authority, and the same link then opens on the remote and is handled.
test('a remote-System linkOpen is declined with an offer; the offer maps the window; the same link then opens on the remote', async () => {
  const t = boot();
  const folder = fakeUri({ scheme: 'vscode-remote', authority: 'attached-container+6363', path: '/app' });
  t.fake.vscode.workspace.workspaceFolders = [{ uri: folder }];
  t.fake.vscode.env.remoteName = 'attached-container';
  t.fake.addFile(folder.with({ path: '/.worktrees/test/review-demo/README.md' }), 'one\ntwo\nthree');
  t.fake.pickScript.push(t.pickSid('s1'));
  await t.open();
  const panel = t.fake.panels[0];
  const link = (reqId) => ({ cc: 1, type: 'linkOpen', reqId, verb: 'open', kind: 'file', label: 'README.md:3', target: { project: 'test', worktree: 'review-demo', system: 'docker', remoteId: 'cc-box', root: '/.worktrees/test/review-demo', path: 'README.md', absPath: '/.worktrees/test/review-demo/README.md', line: 3, endLine: null, col: null, endCol: null } });
  const answers = () => panel.webview.toCc().filter((m) => m.type === 'linkOpenResult').map((m) => [m.reqId, m.result]);

  let accept;
  t.fake.infoScript.push((items) => new Promise((resolve) => { accept = () => resolve(items[0]); }));
  panel.webview.ccMessage(link('link-1'));
  await settle();
  assert.deepEqual(answers(), [['link-1', 'declined']], 'answered before the offer is taken');
  assert.equal(t.fake.notifications.length, 1);
  accept();
  await settle();
  assert.deepEqual(t.fake.configUpdates.map(([k, v, target]) => [k, v, target]), [['systems', [{ system: 'docker', remoteId: 'cc-box', remoteAuthority: 'attached-container+6363' }], t.fake.vscode.ConfigurationTarget.Global]]);

  panel.webview.ccMessage(link('link-2'));
  await settle();
  assert.deepEqual(answers(), [['link-1', 'declined'], ['link-2', 'handled']]);
  assert.deepEqual(t.fake.shown.map((s) => [s.uri, s.options.selection.start.line]), [['vscode-remote://attached-container+6363/.worktrees/test/review-demo/README.md', 2]]);
});

// B3, B4: the palette command asks cc for its Systems through the side bar's relay (revealing the view) and adds the Systems seen.
test('cc: Map This Window to a cc System picks from cc\'s Systems and the Systems seen and records this window', async () => {
  const t = boot();
  t.fake.state.relay = (m) => {
    if (m.op === 'listSystems') return { ok: true, value: [{ id: 'local', label: 'This machine', projects: [] }, { id: 'ssh', projects: [] }] };
    if (m.op === 'listRemotes') return { ok: true, value: { system: m.system, state: 'listed', remoteIds: ['h'] } };
    return null;
  };
  const folder = fakeUri({ scheme: 'vscode-remote', authority: 'ssh-remote+h', path: '/w' });
  t.fake.vscode.workspace.workspaceFolders = [{ uri: folder }];
  t.fake.vscode.env.remoteName = 'ssh-remote';
  t.fake.pickScript.push(t.pickSid('s1'));
  await t.open();
  t.fake.panels[0].webview.ccMessage({ cc: 1, type: 'linkOpen', reqId: 'l1', verb: 'open', kind: 'file', label: 'a', target: { system: 'podman', remoteId: null, absPath: '/w/a.ts', line: null, endLine: null, col: null, endCol: null } });
  await settle();
  t.fake.pickScript.push((items) => items.find((i) => i.label === 'podman/(default)'));
  const mapping = t.fake.commands.get('codeConductor.mapWindowToSystem')();
  for (let i = 0; i < 20 && !t.fake.quickPicks.length; i += 1) await settle();
  await mapping;
  assert.deepEqual(t.fake.executed, [['codeConductor.sidebar.focus']]);
  assert.deepEqual(t.fake.quickPicks.at(-1).items.map((i) => i.label), ['local/(default)', 'ssh/(default)', 'ssh/h', 'podman/(default)']);
  assert.deepEqual(t.fake.config.systems, [{ system: 'podman', remoteId: null, remoteAuthority: 'ssh-remote+h' }]);
});

const sidebarSrc = (view) => new URL(/id="cc" data-src="([^"]*)"/.exec(view.webview.html)[1].replaceAll('&amp;', '&'));
const settleLong = async () => { for (let i = 0; i < 20; i += 1) await settle(); };

// B3, B6, B7: through the real activate(): mapping a local window re-renders the side bar with the Projects lens scoped to its folders.
test('mapping a local window through the palette re-renders the side bar with both lenses and its folders as the scope; adding a folder is sent in place as projectsScope', async () => {
  const t = boot();
  t.fake.vscode.workspace.workspaceFolders = [{ uri: fakeUri({ path: '/w/a' }) }];
  const view = t.fake.makeWebviewView();
  t.fake.viewProviders.get('codeConductor.sidebar').provider.resolveWebviewView(view);
  await settleLong();
  assert.equal(sidebarSrc(view).searchParams.get('lenses'), 'conductors');
  view.webview.ccLoad();

  t.fake.pickScript.push((items) => items.find((i) => i.label === 'local/(default)'));
  await t.fake.commands.get('codeConductor.mapWindowToSystem')();
  await settleLong();
  assert.deepEqual(t.fake.config.systems, [{ system: 'local', remoteId: null, remoteAuthority: null }]);
  const url = sidebarSrc(view);
  assert.equal(url.searchParams.get('lenses'), 'conductors,projects');
  assert.deepEqual(JSON.parse(url.searchParams.get('projectsScope')), { system: 'local', remoteId: null, paths: ['/w/a'] });
  view.webview.ccLoad();
  assert.deepEqual(view.webview.toCc().filter((m) => m.type === 'projectsScope').at(-1).scope.paths, ['/w/a']);

  const html = view.webview.html;
  t.fake.setFolders([{ uri: fakeUri({ path: '/w/a' }) }, { uri: fakeUri({ path: '/w/b' }) }]);
  await settleLong();
  assert.deepEqual(view.webview.toCc().filter((m) => m.type === 'projectsScope').at(-1), { cc: 1, type: 'projectsScope', scope: { system: 'local', remoteId: null, paths: ['/w/a', '/w/b'] } });
  assert.equal(view.webview.html, html);
});

// B5, B6: the workspace side cannot tell its window, so nothing maps it and the Projects lens is not shown.
test('in a Remote window on the workspace side the side bar keeps the Conductors lens only, whatever is mapped', async () => {
  const t = boot({ extensionKind: 2 });
  t.fake.vscode.env.remoteName = 'ssh-remote';
  t.fake.vscode.workspace.workspaceFolders = [{ uri: fakeUri({ path: '/w' }) }];
  t.fake.config.systems = [{ system: 'local', remoteId: null, remoteAuthority: null }, { system: 'ssh', remoteId: null, remoteAuthority: 'ssh-remote+h' }];
  const view = t.fake.makeWebviewView();
  t.fake.viewProviders.get('codeConductor.sidebar').provider.resolveWebviewView(view);
  await settleLong();
  const url = sidebarSrc(view);
  assert.equal(url.searchParams.get('lenses'), 'conductors');
  assert.equal(url.searchParams.has('projectsScope'), false);
});
