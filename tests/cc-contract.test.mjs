import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { encode, decode, isTopLevel, sidebarParams, makeProjectsScope, encodeProjectsScope, focusParams, decodeLinkOpen, encodeLinkOpenResult, isRemoteTarget } = createRequire(import.meta.url)('../extension/src/ccContract.js');

const msg = (type, extra = {}) => ({ cc: 1, type, sessionId: 's1', rootSessionId: 'r1', ...extra });

// Invariant: strict, direction-specific decoding. Each receiver accepts only its own types.
test('decode accepts a type only for the receiver that lists it', () => {
  assert.deepEqual(decode(msg('sessionShown'), ['sessionShown']), { type: 'sessionShown', sessionId: 's1', rootSessionId: 'r1' });
  assert.deepEqual(decode(msg('openSession'), ['openSession']), { type: 'openSession', sessionId: 's1', rootSessionId: 'r1' });
  assert.equal(decode(msg('openSession'), ['sessionShown']), null);
  assert.equal(decode(msg('sessionShown'), ['openSession']), null);
  for (const t of ['openView', 'showSession', 'activeSession', 'nope', undefined]) assert.equal(decode(msg(t), ['sessionShown', 'openSession']), null, String(t));
});

test('decode rejects a wrong or missing version, non-objects, and missing, non-string or malformed ids', () => {
  const ok = ['sessionShown'];
  for (const bad of [msg('sessionShown', { cc: 2 }), msg('sessionShown', { cc: '1' }), (({ cc, ...r }) => r)(msg('sessionShown')), null, undefined, 'sessionShown', 7, [msg('sessionShown')]]) assert.equal(decode(bad, ok), null);
  for (const id of [undefined, null, 5, '', 'a b', 'a/b', 'a.b', '../x', 'é']) {
    assert.equal(decode(msg('sessionShown', { sessionId: id }), ok), null, `sessionId ${String(id)}`);
    assert.equal(decode(msg('sessionShown', { rootSessionId: id }), ok), null, `rootSessionId ${String(id)}`);
  }
  assert.ok(decode(msg('sessionShown', { sessionId: 'Ab_-9', rootSessionId: 'Ab_-9' }), ok));
});

test('decode ignores unknown fields: not rejected, not copied', () => {
  const r = decode(msg('sessionShown', { extra: 1, view: 'x' }), ['sessionShown']);
  assert.deepEqual(r, { type: 'sessionShown', sessionId: 's1', rootSessionId: 'r1' });
});

test('encode wraps the fields in the version-1 envelope, null session included', () => {
  assert.deepEqual(encode('showSession', { sessionId: 's1' }), { cc: 1, type: 'showSession', sessionId: 's1' });
  assert.deepEqual(encode('activeSession', { sessionId: null }), { cc: 1, type: 'activeSession', sessionId: null });
});

test('a session is top-level exactly when it is its own root', () => {
  assert.equal(isTopLevel({ sessionId: 'a', rootSessionId: 'a' }), true);
  assert.equal(isTopLevel({ sessionId: 'w', rootSessionId: 'a' }), false);
});

// B6: the side bar's page parameters live in one place.
test('without a scope the side bar page is the sidebar view with only the Conductors lens, no theme toggle, no hostViews and no projectsScope', () => {
  for (const p of [sidebarParams(), sidebarParams(null)]) {
    assert.equal(p.get('view'), 'sidebar');
    assert.equal(p.get('lenses'), 'conductors');
    assert.equal(p.get('themeToggle'), '0');
    assert.equal(p.has('hostViews'), false);
    assert.equal(p.has('projectsScope'), false);
  }
});

// B6
test('with a scope the side bar page lists conductors,projects and carries the scope as JSON in projectsScope', () => {
  const scope = makeProjectsScope({ system: 'docker', remoteId: null }, ['/a b', 'C:\\w']);
  const p = sidebarParams(scope);
  assert.equal(p.get('lenses'), 'conductors,projects');
  assert.deepEqual(JSON.parse(new URLSearchParams(p.toString()).get('projectsScope')), { system: 'docker', remoteId: null, paths: ['/a b', 'C:\\w'] });
  assert.equal(p.get('themeToggle'), '0');
  assert.equal(p.has('hostViews'), false);
});

// B7
test('encodeProjectsScope is the version-1 projectsScope message; null clears', () => {
  const scope = makeProjectsScope({ system: 'local', remoteId: null }, ['/w']);
  assert.deepEqual(encodeProjectsScope(scope), { cc: 1, type: 'projectsScope', scope: { system: 'local', remoteId: null, paths: ['/w'] } });
  assert.deepEqual(encodeProjectsScope(null), { cc: 1, type: 'projectsScope', scope: null });
});

// B6
test('makeProjectsScope always carries remoteId, null included, and copies paths', () => {
  const paths = ['/a'];
  const scope = makeProjectsScope({ system: 'local', remoteId: null }, paths);
  assert.ok(Object.hasOwn(scope, 'remoteId'));
  assert.equal(scope.remoteId, null);
  paths.push('/b');
  assert.deepEqual(scope.paths, ['/a']);
});

