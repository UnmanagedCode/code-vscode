import { test, mock, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createFakeVscode, fakeUri, settle } from './fakes/vscode.mjs';
const require = createRequire(import.meta.url);
const { createLinkOpener, targetUri, LINK_STAT_DEADLINE_MS } = require('../extension/src/openLink.js');
const { createPathMap } = require('../extension/src/pathMap.js');

afterEach(() => mock.timers.reset());

const FILE = '/w/p/a.ts';
const TEXT = 'one\ntwo two\nthree\nfour';
const target = (extra = {}) => ({ absPath: FILE, remoteId: null, line: null, endLine: null, col: null, endCol: null, ...extra });

function setup({ folders, editors = [], remoteName, side = 'UI' } = {}) {
  const fake = createFakeVscode();
  fake.vscode.workspace.workspaceFolders = folders;
  fake.vscode.window.visibleTextEditors = editors;
  fake.vscode.env.remoteName = remoteName;
  const opener = createLinkOpener({ vscode: fake.vscode, extensionKind: fake.vscode.ExtensionKind[side] });
  return { fake, opener };
}
const range = (sl, sc, el, ec) => ({ start: { line: sl, character: sc }, end: { line: el, character: ec } });
const plain = (r) => ({ start: { ...r.start }, end: { ...r.end } });

// Invariant: a local window (or the workspace-side opt-out, whose folders are file: on the remote) opens the path as a file: URI.
test('targetUri is a file: URI of absPath with no folder or with file: folders', () => {
  for (const folders of [undefined, [], [{ uri: fakeUri({ path: '/w' }) }]]) {
    const fake = createFakeVscode();
    fake.vscode.workspace.workspaceFolders = folders;
    assert.equal(String(targetUri(fake.vscode, target())), `file://${FILE}`);
  }
});

// Invariant: a UI-side Remote window reads the file from its remote, through the remote folder's authority.
test('targetUri in a Remote window is absPath on the remote folder\'s vscode-remote authority', () => {
  const fake = createFakeVscode();
  fake.vscode.workspace.workspaceFolders = [{ uri: fakeUri({ scheme: 'vscode-remote', authority: 'dev-container+abc', path: '/workspaces/x' }) }];
  const uri = targetUri(fake.vscode, target());
  assert.equal(uri.scheme, 'vscode-remote');
  assert.equal(uri.authority, 'dev-container+abc');
  assert.equal(uri.path, FILE);
});

// Invariant: a path that is not POSIX-absolute is not guessed onto a remote: the link is declined.
test('targetUri declines a non-POSIX path in a Remote window', () => {
  const fake = createFakeVscode();
  fake.vscode.workspace.workspaceFolders = [{ uri: fakeUri({ scheme: 'vscode-remote', authority: 'ssh-remote+h', path: '/' }) }];
  assert.equal(targetUri(fake.vscode, target({ absPath: 'C:\\w\\a.ts' })), null);
});

// Invariant (v1 remote rule): a target on a remote System is never opened by the host; it is declined without touching the disk.
test('a target on a remote System is declined with no stat and no open', async () => {
  const t = setup();
  t.fake.addFile(FILE, TEXT);
  let stats = 0;
  t.fake.fsScript.stat = async () => { stats += 1; return { type: 1 }; };
  assert.equal(await t.opener.open(target({ remoteId: 'r1' }), 1), 'declined');
  await settle();
  assert.equal(stats, 0);
  assert.deepEqual(t.fake.shown, []);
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

// Invariant: once handled, a failure to open is reported to the user naming the path; cc is not asked again.
test('an open that fails after handled shows an error naming the path', async () => {
  const t = setup();
  t.fake.addFile(FILE, TEXT);
  t.fake.fsScript.openFails = 'binary file';
  assert.equal(await t.opener.open(target({ line: 1 }), 1), 'handled');
  await settle();
  assert.equal(t.fake.messages.length, 1);
  assert.equal(t.fake.messages[0][0], 'error');
  assert.ok(t.fake.messages[0][1].includes(FILE));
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
      assert.equal(targetUri(t.fake.vscode, target({ absPath })), null, absPath);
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
    assert.equal(targetUri(t.fake.vscode, target(), t.fake.vscode.ExtensionKind.UI), null);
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
  assert.equal(String(targetUri(t.fake.vscode, target(), t.fake.vscode.ExtensionKind.Workspace)), `file://${FILE}`);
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
  const uri = targetUri(t.fake.vscode, target({ absPath: '/workspaces/projects/p/a.ts' }), t.fake.vscode.ExtensionKind.UI, t.pathMap.toWindow);
  assert.equal(uri.authority, 'dev-container+abc');
  assert.equal(uri.path, '/workspaces/projects/p/a.ts');
});

// Invariant: the UNC rule applies to the mapped path, the one that would be statted.
test('a mapping that resolves to a UNC path is declined', () => {
  const fake = createFakeVscode();
  const uri = targetUri(fake.vscode, target({ absPath: '/workspaces/projects/a' }), fake.vscode.ExtensionKind.UI, () => '//host/share/a');
  assert.equal(uri, null);
});
