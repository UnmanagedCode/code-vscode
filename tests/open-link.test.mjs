import { test, mock, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createFakeVscode, fakeUri, settle } from './fakes/vscode.mjs';
const require = createRequire(import.meta.url);
const { createLinkOpener, targetUri, LINK_STAT_DEADLINE_MS } = require('../extension/src/openLink.js');
const { createPathMap } = require('../extension/src/pathMap.js');
const { createSystems } = require('../extension/src/systems.js');

afterEach(() => mock.timers.reset());

const FILE = '/w/p/a.ts';
const TEXT = 'one\ntwo two\nthree\nfour';
const PNG = '\x89PNG\r\n\x1a\n\0\0\0\rIHDR';
const target = (extra = {}) => ({ absPath: FILE, system: 'local', remoteId: null, line: null, endLine: null, col: null, endCol: null, ...extra });

function setup({ folders, editors = [], remoteName, side = 'UI', systems = [] } = {}) {
  const fake = createFakeVscode();
  fake.vscode.workspace.workspaceFolders = folders;
  fake.vscode.window.visibleTextEditors = editors;
  fake.vscode.env.remoteName = remoteName;
  fake.config.systems = systems;
  const opener = createLinkOpener({ vscode: fake.vscode, extensionKind: fake.vscode.ExtensionKind[side], systems: createSystems({ vscode: fake.vscode, extensionKind: fake.vscode.ExtensionKind.UI, relay: async () => ({ ok: false, code: 'X', error: 'x' }) }) });
  return { fake, opener };
}
/** Counts the stats `t` makes (each answers a regular file). */
const countStats = (t) => { const n = { stats: 0 }; t.fake.fsScript.stat = async () => { n.stats += 1; return { type: 1 }; }; return n; };
const range = (sl, sc, el, ec) => ({ start: { line: sl, character: sc }, end: { line: el, character: ec } });
const plain = (r) => ({ start: { ...r.start }, end: { ...r.end } });

// Invariant: a local window (or the workspace-side opt-out, whose folders are file: on the remote) opens the path as a file: URI.
test('targetUri is a file: URI of absPath with no folder or with file: folders', () => {
  for (const folders of [undefined, [], [{ uri: fakeUri({ path: '/w' }) }]]) {
    const fake = createFakeVscode();
    fake.vscode.workspace.workspaceFolders = folders;
    assert.equal(String(targetUri(fake.vscode, target()).uri), `file://${FILE}`);
  }
});

// Invariant: a UI-side Remote window reads the file from its remote, through the remote folder's authority.
test('targetUri in a Remote window is absPath on the remote folder\'s vscode-remote authority', () => {
  const fake = createFakeVscode();
  fake.vscode.workspace.workspaceFolders = [{ uri: fakeUri({ scheme: 'vscode-remote', authority: 'dev-container+abc', path: '/workspaces/x' }) }];
  const { uri } = targetUri(fake.vscode, target());
  assert.equal(uri.scheme, 'vscode-remote');
  assert.equal(uri.authority, 'dev-container+abc');
  assert.equal(uri.path, FILE);
});

// Invariant: a path that is not POSIX-absolute is not guessed onto a remote: the link is declined.
test('targetUri declines a non-POSIX path in a Remote window', () => {
  const fake = createFakeVscode();
  fake.vscode.workspace.workspaceFolders = [{ uri: fakeUri({ scheme: 'vscode-remote', authority: 'ssh-remote+h', path: '/' }) }];
  assert.equal(targetUri(fake.vscode, target({ absPath: 'C:\\w\\a.ts' })).uri, null);
});

// Invariant: an existing file is answered handled and shown at the link's range, focused and centred, beside the cc tab.
test('an existing file is handled and shown with the link\'s range selected and revealed in the centre', async () => {
  const t = setup();
  t.fake.addFile(FILE, TEXT);
  assert.equal(await t.opener.open(target({ line: 2, endLine: 3, col: 2, endCol: 3 }), 1), 'handled');
  await settle();
  assert.equal(t.fake.shown.length, 1);
  const [{ uri, options, revealed }] = t.fake.shown;
  assert.equal(uri, `file://${FILE}`);
  assert.equal(options.viewColumn, t.fake.vscode.ViewColumn.Beside);
  assert.equal(options.preserveFocus, false);
  assert.deepEqual(plain(options.selection), range(1, 1, 2, 3));
  assert.deepEqual(revealed.map((r) => [plain(r.range), r.type]), [[range(1, 1, 2, 3), t.fake.vscode.TextEditorRevealType.InCenterIfOutsideViewport]]);
});

