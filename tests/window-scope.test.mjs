import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createFakeVscode, fakeUri } from './fakes/vscode.mjs';
const require = createRequire(import.meta.url);
const { createWindowScope, scopePath } = require('../extension/src/windowScope.js');
const { createSystems } = require('../extension/src/systems.js');

const AUTH = 'attached-container+6363';
const box = { system: 'docker', remoteId: 'cc-box' };
const local = { system: 'local', remoteId: null };
const file = (path) => ({ uri: fakeUri({ path }) });
const remote = (path, authority = AUTH) => ({ uri: fakeUri({ scheme: 'vscode-remote', authority, path }) });

function setup({ remoteName, folders, setting, extensionKind = 1, toCc } = {}) {
  const fake = createFakeVscode();
  fake.vscode.env.remoteName = remoteName;
  fake.vscode.workspace.workspaceFolders = folders;
  if (setting) fake.config.systems = setting;
  const systems = createSystems({ vscode: fake.vscode, extensionKind, relay: async () => ({ ok: false, code: 'X', error: 'x' }) });
  // The default toCc prefixes the path with the current `codeConductor.pathMappings` value, so a mapping change moves the paths.
  const prefix = () => fake.config.pathMappings ?? '/cc';
  const scope = createWindowScope({ vscode: fake.vscode, systems, toCc: toCc ?? ((p) => `${prefix()}${p}`) });
  const seen = [];
  scope.onDidChange((s) => seen.push(s));
  return { fake, scope, seen };
}

// B5, B6
test('an unmapped window, or an unknown one, has no scope', () => {
  assert.equal(setup({ folders: [file('/w')] }).scope.current(), null);
  assert.equal(setup({ folders: [file('/w')], setting: [{ ...box, remoteAuthority: AUTH }] }).scope.current(), null);
  assert.equal(setup({ remoteName: 'x', folders: [remote('/app')], extensionKind: 2, setting: [{ ...box, remoteAuthority: AUTH }] }).scope.current(), null);
  assert.equal(setup({ remoteName: 'x', folders: [], setting: [{ ...box, remoteAuthority: AUTH }] }).scope.current(), null);
});

// B6
test('a local window\'s scope is its System plus each file folder converted with toCc', () => {
  const t = setup({ folders: [file('/a'), file('/b'), remote('/ignored')], setting: [{ ...local, remoteAuthority: null }] });
  assert.deepEqual(t.scope.current(), { system: 'local', remoteId: null, paths: ['/cc/a', '/cc/b'] });
});

// B6
test('drive letters are upper-cased: a c:\\ fsPath and a remote /c:/ path both become C:', () => {
  assert.equal(scopePath('c:\\Users\\me'), 'C:\\Users\\me');
  assert.equal(scopePath('/c:/Users/me'), 'C:/Users/me');
  assert.equal(scopePath('c:'), 'C:');
  assert.equal(scopePath('/cc/a'), '/cc/a');
  assert.equal(scopePath('/cx:/a'), '/cx:/a');
  const l = setup({ folders: [file('c:\\w')], toCc: (p) => p, setting: [{ ...local, remoteAuthority: null }] });
  assert.deepEqual(l.scope.current().paths, ['C:\\w']);
  const r = setup({ remoteName: 'x', folders: [remote('/c:/w')], setting: [{ ...box, remoteAuthority: AUTH }] });
  assert.deepEqual(r.scope.current().paths, ['C:/w']);
});

// B6
test('a local window with no folder is scoped to its System with paths []', () => {
  for (const folders of [undefined, []]) {
    assert.deepEqual(setup({ folders, setting: [{ ...local, remoteAuthority: null }] }).scope.current(), { system: 'local', remoteId: null, paths: [] });
  }
});

// B6
test('a Remote window\'s paths are its own remote folders\' paths; pathMappings are not applied and other folders are skipped', () => {
  const t = setup({ remoteName: 'x', folders: [remote('/app'), remote('/other', 'ssh-remote+h'), file('/local')], setting: [{ ...box, remoteAuthority: AUTH }] });
  assert.deepEqual(t.scope.current(), { system: 'docker', remoteId: 'cc-box', paths: ['/app'] });
});

// B6
test('paths are deduped and never contain an empty string', () => {
  const t = setup({ folders: [file('/a'), file('/a'), file('/e'), file('/b')], toCc: (p) => (p === '/e' ? '' : `/cc${p}`), setting: [{ ...local, remoteAuthority: null }] });
  assert.deepEqual(t.scope.current().paths, ['/cc/a', '/cc/b']);
});

// B7
test('a change to codeConductor.systems, codeConductor.pathMappings or the workspace folders fires onDidChange with the new scope; an unrelated setting or an unchanged scope fires nothing', () => {
  const t = setup({ folders: [file('/a')] });
  t.fake.fireConfig('serverUrl');
  assert.deepEqual(t.seen, []);
  t.fake.config.systems = [{ ...local, remoteAuthority: null }];
  t.fake.fireConfig('systems');
  assert.deepEqual(t.seen, [{ system: 'local', remoteId: null, paths: ['/cc/a'] }]);
  t.fake.fireConfig('systems');
  t.fake.fireConfig('pathMappings');
  assert.equal(t.seen.length, 1);
  t.fake.config.pathMappings = '/mapped';
  t.fake.fireConfig('pathMappings');
  assert.deepEqual(t.seen[1], { system: 'local', remoteId: null, paths: ['/mapped/a'] });
  t.fake.config.pathMappings = '/cc';
  t.fake.fireConfig('pathMappings');
  assert.equal(t.seen.length, 3);
  t.seen.length = 1;
  t.fake.setFolders([file('/a'), file('/b')]);
  assert.deepEqual(t.seen[1].paths, ['/cc/a', '/cc/b']);
  t.fake.setFolders([file('/a'), file('/b')]);
  assert.equal(t.seen.length, 2);
  t.fake.config.systems = [];
  t.fake.fireConfig('systems');
  assert.equal(t.seen[2], null);
});

// B7
test('dispose releases its subscriptions', () => {
  const t = setup({ folders: [file('/a')] });
  assert.equal(t.fake.configListeners(), 1);
  assert.equal(t.fake.folderListeners(), 1);
  t.scope.dispose();
  assert.equal(t.fake.configListeners(), 0);
  assert.equal(t.fake.folderListeners(), 0);
});
