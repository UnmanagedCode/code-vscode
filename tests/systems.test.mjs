import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createFakeVscode, fakeUri, settle } from './fakes/vscode.mjs';
const require = createRequire(import.meta.url);
const { createSystems, SETTING } = require('../extension/src/systems.js');

const AUTH = 'attached-container+6363';
const remoteFolder = (authority = AUTH) => ({ uri: fakeUri({ scheme: 'vscode-remote', authority, path: '/app' }) });
const box = { system: 'docker', remoteId: 'cc-box' };
const local = { system: 'local', remoteId: null };
const UI = 1;
const WORKSPACE = 2;

// `folders` given as undefined means no folder open; omitted means one remote folder. `remote` false is a local window.
// `relay` answers the command's relay requests: by default cc has no Systems feature (501), so only this machine is offered.
function setup(opts = {}) {
  const { setting, remote = true, extensionKind = UI, relay } = opts;
  const fake = createFakeVscode();
  fake.vscode.env.remoteName = remote ? 'attached-container' : undefined;
  fake.vscode.workspace.workspaceFolders = 'folders' in opts ? opts.folders : (remote ? [remoteFolder()] : [{ uri: fakeUri({ path: '/w' }) }]);
  if (setting !== undefined) fake.config[SETTING] = setting;
  const asked = [];
  const systems = createSystems({
    vscode: fake.vscode, extensionKind,
    relay: async (msg) => { asked.push(msg); return relay ? relay(msg) : { ok: false, code: 'SYSTEMS_UNAVAILABLE', error: 'no systems' }; },
  });
  return { fake, rs: systems, asked };
}
const warnings = (fake) => fake.messages.filter(([k]) => k === 'warning');
const errors = (fake) => fake.messages.filter(([k]) => k === 'error');
const infos = (fake) => fake.messages.filter(([k]) => k === 'info');
const entry = (sys, remoteAuthority) => ({ ...sys, remoteAuthority });
const written = (fake) => fake.configUpdates.map(([, v]) => v);

// B5
test('thisWindow: a local window is the null window, whatever folders it has', () => {
  for (const folders of [undefined, [], [{ uri: fakeUri({ path: '/w' }) }], [remoteFolder()]]) {
    assert.deepEqual(setup({ remote: false, folders }).rs.thisWindow(), { remoteAuthority: null });
  }
});

// B5
test('thisWindow: a UI-side Remote window is its first vscode-remote folder\'s authority', () => {
  const folders = [{ uri: fakeUri({ path: '/w' }) }, remoteFolder('ssh-remote+h'), remoteFolder('ssh-remote+other')];
  assert.deepEqual(setup({ folders }).rs.thisWindow(), { remoteAuthority: 'ssh-remote+h' });
});

// B5
test('thisWindow: a Remote window with no remote folder, or the extension on the workspace side, is unknown', () => {
  for (const folders of [undefined, [], [{ uri: fakeUri({ path: '/w' }) }]]) assert.equal(setup({ folders }).rs.thisWindow(), null);
  assert.equal(setup({ extensionKind: WORKSPACE }).rs.thisWindow(), null);
  assert.equal(setup({ extensionKind: WORKSPACE, folders: [{ uri: fakeUri({ path: '/w' }) }] }).rs.thisWindow(), null);
});

// B5
test('windowSystem: a local window maps through the null entry, a Remote window through its authority, anything else is unmapped', () => {
  const setting = [entry(box, AUTH), entry(local, null)];
  assert.deepEqual(setup({ remote: false, setting }).rs.windowSystem(), local);
  assert.deepEqual(setup({ setting }).rs.windowSystem(), box);
  assert.equal(setup({ setting: [entry(box, 'attached-container+other')] }).rs.windowSystem(), null);
  assert.equal(setup({ remote: false, setting: [entry(box, AUTH)] }).rs.windowSystem(), null);
  assert.equal(setup({ extensionKind: WORKSPACE, setting }).rs.windowSystem(), null);
  assert.equal(setup({ folders: [], setting }).rs.windowSystem(), null);
});

// B4
test('isMapped matches only the entry of that authority, equal on system and remoteId (null included); a null authority never matches', () => {
  const { rs } = setup({ setting: [entry(box, AUTH), entry({ system: 'ssh', remoteId: null }, 'ssh-remote+h'), entry(box, null)] });
  assert.equal(rs.isMapped(box, AUTH), true);
  assert.equal(rs.isMapped({ system: 'ssh', remoteId: null }, 'ssh-remote+h'), true);
  assert.equal(rs.isMapped(box, 'attached-container+other'), false);
  assert.equal(rs.isMapped({ system: 'podman', remoteId: 'cc-box' }, AUTH), false);
  assert.equal(rs.isMapped({ system: 'docker', remoteId: 'cc-box2' }, AUTH), false);
  assert.equal(rs.isMapped({ system: 'docker', remoteId: null }, AUTH), false);
  assert.equal(rs.isMapped({ system: 'ssh', remoteId: 'h' }, 'ssh-remote+h'), false);
  assert.equal(rs.isMapped(box, AUTH.toUpperCase()), false);
  assert.equal(rs.isMapped(box, null), false);
  assert.equal(rs.isMapped(box, ''), false);
});