// Invariant: the file goes to a text group other than the cc tab's (fileColumn), never into the tab's own group.
test('the file opens in the first visible text group that is not the cc tab\'s', async () => {
  const t = setup({ editors: [{ viewColumn: 1 }, { viewColumn: 3 }] });
  t.fake.addFile(FILE, TEXT);
  assert.equal(await t.opener.open(target(), 1), 'handled');
  await settle();
  assert.equal(t.fake.shown[0].options.viewColumn, 3);
});

// Invariant: a link without a line opens the file with no selection and no reveal.
test('a link without a line opens the file with no selection', async () => {
  const t = setup();
  t.fake.addFile(FILE, TEXT);
  assert.equal(await t.opener.open(target(), 1), 'handled');
  await settle();
  assert.equal('selection' in t.fake.shown[0].options, false);
  assert.deepEqual(t.fake.shown[0].revealed, []);
});

// Invariant: a missing path or a directory is declined and nothing is opened, so cc's plugins take the link.
test('a missing file or a directory is declined with no open', async () => {
  const t = setup();
  assert.equal(await t.opener.open(target(), 1), 'declined');
  t.fake.addFile(FILE, '', t.fake.vscode.FileType.Directory);
  assert.equal(await t.opener.open(target(), 1), 'declined');
  await settle();
  assert.deepEqual(t.fake.shown, []);
});

// Invariant: a stat slower than LINK_STAT_DEADLINE_MS is declined in time and never opens afterwards (no double open with a plugin).
test('a stat that misses the deadline is declined, and its late success opens nothing', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const t = setup();
  t.fake.addFile(FILE, TEXT);
  let finish;
  t.fake.fsScript.stat = () => new Promise((resolve) => { finish = () => resolve({ type: 1 }); });
  const answer = t.opener.open(target({ line: 1 }), 1);
  await settle();
  mock.timers.tick(LINK_STAT_DEADLINE_MS);
  assert.equal(await answer, 'declined');
  finish();
  await settle();
  assert.deepEqual(t.fake.shown, []);
});

// Invariant: the deadline leaves cc's own wait room to receive the answer (it is below cc's LINK_HOST_TIMEOUT_MS of 2000 ms).
test('the stat deadline is below cc\'s link host timeout', () => {
  assert.ok(LINK_STAT_DEADLINE_MS < 2000);
});

// Invariant: once handled, a failure to open (vscode.open after a rejected openTextDocument, or showTextDocument) is reported to
// the user naming the path; cc is not asked again, and a showTextDocument failure never falls back to vscode.open.
test('an open that fails after handled shows an error naming the path', async () => {
  for (const [breakOpen, opened] of [
    [(t) => { t.fake.fsScript.openFails = 'unreadable'; t.fake.commands.set('vscode.open', async () => { throw new Error('no viewer'); }); }, ['vscode.open']],
    [(t) => { t.fake.vscode.window.showTextDocument = async () => { throw new Error('no editor'); }; }, []],
  ]) {
    const t = setup();
    t.fake.addFile(FILE, TEXT);
    breakOpen(t);
    assert.equal(await t.opener.open(target({ line: 1 }), 1), 'handled');
    await settle();
    assert.deepEqual(t.fake.executed.map(([id]) => id), opened);
    assert.equal(t.fake.messages.length, 1);
    assert.equal(t.fake.messages[0][0], 'error');
    assert.ok(t.fake.messages[0][1].includes(FILE));
  }
});

// Invariant: a range past the end of the file or a line is clamped to the file, never an invalid position.
test('lines past the end clamp to the last line and columns past a line clamp to its end', async () => {
  const t = setup();
  t.fake.addFile(FILE, TEXT);
  await t.opener.open(target({ line: 9, endLine: 12 }), 1);
  await t.opener.open(target({ line: 2, col: 40, endCol: 50 }), 1);
  await t.opener.open(target({ line: 3, endLine: 99 }), 1);
  await settle();
  assert.deepEqual(t.fake.shown.map((s) => plain(s.options.selection)), [range(3, 0, 3, 4), range(1, 7, 1, 7), range(2, 0, 3, 4)]);
});

