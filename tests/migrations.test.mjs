import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { upgradePanelState } = createRequire(import.meta.url)('../extension/src/migrations.js');

// Invariant B3: a pre-upgrade panel (which showed only top-level conductors) restores as its own tree; nothing else changes.
test('a state with a session and no tree gets the session as its root', () => {
  assert.deepEqual(upgradePanelState({ sessionId: 's1' }), { sessionId: 's1', rootSessionId: 's1' });
});

test('the current shape, null states and unbound states are left alone, and the upgrade is idempotent', () => {
  const current = { sessionId: 'w1', rootSessionId: 's1' };
  assert.deepEqual(upgradePanelState(current), current);
  assert.deepEqual(upgradePanelState({ sessionId: null, rootSessionId: null }), { sessionId: null, rootSessionId: null });
  assert.deepEqual(upgradePanelState({ sessionId: null }), { sessionId: null });
  assert.equal(upgradePanelState(undefined), undefined);
  assert.equal(upgradePanelState(null), null);
  const once = upgradePanelState({ sessionId: 's1' });
  assert.deepEqual(upgradePanelState(once), once);
});