// Invariant: the tab's focus page declares exactly the link kinds the host opens, so cc asks the host first for file links only.
test('the tab\'s focus page declares hostOpens=file and nothing else', () => {
  assert.deepEqual(Object.fromEntries(focusParams()), { hostOpens: 'file' });
});

// Invariant: the side bar page declares no hostOpens, so cc never asks the side bar to open a link.
test('the side bar page parameters carry no hostOpens', () => {
  assert.equal(sidebarParams().has('hostOpens'), false);
});

const target = (extra = {}) => ({ project: 'p', worktree: null, system: 'local', remoteId: null, root: '/w/p', path: 'a.ts', absPath: '/w/p/a.ts', line: 3, endLine: 5, col: 2, endCol: 4, ...extra });
const linkOpen = (extra = {}) => ({ cc: 1, type: 'linkOpen', reqId: 'link-1', verb: 'open', kind: 'file', label: 'p/a.ts:3-5', target: target(), ...extra });

// Invariant: a well-formed linkOpen decodes to its reqId and the target fields the opener reads (the System's identity included),
// other fields dropped.
test('decodeLinkOpen accepts a version-1 file linkOpen and keeps the reqId and the target fields the host reads', () => {
  assert.deepEqual(decodeLinkOpen(linkOpen({ extra: 1 })), { reqId: 'link-1', target: { absPath: '/w/p/a.ts', system: 'local', remoteId: null, line: 3, endLine: 5, col: 2, endCol: 4 } });
  assert.deepEqual(decodeLinkOpen(linkOpen({ target: target({ system: 'docker', remoteId: 'r1', line: null, endLine: null, col: null, endCol: null }) })).target,
    { absPath: '/w/p/a.ts', system: 'docker', remoteId: 'r1', line: null, endLine: null, col: null, endCol: null });
});

// Invariant: a target without its System's identity is not a link request the host can place: rejected, never guessed local.
test('decodeLinkOpen rejects a missing, empty or non-string system', () => {
  for (const system of [undefined, null, '', 5, {}]) assert.equal(decodeLinkOpen(linkOpen({ target: target({ system }) })), null, `system ${String(system)}`);
});

// Invariant: remoteness is keyed on system, not remoteId: a non-local System's default target (remoteId null) is remote.
test('isRemoteTarget is true for every System but local, whatever the remoteId', () => {
  assert.equal(isRemoteTarget({ system: 'local', remoteId: null }), false);
  assert.equal(isRemoteTarget({ system: 'docker', remoteId: 'cc-box' }), true);
  assert.equal(isRemoteTarget({ system: 'docker', remoteId: null }), true);
  assert.equal(isRemoteTarget(decodeLinkOpen(linkOpen({ target: target({ system: 'ssh', remoteId: null }) })).target), true);
});

// Invariant: the decoder is strict on the envelope and the request: anything else is not a link request (so it is never answered).
test('decodeLinkOpen rejects another version, type, verb or kind, a malformed reqId and non-objects', () => {
  for (const bad of [linkOpen({ cc: 2 }), linkOpen({ type: 'sessionShown' }), linkOpen({ type: 'linkOpenResult' }), linkOpen({ verb: 'invoke' }), linkOpen({ kind: 'url' }), linkOpen({ kind: undefined }), null, 'linkOpen', [linkOpen()]]) {
    assert.equal(decodeLinkOpen(bad), null, JSON.stringify(bad));
  }
  for (const reqId of [undefined, null, 7, '', 'a b', 'a/b', 'a.b', 'é']) assert.equal(decodeLinkOpen(linkOpen({ reqId })), null, `reqId ${String(reqId)}`);
  assert.ok(decodeLinkOpen(linkOpen({ reqId: 'Ab_-9' })));
});

// Invariant: the opener only ever sees a usable absolute path, a string-or-null remote and positive integer lines and columns.
test('decodeLinkOpen rejects a missing or malformed target, absPath, remoteId or line/column', () => {
  for (const t of [undefined, null, 'x', []]) assert.equal(decodeLinkOpen(linkOpen({ target: t })), null, `target ${JSON.stringify(t)}`);
  for (const absPath of [undefined, null, '', 5]) assert.equal(decodeLinkOpen(linkOpen({ target: target({ absPath }) })), null, `absPath ${String(absPath)}`);
  for (const remoteId of [undefined, 5, {}]) assert.equal(decodeLinkOpen(linkOpen({ target: target({ remoteId }) })), null, `remoteId ${String(remoteId)}`);
  for (const key of ['line', 'endLine', 'col', 'endCol']) {
    for (const v of [0, -1, 1.5, '3', Number.MAX_VALUE]) assert.equal(decodeLinkOpen(linkOpen({ target: target({ [key]: v }) })), null, `${key} ${v}`);
  }
});

// Invariant: the answer is the version-1 linkOpenResult naming the request it answers.
test('encodeLinkOpenResult is the version-1 linkOpenResult for the reqId', () => {
  assert.deepEqual(encodeLinkOpenResult('link-1', 'handled'), { cc: 1, type: 'linkOpenResult', reqId: 'link-1', result: 'handled' });
  assert.deepEqual(encodeLinkOpenResult('link-2', 'declined'), { cc: 1, type: 'linkOpenResult', reqId: 'link-2', result: 'declined' });
});
