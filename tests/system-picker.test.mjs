import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { systemChoices, loadSystemChoices } = require('../extension/src/systemPicker.js');

const ids = (choices) => choices.map((c) => `${c.system}/${c.remoteId ?? ''}`);
const rows = [
  { id: 'local', label: 'This machine', projects: [] },
  { id: 'docker', label: 'Docker', projects: [{ name: 'a', remoteId: 'used' }, { name: 'b', remoteId: 'listed1' }, { name: 'c', remoteId: null }] },
  { id: 'ssh', projects: [] },
];

// B3
test('systemChoices: local first; each System\'s default target, then its listed targets in the provider\'s order, then its projects\' targets, without duplicates', () => {
  const choices = systemChoices(rows, {
    docker: { state: 'listed', remoteIds: ['zeta', 'listed1', 'alpha'] },
    ssh: { state: 'listed', remoteIds: ['h'] },
    local: { state: 'listed', remoteIds: ['ignored'] },
  });
  assert.deepEqual(ids(choices), ['local/', 'docker/', 'docker/zeta', 'docker/listed1', 'docker/alpha', 'docker/used', 'ssh/', 'ssh/h']);
  assert.equal(choices[1].label, 'Docker');
});

// B3
test('a not-enumerable or failed enumeration offers the System\'s default target and its projects\' targets only', () => {
  const choices = systemChoices(rows, {
    docker: { state: 'not-enumerable', reason: 'r', remoteIds: ['must-not-count'] },
    ssh: { state: 'failed', reason: 'r' },
  });
  assert.deepEqual(ids(choices), ['local/', 'docker/', 'docker/used', 'docker/listed1', 'ssh/']);
  assert.deepEqual(ids(systemChoices(rows)), ids(choices));
});

// B3
test('malformed rows and remote ids are ignored; local is offered even when the registry lacks it', () => {
  const choices = systemChoices([null, 'x', { id: '' }, { label: 'no id' }, { id: 'docker', projects: [{ remoteId: '' }, { remoteId: 5 }, null] }], { docker: { state: 'listed', remoteIds: ['', 3, null, 'ok'] } });
  assert.deepEqual(ids(choices), ['local/', 'docker/', 'docker/ok']);
  assert.deepEqual(ids(systemChoices('nope')), ['local/']);
});

// B3
test('loadSystemChoices: 501 SYSTEMS_UNAVAILABLE offers only local, with no problem', async () => {
  const out = await loadSystemChoices(async () => ({ ok: false, code: 'SYSTEMS_UNAVAILABLE', error: 'off' }));
  assert.deepEqual(out, { choices: [{ system: 'local', remoteId: null }], problem: null });
});

// B3
test('loadSystemChoices: any other listSystems failure offers local and reports the problem', async () => {
  const failed = await loadSystemChoices(async () => ({ ok: false, code: 'REQUEST_FAILED', error: 'down' }));
  assert.deepEqual(failed, { choices: [{ system: 'local', remoteId: null }], problem: 'REQUEST_FAILED: down' });
  const odd = await loadSystemChoices(async () => ({ ok: true, value: { systems: [] } }));
  assert.deepEqual(odd.choices, [{ system: 'local', remoteId: null }]);
  assert.ok(odd.problem);
});

// B3
test('loadSystemChoices asks listRemotes once per non-local System and never for local; one failed request leaves the others listed', async () => {
  const asked = [];
  const out = await loadSystemChoices(async (msg) => {
    asked.push(msg);
    if (msg.op === 'listSystems') return { ok: true, value: rows };
    if (msg.system === 'docker') return { ok: false, code: 'REQUEST_FAILED', error: 'x' };
    return { ok: true, value: { state: 'listed', remoteIds: ['h'] } };
  });
  assert.deepEqual(asked, [{ op: 'listSystems' }, { op: 'listRemotes', system: 'docker' }, { op: 'listRemotes', system: 'ssh' }]);
  assert.equal(out.problem, null);
  assert.deepEqual(ids(out.choices), ['local/', 'docker/', 'docker/used', 'docker/listed1', 'ssh/', 'ssh/h']);
});
