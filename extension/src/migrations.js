'use strict';
// One-shot upgrades of state this extension owns.

// The pre-multi-tab extension kept its single session id here.
const SESSION_KEY = 'codeConductor.sessionId';

/** The session id the single pre-upgrade tab was bound to, consumed (deleted) on first read; undefined once taken. */
async function takeLegacySessionId(workspaceState) {
  const sid = workspaceState.get(SESSION_KEY);
  if (!sid) return undefined;
  await workspaceState.update(SESSION_KEY, undefined);
  return sid;
}

/**
 * A restored panel's state in the current shape `{sessionId, rootSessionId}`. A state that names a session and no tree is from
 * before tabs followed trees, when a tab showed only a top-level conductor, so the session is its own root. Idempotent.
 */
function upgradePanelState(state) {
  if (state?.sessionId && !('rootSessionId' in state)) return { ...state, rootSessionId: state.sessionId };
  return state;
}

module.exports = { SESSION_KEY, takeLegacySessionId, upgradePanelState };