// Invariant: line ranges are whole lines unless columns narrow them; endCol is inclusive (cc allows endCol = col on one line).
test('a line range selects whole lines; col and endCol narrow it, endCol inclusive', async () => {
  const t = setup();
  t.fake.addFile(FILE, TEXT);
  await t.opener.open(target({ line: 2 }), 1);
  await t.opener.open(target({ line: 1, endLine: 2 }), 1);
  await t.opener.open(target({ line: 2, col: 5 }), 1);
  await t.opener.open(target({ line: 2, col: 5, endCol: 5 }), 1);
  await settle();
  assert.deepEqual(t.fake.shown.map((s) => plain(s.options.selection)), [range(1, 0, 1, 7), range(0, 0, 1, 7), range(1, 4, 1, 7), range(1, 4, 1, 5)]);
});

// Invariant: a UNC path (`\\host\share`, `//host/share`) is never turned into a URI or touched, on any window, so no SMB
// connection (and no NTLM response) leaves the machine.
test('a UNC absPath is declined with no URI, no stat and no open, in local and Remote windows', async () => {
  for (const folders of [undefined, [{ uri: fakeUri({ scheme: 'vscode-remote', authority: 'ssh-remote+h', path: '/' }) }]]) {
    for (const absPath of ['\\\\host\\share\\x.ts', '//host/share/x.ts', '\\\\?\\C:\\x.ts', '//?/C:/x.ts']) {
      const t = setup({ folders });
      let stats = 0;
      t.fake.fsScript.stat = async () => { stats += 1; return { type: 1 }; };
      assert.equal(targetUri(t.fake.vscode, target({ absPath })).uri, null, absPath);
      assert.equal(await t.opener.open(target({ absPath }), 1), 'declined', absPath);
      await settle();
      assert.equal(stats, 0, absPath);
      assert.deepEqual(t.fake.shown, []);
    }
  }
});

// Invariant: only a regular file is handled; devices, FIFOs, sockets (FileType.Unknown) and directories are declined unopened,
// so openTextDocument never hangs on an endless read after cc was told handled.
test('a stat that is not a regular file is declined with no open; a symlinked file is handled', async () => {
  const { File, Directory, SymbolicLink } = createFakeVscode().vscode.FileType;
  for (const [type, want] of [[0, 'declined'], [Directory, 'declined'], [SymbolicLink, 'declined'], [SymbolicLink | Directory, 'declined'], [File | Directory, 'declined'], [File, 'handled'], [File | SymbolicLink, 'handled']]) {
    const t = setup();
    t.fake.addFile(FILE, TEXT);
    t.fake.fsScript.stat = async () => ({ type });
    assert.equal(await t.opener.open(target(), 1), want, `type ${type}`);
    await settle();
    assert.equal(t.fake.shown.length, want === 'handled' ? 1 : 0, `type ${type}`);
  }
});

// Invariant: on the UI side of a Remote window with no vscode-remote folder (no folder, or only non-remote ones), a link never
// reaches the local disk: declined with no URI and no stat, so the local file system is no existence oracle for the remote's paths.
test('UI side, Remote window, no vscode-remote folder: declined with no stat and no open', async () => {
  for (const folders of [undefined, [], [{ uri: fakeUri({ path: '/w' }) }]]) {
    const t = setup({ folders, remoteName: 'ssh-remote', side: 'UI' });
    t.fake.addFile(FILE, TEXT);
    let stats = 0;
    t.fake.fsScript.stat = async () => { stats += 1; return { type: 1 }; };
    assert.equal(targetUri(t.fake.vscode, target(), { extensionKind: t.fake.vscode.ExtensionKind.UI }).uri, null);
    assert.equal(await t.opener.open(target(), 1), 'declined');
    await settle();
    assert.equal(stats, 0);
    assert.deepEqual(t.fake.shown, []);
  }
});

