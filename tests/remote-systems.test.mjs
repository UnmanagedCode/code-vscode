import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createFakeVscode, fakeUri, settle } from './fakes/vscode.mjs';
const require = createRequire(import.meta.url);
const { createRemoteSystems, SETTING } = require('../extension/src/remoteSystems.js');

const AUTH = 'attached-container+6363';
const remoteFolder = (authority = AUTH) => ({ uri: fakeUri({ scheme: 'vscode-remote', authority, path: '/app' }) });
const box = { system: 'docker', remoteId: 'cc-box' };

// `folders` given as undefined means no folder open; omitted means one remote folder.
function setup(opts = {}) {
  const { setting } = opts;
  const fake = createFakeVscode();
  fake.vscode.workspace.workspaceFolders = 'folders' in opts ? opts.folders : [remoteFolder()];
  if (setting !== undefined) fake.config[SETTING] = setting;
  return { fake, rs: createRemoteSystems({ vscode: fake.vscode }) };
}
const warnings = (fake) => fake.messages.filter(([k]) => k === 'warning');
const errors = (fake) => fake.messages.filter(([k]) => k === 'error');

// Invariant: the window's authority comes from its own vscode-remote folder only, never from a file: folder or nothing.
test('windowAuthority is the first vscode-remote folder\'s authority, null without one', () => {
  assert.equal(setup({ folders: [{ uri: fakeUri({ path: '/w' }) }, remoteFolder('ssh-remote+h'), remoteFolder('ssh-remote+other')] }).rs.windowAuthority(), 'ssh-remote+h');
  for (const folders of [undefined, [], [{ uri: fakeUri({ path: '/w' }) }]]) assert.equal(setup({ folders }).rs.windowAuthority(), null);
});

// Invariant: a mapping matches on system, remoteId (null included) and authority, exactly; nothing partial or fuzzy.
test('isMapped matches only an entry equal on system, remoteId and remoteAuthority', () => {
  const { rs } = setup({ setting: [{ ...box, remoteAuthority: AUTH }, { system: 'ssh', remoteId: null, remoteAuthority: 'ssh-remote+h' }] });
  assert.equal(rs.isMapped(box, AUTH), true);
  assert.equal(rs.isMapped({ system: 'ssh', remoteId: null }, 'ssh-remote+h'), true);
  assert.equal(rs.isMapped(box, 'attached-container+other'), false);
  assert.equal(rs.isMapped({ system: 'podman', remoteId: 'cc-box' }, AUTH), false);
  assert.equal(rs.isMapped({ system: 'docker', remoteId: 'cc-box2' }, AUTH), false);
  assert.equal(rs.isMapped({ system: 'docker', remoteId: null }, AUTH), false);
  assert.equal(rs.isMapped({ system: 'ssh', remoteId: 'h' }, 'ssh-remote+h'), false);
  assert.equal(rs.isMapped(box, AUTH.toUpperCase()), false);
});

// Invariant: bad configuration degrades loudly (one warning per distinct value) and its entries never match.
test('invalid entries are skipped with one warning per distinct setting value; valid ones still match', () => {
  const bad = [null, 'x', { system: '', remoteId: null, remoteAuthority: AUTH }, { system: 'docker', remoteAuthority: AUTH }, { system: 'docker', remoteId: '', remoteAuthority: AUTH }, { system: 'docker', remoteId: 5, remoteAuthority: AUTH }, { ...box, remoteAuthority: '' }];
  const t = setup({ setting: [...bad, { ...box, remoteAuthority: AUTH }] });
  assert.equal(t.rs.isMapped(box, AUTH), true);
  assert.equal(t.rs.isMapped({ system: 'docker', remoteId: null }, AUTH), false);
  assert.equal(t.rs.isMapped(box, AUTH), true);
  assert.equal(warnings(t.fake).length, 1);
  for (let i = 1; i <= bad.length; i += 1) assert.match(warnings(t.fake)[0][1], new RegExp(`entry ${i}:`));
  t.fake.config[SETTING] = [{ system: 'x' }];
  assert.equal(t.rs.isMapped(box, AUTH), false);
  assert.equal(warnings(t.fake).length, 2);
});

