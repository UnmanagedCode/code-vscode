import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { encode, decode, isTopLevel, sidebarParams } = createRequire(import.meta.url)('../extension/src/ccContract.js');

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

// Invariant B1: the side bar's page parameters live in one place.
test('the side bar page is the sidebar view with only the Conductors lens, no theme toggle, and no hostViews', () => {
  const p = sidebarParams();
  assert.equal(p.get('view'), 'sidebar');
  assert.equal(p.get('lenses'), 'conductors');
  assert.equal(p.get('themeToggle'), '0');
  assert.equal(p.has('hostViews'), false);
});