// Invariant: the workspace-side opt-out (extension on the remote, file: folders) still opens links: Uri.file resolves on the
// remote itself, so no boundary is crossed.
test('workspace side, Remote window, file: folders: the file opens through Uri.file', async () => {
  const t = setup({ folders: [{ uri: fakeUri({ path: '/w' }) }], remoteName: 'ssh-remote', side: 'Workspace' });
  t.fake.addFile(FILE, TEXT);
  assert.equal(String(targetUri(t.fake.vscode, target(), { extensionKind: t.fake.vscode.ExtensionKind.Workspace }).uri), `file://${FILE}`);
  assert.equal(await t.opener.open(target({ line: 1 }), 1), 'handled');
  await settle();
  assert.deepEqual(t.fake.shown.map((s) => s.uri), [`file://${FILE}`]);
});

// Invariant: the UI side of a Remote window with a vscode-remote folder keeps reading through that folder's authority.
test('UI side, Remote window with a vscode-remote folder: the file opens on the remote', async () => {
  const remote = fakeUri({ scheme: 'vscode-remote', authority: 'ssh-remote+h', path: '/w' });
  const t = setup({ folders: [{ uri: remote }], remoteName: 'ssh-remote', side: 'UI' });
  t.fake.addFile(remote.with({ path: FILE }), TEXT);
  assert.equal(await t.opener.open(target(), 1), 'handled');
  await settle();
  assert.deepEqual(t.fake.shown.map((s) => s.uri), [`vscode-remote://ssh-remote+h${FILE}`]);
});

const mapped = ({ remoteName, folders } = {}) => {
  const fake = createFakeVscode();
  fake.config.pathMappings = [{ ccPath: '/workspaces/projects', vscodePath: '/home/dev/cc-projects' }];
  fake.vscode.workspace.workspaceFolders = folders;
  fake.vscode.env.remoteName = remoteName;
  const pathMap = createPathMap({ vscode: fake.vscode, homedir: () => '/home/dev' });
  const opener = createLinkOpener({ vscode: fake.vscode, extensionKind: fake.vscode.ExtensionKind.UI, toWindow: pathMap.toWindow });
  return { fake, opener, pathMap };
};

// Invariant: a mapped cc path opens the window-side file, with the link's placement and range unchanged.
test('a mapped link opens the window-side file with its range selected', async () => {
  const t = mapped();
  t.fake.addFile('/home/dev/cc-projects/p/a.ts', TEXT);
  assert.equal(await t.opener.open(target({ absPath: '/workspaces/projects/p/a.ts', line: 2, endLine: 3 }), 1), 'handled');
  await settle();
  assert.deepEqual(t.fake.shown.map((s) => [s.uri, plain(s.options.selection)]), [['file:///home/dev/cc-projects/p/a.ts', range(1, 0, 2, 5)]]);
});

// Invariant: a mapped path missing in the window is declined (cc's fallback runs), and the unmapped cc path is never statted.
test('a mapped link whose window file is missing is declined without statting the cc path', async () => {
  const t = mapped();
  t.fake.addFile('/workspaces/projects/p/a.ts', TEXT);
  const statted = [];
  const stat = t.fake.vscode.workspace.fs.stat;
  t.fake.vscode.workspace.fs.stat = (u) => { statted.push(String(u)); return stat(u); };
  assert.equal(await t.opener.open(target({ absPath: '/workspaces/projects/p/a.ts' }), 1), 'declined');
  await settle();
  assert.deepEqual(statted, ['file:///home/dev/cc-projects/p/a.ts']);
  assert.deepEqual(t.fake.shown, []);
});

// Invariant: Remote windows behave as without a mapping: the cc path goes to the remote folder's authority.
test('in a Remote window a configured mapping is ignored and the cc path is read on the remote authority', () => {
  const folders = [{ uri: fakeUri({ scheme: 'vscode-remote', authority: 'dev-container+abc', path: '/workspaces/projects' }) }];
  const t = mapped({ remoteName: 'dev-container', folders });
  const { uri } = targetUri(t.fake.vscode, target({ absPath: '/workspaces/projects/p/a.ts' }), { extensionKind: t.fake.vscode.ExtensionKind.UI, toWindow: t.pathMap.toWindow });
  assert.equal(uri.authority, 'dev-container+abc');
  assert.equal(uri.path, '/workspaces/projects/p/a.ts');
});