// B1
test('invalid entries are skipped with one warning per distinct setting value; remoteAuthority must be present, null or a non-empty string', () => {
  const bad = [null, 'x', { system: '', remoteId: null, remoteAuthority: AUTH }, { system: 'docker', remoteAuthority: AUTH }, { system: 'docker', remoteId: '', remoteAuthority: AUTH }, { system: 'docker', remoteId: 5, remoteAuthority: AUTH }, { ...box, remoteAuthority: '' }, { ...box }, { ...box, remoteAuthority: 7 }];
  const t = setup({ setting: [...bad, entry(box, AUTH), entry(local, null)] });
  assert.equal(t.rs.isMapped(box, AUTH), true);
  assert.deepEqual(t.rs.systemOf(null), local);
  assert.equal(t.rs.isMapped({ system: 'docker', remoteId: null }, AUTH), false);
  assert.equal(warnings(t.fake).length, 1);
  for (let i = 1; i <= bad.length; i += 1) assert.match(warnings(t.fake)[0][1], new RegExp(`entry ${i}:`));
  t.fake.config[SETTING] = [{ system: 'x' }];
  assert.equal(t.rs.isMapped(box, AUTH), false);
  assert.equal(warnings(t.fake).length, 2);
});

// B2
test('a second entry for the same window is skipped with a warning; the first wins', () => {
  const t = setup({ setting: [entry(box, AUTH), entry({ system: 'ssh', remoteId: null }, AUTH), entry(local, null), entry(box, null)] });
  assert.deepEqual(t.rs.systemOf(AUTH), box);
  assert.deepEqual(t.rs.systemOf(null), local);
  assert.equal(warnings(t.fake).length, 1);
  assert.match(warnings(t.fake)[0][1], /entry 2: a second entry for attached-container\+6363/);
  assert.match(warnings(t.fake)[0][1], /entry 4: a second entry for the local window/);
});

// B1
test('a non-array setting maps nothing, with one warning', () => {
  const t = setup({ setting: entry(box, AUTH) });
  assert.equal(t.rs.isMapped(box, AUTH), false);
  assert.equal(t.rs.isMapped(box, AUTH), false);
  assert.equal(warnings(t.fake).length, 1);
  assert.match(warnings(t.fake)[0][1], /must be an array/);
});

// B2
test('record replaces this window\'s entry in place, appends for a new window, keeps every other entry verbatim and writes nothing when unchanged', async () => {
  const other = entry(box, 'attached-container+other');
  const junk = { system: 'x' };
  const t = setup({ setting: [junk, entry(box, AUTH), other, entry({ system: 'ssh', remoteId: null }, AUTH)] });
  await t.rs.record(local, AUTH);
  assert.deepEqual(written(t.fake), [[junk, entry(local, AUTH), other]]);
  assert.equal(t.fake.configUpdates[0][2], t.fake.vscode.ConfigurationTarget.Global);
  await t.rs.record(local, AUTH);
  assert.equal(t.fake.configUpdates.length, 1);
  await t.rs.record(box, 'ssh-remote+new');
  assert.deepEqual(written(t.fake)[1], [junk, entry(local, AUTH), other, entry(box, 'ssh-remote+new')]);
  assert.deepEqual(t.rs.systemOf(AUTH), local);
});

// B2
test('record keys local windows on null: mapping a local window never replaces a Remote window\'s entry, and vice versa', async () => {
  const t = setup({ setting: [entry(box, AUTH)] });
  await t.rs.record(local, null);
  assert.deepEqual(written(t.fake)[0], [entry(box, AUTH), entry(local, null)]);
  await t.rs.record(box, null);
  assert.deepEqual(written(t.fake)[1], [entry(box, AUTH), entry(box, null)]);
  await t.rs.record({ system: 'ssh', remoteId: null }, AUTH);
  assert.deepEqual(written(t.fake)[2], [entry({ system: 'ssh', remoteId: null }, AUTH), entry(box, null)]);
});

// B1
test('record refuses a non-array setting', async () => {
  const t = setup({ setting: 'oops' });
  await assert.rejects(t.rs.record(box, AUTH), /not an array/);
  await t.rs.mapWindow(box);
  assert.deepEqual(t.fake.configUpdates, []);
  assert.match(errors(t.fake)[0][1], /not an array/);
});