// Invariant: a non-array setting maps nothing and says so once.
test('a non-array setting maps nothing, with one warning', () => {
  const t = setup({ setting: { ...box, remoteAuthority: AUTH } });
  assert.equal(t.rs.isMapped(box, AUTH), false);
  assert.equal(t.rs.isMapped(box, AUTH), false);
  assert.equal(warnings(t.fake).length, 1);
  assert.match(warnings(t.fake)[0][1], /must be an array/);
});

// Invariant: recording is additive and idempotent, in user (Global) settings: other entries stay, an identical one is not repeated.
test('record appends to the Global setting, keeps other entries and does not duplicate an identical entry', async () => {
  const other = { system: 'docker', remoteId: 'cc-box', remoteAuthority: 'attached-container+other' };
  const t = setup({ setting: [other] });
  await t.rs.record(box, AUTH);
  await t.rs.record(box, AUTH);
  assert.deepEqual(t.fake.configUpdates, [[SETTING, [other, { ...box, remoteAuthority: AUTH }], t.fake.vscode.ConfigurationTarget.Global]]);
  assert.equal(t.rs.isMapped(box, AUTH), true);
  assert.equal(t.rs.isMapped(box, 'attached-container+other'), true);
});

// Invariant: the offer is made once per System per activation; accepting it records that System with this window's authority.
test('offer shows one notification per System; its action maps the System to this window', async () => {
  const t = setup();
  t.fake.infoScript.push((items) => items[0]);
  t.rs.offer({ ...box, absPath: '/x' });
  t.rs.offer({ ...box, absPath: '/y' });
  t.rs.offer({ system: 'docker', remoteId: null, absPath: '/x' });
  await settle();
  assert.equal(t.fake.notifications.length, 2);
  assert.match(t.fake.notifications[0].message, /docker\/cc-box/);
  assert.deepEqual(t.fake.configUpdates.map(([, v]) => v), [[{ ...box, remoteAuthority: AUTH }]]);
  assert.equal(t.rs.isMapped(box, AUTH), true);
  assert.equal(t.rs.isMapped({ system: 'docker', remoteId: null }, AUTH), false);
});

// Invariant: a dismissed offer writes nothing.
test('a dismissed offer writes nothing', async () => {
  const t = setup();
  t.rs.offer(box);
  await settle();
  assert.equal(t.fake.notifications.length, 1);
  assert.deepEqual(t.fake.configUpdates, []);
});

// Invariant: the mapping comes from the window itself and is never guessed: with no authority nothing is written.
test('the command with no window authority shows an error and writes nothing', async () => {
  for (const folders of [undefined, [{ uri: fakeUri({ path: '/w' }) }]]) {
    const t = setup({ folders });
    await t.rs.mapWindow(box);
    assert.equal(errors(t.fake).length, 1);
    assert.deepEqual(t.fake.configUpdates, []);
  }
});

// Invariant: with no argument the command offers only Systems seen in this window's remote links, and records the pick.
test('the command with no argument picks from the Systems seen; with none seen it says so and writes nothing', async () => {
  const t = setup();
  await t.rs.mapWindow();
  assert.equal(t.fake.quickPicks.length, 0);
  assert.equal(t.fake.messages.filter(([k]) => k === 'info').length, 1);
  assert.deepEqual(t.fake.configUpdates, []);

  t.rs.offer(box);
  t.rs.offer({ system: 'ssh', remoteId: null });
  await settle();
  t.fake.pickScript.push((items) => items[1]);
  await t.rs.mapWindow();
  assert.deepEqual(t.fake.quickPicks[0].items.map((i) => i.label), ['docker/cc-box', 'ssh/(default)']);
  assert.deepEqual(t.fake.configUpdates.map(([, v]) => v), [[{ system: 'ssh', remoteId: null, remoteAuthority: AUTH }]]);

  t.fake.pickScript.push(undefined);
  await t.rs.mapWindow();
  assert.equal(t.fake.configUpdates.length, 1);
});

// Invariant: recording never overwrites a setting it cannot read as a list: the command reports it and writes nothing.
test('the command refuses to record over a non-array setting', async () => {
  const t = setup({ setting: 'oops' });
  await t.rs.mapWindow(box);
  assert.deepEqual(t.fake.configUpdates, []);
  assert.match(errors(t.fake)[0][1], /not an array/);
});