// Invariant: the UNC rule applies to the mapped path, the one that would be statted.
test('a mapping that resolves to a UNC path is declined', () => {
  const fake = createFakeVscode();
  const { uri } = targetUri(fake.vscode, target({ absPath: '/workspaces/projects/a' }), { extensionKind: fake.vscode.ExtensionKind.UI, toWindow: () => '//host/share/a' });
  assert.equal(uri, null);
});

// Remote-System targets (system other than 'local'): opened only through a vscode-remote folder whose authority is mapped to
// that System in codeConductor.systems.
const AUTH = 'attached-container+6363';
const BOX_PATH = '/.worktrees/test/review-demo/README.md';
const boxFolder = (authority = AUTH) => fakeUri({ scheme: 'vscode-remote', authority, path: '/app' });
const boxTarget = (extra = {}) => target({ system: 'docker', remoteId: 'cc-box', absPath: BOX_PATH, ...extra });
const boxEntry = (extra = {}) => ({ system: 'docker', remoteId: 'cc-box', remoteAuthority: AUTH, ...extra });

// Invariant: a window with no remote authority (local window, or UI side without a remote folder) never opens a remote-System
// link, never touches the disk, and offers nothing (it could not be mapped).
test('remote System, no remote folder: declined with no stat and no offer', async () => {
  for (const [folders, remoteName] of [[undefined, undefined], [[{ uri: fakeUri({ path: '/w' }) }], undefined], [undefined, 'attached-container']]) {
    const t = setup({ folders, remoteName, systems: [boxEntry()] });
    t.fake.addFile(BOX_PATH, TEXT);
    const n = countStats(t);
    assert.equal(await t.opener.open(boxTarget(), 1), 'declined');
    await settle();
    assert.equal(n.stats, 0);
    assert.deepEqual(t.fake.shown, []);
    assert.deepEqual(t.fake.notifications, []);
  }
});

// Invariant: the workspace side (file: folders on the remote) has no window authority: declined without a stat, even with a
// mapping and with the file present where the extension runs.
test('remote System, workspace side: declined with no stat and no offer', async () => {
  const t = setup({ folders: [{ uri: fakeUri({ path: '/app' }) }], remoteName: 'attached-container', side: 'Workspace', systems: [boxEntry()] });
  t.fake.addFile(BOX_PATH, TEXT);
  const n = countStats(t);
  assert.equal(await t.opener.open(boxTarget(), 1), 'declined');
  await settle();
  assert.equal(n.stats, 0);
  assert.deepEqual(t.fake.notifications, []);
});

// Invariant: an unmapped window declines without a stat and offers the mapping once; the answer does not wait for the offer.
test('remote System, UI-side remote folder not mapped: declined with no stat, and one offer', async () => {
  const t = setup({ folders: [{ uri: boxFolder() }], remoteName: 'attached-container' });
  const n = countStats(t);
  t.fake.infoScript.push(() => new Promise(() => {})); // the user never answers
  assert.equal(await t.opener.open(boxTarget(), 1), 'declined');
  assert.equal(await t.opener.open(boxTarget(), 1), 'declined');
  await settle();
  assert.equal(n.stats, 0);
  assert.deepEqual(t.fake.shown, []);
  assert.equal(t.fake.notifications.length, 1);
  assert.match(t.fake.notifications[0].message, /docker\/cc-box/);
});

// Invariant: a mapping for another authority (another window/container) does not open the link here.
test('remote System mapped to another authority: declined with no stat', async () => {
  const t = setup({ folders: [{ uri: boxFolder() }], remoteName: 'attached-container', systems: [boxEntry({ remoteAuthority: 'attached-container+other' })] });
  const n = countStats(t);
  assert.equal(await t.opener.open(boxTarget(), 1), 'declined');
  await settle();
  assert.equal(n.stats, 0);
  assert.deepEqual(t.fake.shown, []);
});