// B3
test('the command in a local window records remoteAuthority null', async () => {
  const t = setup({ remote: false });
  t.fake.pickScript.push((items) => items[0]);
  await t.rs.mapWindow();
  assert.deepEqual(written(t.fake), [[entry(local, null)]]);
  assert.match(infos(t.fake).at(-1)[1], /mapped to local\/\(default\)/);
  await t.rs.mapWindow(box);
  assert.deepEqual(written(t.fake)[1], [entry(box, null)]);
});

// B3
test('the command in a UI-side Remote window records its authority', async () => {
  const t = setup();
  t.fake.pickScript.push((items) => items[0]);
  await t.rs.mapWindow();
  assert.deepEqual(written(t.fake), [[entry(local, AUTH)]]);
});

// B3, B5
test('the command in an unknown window shows an error, asks cc nothing and writes nothing', async () => {
  for (const opts of [{ folders: [] }, { extensionKind: WORKSPACE }]) {
    const t = setup(opts);
    await t.rs.mapWindow();
    await t.rs.mapWindow(box);
    assert.equal(errors(t.fake).length, 2);
    assert.deepEqual(t.asked, []);
    assert.equal(t.fake.quickPicks.length, 0);
    assert.deepEqual(t.fake.configUpdates, []);
  }
});

const ccSystems = [
  { id: 'local', label: 'This machine', projects: [] },
  { id: 'docker', label: 'Docker', projects: [{ name: 'p', remoteId: 'old-box' }] },
];
const ccRelay = (msg) => {
  if (msg.op === 'listSystems') return { ok: true, value: ccSystems };
  if (msg.op === 'listRemotes') return { ok: true, value: { system: msg.system, label: 'Docker', state: 'listed', remoteIds: ['cc-box'] } };
  return { ok: false, code: 'X', error: 'x' };
};

// B3
test('the command\'s picker lists cc\'s Systems and targets from the relay, then the Systems seen in links; the current one is marked', async () => {
  const t = setup({ relay: ccRelay, setting: [entry(box, AUTH)] });
  t.rs.offer({ system: 'ssh', remoteId: null });
  t.rs.offer({ ...box });
  await settle();
  t.fake.pickScript.push((items) => items.find((i) => i.label === 'ssh/(default)'));
  await t.rs.mapWindow();
  const items = t.fake.quickPicks[0].items;
  assert.deepEqual(items.map((i) => i.label), ['local/(default)', 'docker/(default)', 'docker/cc-box', 'docker/old-box', 'ssh/(default)']);
  assert.match(items.find((i) => i.label === 'docker/cc-box').description, /this window/);
  assert.doesNotMatch(items.find((i) => i.label === 'docker/old-box').description, /this window/);
  assert.deepEqual(t.asked.map((m) => m.op), ['listSystems', 'listRemotes']);
  assert.deepEqual(t.asked[1], { op: 'listRemotes', system: 'docker' });
  assert.deepEqual(warnings(t.fake), []);
  assert.deepEqual(written(t.fake), [[entry({ system: 'ssh', remoteId: null }, AUTH)]]);
});

// B3
test('when cc\'s Systems cannot be listed the picker offers this machine and the Systems seen, with one warning', async () => {
  const t = setup({ relay: () => ({ ok: false, code: 'RELAY_TIMEOUT', error: 'cc is not reachable from the side bar' }) });
  t.rs.offer(box);
  await settle();
  await t.rs.mapWindow();
  assert.deepEqual(t.fake.quickPicks[0].items.map((i) => i.label), ['local/(default)', 'docker/cc-box']);
  assert.equal(warnings(t.fake).length, 1);
  assert.match(warnings(t.fake)[0][1], /could not list cc's Systems \(RELAY_TIMEOUT: cc is not reachable/);
});

// B3
test('a cancelled pick writes nothing', async () => {
  const t = setup({ relay: ccRelay });
  t.fake.pickScript.push(undefined);
  await t.rs.mapWindow();
  assert.equal(t.fake.quickPicks.length, 1);
  assert.deepEqual(t.fake.configUpdates, []);
});

// B3
test('offer shows one notification per System; its action maps the System to this window', async () => {
  const t = setup();
  t.fake.infoScript.push((items) => items[0]);
  t.rs.offer({ ...box, absPath: '/x' });
  t.rs.offer({ ...box, absPath: '/y' });
  t.rs.offer({ system: 'docker', remoteId: null, absPath: '/x' });
  await settle();
  assert.equal(t.fake.notifications.length, 2);
  assert.match(t.fake.notifications[0].message, /docker\/cc-box/);
  assert.deepEqual(written(t.fake), [[entry(box, AUTH)]]);
  assert.equal(t.rs.isMapped(box, AUTH), true);
  assert.equal(t.rs.isMapped({ system: 'docker', remoteId: null }, AUTH), false);
  assert.deepEqual(t.asked, []);
});

// B3
test('a dismissed offer writes nothing', async () => {
  const t = setup();
  t.rs.offer(box);
  await settle();
  assert.equal(t.fake.notifications.length, 1);
  assert.deepEqual(t.fake.configUpdates, []);
});