// Invariant: a mapped window reads the in-remote absPath through its folder's authority, answers handled and shows the range.
test('remote System mapped to this window: stat and open on the folder\'s authority at absPath, handled', async () => {
  const t = setup({ folders: [{ uri: boxFolder() }], remoteName: 'attached-container', systems: [boxEntry()] });
  t.fake.addFile(boxFolder().with({ path: BOX_PATH }), TEXT);
  const statted = [];
  const stat = t.fake.vscode.workspace.fs.stat;
  t.fake.vscode.workspace.fs.stat = (u) => { statted.push(String(u)); return stat(u); };
  assert.equal(await t.opener.open(boxTarget({ line: 3 }), 1), 'handled');
  await settle();
  assert.deepEqual(statted, [`vscode-remote://${AUTH}${BOX_PATH}`]);
  assert.deepEqual(t.fake.shown.map((s) => [s.uri, plain(s.options.selection)]), [[`vscode-remote://${AUTH}${BOX_PATH}`, range(2, 0, 2, 5)]]);
  assert.deepEqual(t.fake.notifications, []);
});

// Invariant: remoteness is keyed on system: a remote System's default target (remoteId null) needs a mapping with a null
// remoteId and is no longer read as a local path.
test('remote System default target (remoteId null): handled when mapped with a null remoteId, declined unmapped', async () => {
  const folders = [{ uri: boxFolder() }];
  const mapped = setup({ folders, remoteName: 'attached-container', systems: [boxEntry({ remoteId: null })] });
  mapped.fake.addFile(boxFolder().with({ path: BOX_PATH }), TEXT);
  assert.equal(await mapped.opener.open(boxTarget({ remoteId: null }), 1), 'handled');
  assert.equal(await mapped.opener.open(boxTarget(), 1), 'declined');

  const unmapped = setup({ folders, remoteName: 'attached-container' });
  unmapped.fake.addFile(boxFolder().with({ path: BOX_PATH }), TEXT);
  const n = countStats(unmapped);
  assert.equal(await unmapped.opener.open(boxTarget({ remoteId: null }), 1), 'declined');
  await settle();
  assert.equal(n.stats, 0);
});

// Invariant: path mapping is for cc-host paths only: a remote-System absPath is used as cc sent it.
test('toWindow is never applied to a remote-System target', async () => {
  const fake = createFakeVscode();
  fake.vscode.workspace.workspaceFolders = [{ uri: boxFolder() }];
  fake.config.systems = [boxEntry()];
  const calls = [];
  const systems = createSystems({ vscode: fake.vscode, extensionKind: fake.vscode.ExtensionKind.UI, relay: async () => ({ ok: false, code: 'X', error: 'x' }) });
  const { uri } = targetUri(fake.vscode, boxTarget(), { extensionKind: fake.vscode.ExtensionKind.UI, toWindow: (p) => { calls.push(p); return '/elsewhere'; }, systems });
  assert.equal(uri.path, BOX_PATH);
  assert.deepEqual(calls, []);
});

// Invariant: a mapping does not lift the UNC and POSIX rules: such a path is declined without a stat.
test('remote System mapped: a UNC or non-POSIX absPath is declined with no stat', async () => {
  for (const absPath of ['//host/share/x.ts', '\\\\host\\share\\x.ts', 'C:\\x.ts', 'x.ts']) {
    const t = setup({ folders: [{ uri: boxFolder() }], remoteName: 'attached-container', systems: [boxEntry()] });
    const n = countStats(t);
    assert.equal(await t.opener.open(boxTarget({ absPath }), 1), 'declined', absPath);
    await settle();
    assert.equal(n.stats, 0, absPath);
  }
});

// Invariant: a mapped window whose remote lacks the file declines (cc's own handling runs) and makes no offer.
test('remote System mapped, file missing on the remote: declined, no offer', async () => {
  const t = setup({ folders: [{ uri: boxFolder() }], remoteName: 'attached-container', systems: [boxEntry()] });
  assert.equal(await t.opener.open(boxTarget(), 1), 'declined');
  await settle();
  assert.deepEqual(t.fake.shown, []);
  assert.deepEqual(t.fake.notifications, []);
});

// B4
test('a local window\'s null entry for a System never opens that System\'s links, and a Remote window opens only the System its entry names', async () => {
  const folders = [{ uri: boxFolder() }];
  // A Remote window whose only entry for the System is the local windows' null one: isMapped is reached and refuses.
  const nullOnly = setup({ folders, remoteName: 'attached-container', systems: [boxEntry({ remoteAuthority: null })] });
  nullOnly.fake.addFile(boxFolder().with({ path: BOX_PATH }), TEXT);
  assert.equal(await nullOnly.opener.open(boxTarget(), 1), 'declined');
  assert.equal(nullOnly.fake.notifications.length, 1, 'declined at the mapping check, which offers');

  const other = setup({ folders, remoteName: 'attached-container', systems: [boxEntry({ system: 'ssh', remoteId: null })] });
  other.fake.addFile(boxFolder().with({ path: BOX_PATH }), TEXT);
  assert.equal(await other.opener.open(boxTarget(), 1), 'declined');
  const named = setup({ folders, remoteName: 'attached-container', systems: [boxEntry({ system: 'ssh', remoteId: null }), boxEntry({ remoteAuthority: null })] });
  named.fake.addFile(boxFolder().with({ path: BOX_PATH }), TEXT);
  assert.equal(await named.opener.open(boxTarget(), 1), 'declined');
});

/** The vscode.open calls, each as [uri, options]. */
const viewed = (t) => t.fake.executed.map(([id, uri, options]) => { assert.equal(id, 'vscode.open'); return [String(uri), options]; });

// Invariant: a file that is not text is handled and opened once in VS Code's own viewer, focused, beside the cc tab, with no
// text editor and no message.
test('a binary file is handled and opened with vscode.open beside the cc tab', async () => {
  const t = setup();
  t.fake.addFile(FILE, PNG);
  assert.equal(await t.opener.open(target(), 1), 'handled');
  await settle();
  assert.deepEqual(viewed(t), [[`file://${FILE}`, { viewColumn: t.fake.vscode.ViewColumn.Beside, preserveFocus: false }]]);
  assert.deepEqual(t.fake.shown, []);
  assert.deepEqual(t.fake.messages, []);
});

// Invariant: the viewer takes the column a text file would: the first visible text group that is not the cc tab's.
test('a binary file opens in the first visible text group that is not the cc tab\'s', async () => {
  const t = setup({ editors: [{ viewColumn: 1 }, { viewColumn: 3 }] });
  t.fake.addFile(FILE, PNG);
  assert.equal(await t.opener.open(target(), 1), 'handled');
  await settle();
  assert.deepEqual(viewed(t).map(([, options]) => options.viewColumn), [3]);
});

// Invariant: the viewer gets the URI that was statted: a mapped remote-System file stays on the folder's vscode-remote authority.
test('a binary file through a mapped remote folder is opened with its vscode-remote URI', async () => {
  const t = setup({ folders: [{ uri: boxFolder() }], remoteName: 'attached-container', systems: [boxEntry()] });
  t.fake.addFile(boxFolder().with({ path: BOX_PATH }), PNG);
  assert.equal(await t.opener.open(boxTarget(), 1), 'handled');
  await settle();
  assert.deepEqual(viewed(t).map(([uri]) => uri), [`vscode-remote://${AUTH}${BOX_PATH}`]);
});

// Invariant: a link's line and columns are ignored for a file that is not text: it still opens, with no selection and no error.
test('a binary file link with a line and columns opens without a selection', async () => {
  const t = setup();
  t.fake.addFile(FILE, PNG);
  assert.equal(await t.opener.open(target({ line: 2, endLine: 3, col: 2, endCol: 3 }), 1), 'handled');
  await settle();
  assert.deepEqual(viewed(t).map(([, options]) => options), [{ viewColumn: t.fake.vscode.ViewColumn.Beside, preserveFocus: false }]);
  assert.deepEqual(t.fake.messages, []);
});

// Invariant: any openTextDocument rejection falls back to the viewer, whatever its message (it is localized), with no toast.
test('a rejected text open with an arbitrary message falls back to vscode.open', async () => {
  const t = setup();
  t.fake.addFile(FILE, TEXT);
  t.fake.fsScript.openFails = 'Datei kann nicht geöffnet werden';
  assert.equal(await t.opener.open(target(), 1), 'handled');
  await settle();
  assert.deepEqual(viewed(t).map(([uri]) => uri), [`file://${FILE}`]);
  assert.deepEqual(t.fake.messages, []);
});

// Invariant: a text file never goes through vscode.open.
test('a text file is opened without vscode.open', async () => {
  const t = setup();
  t.fake.addFile(FILE, TEXT);
  assert.equal(await t.opener.open(target({ line: 1 }), 1), 'handled');
  await settle();
  assert.equal(t.fake.shown.length, 1);
  assert.deepEqual(t.fake.executed, []);
});
