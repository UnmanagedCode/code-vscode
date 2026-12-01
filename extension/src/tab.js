'use strict';
// One cc tab's lifecycle: loading the relay and document for a session tree, following the session the embedded cc shows,
// the connected / view-only / ended / error states, and what a chip write's outcome does to them. Which tab exists and who
// gets chips is tabs.js's.

const { encode, TYPES } = require('./ccContract');

const RELAY_READY_TIMEOUT_MS = 15_000;

/**
 * deps:
 *   vscode — window.showErrorMessage / showWarningMessage / showInformationMessage
 *   view — this tab's createTabView
 *   writer — this tab's chip writer (enable, disable, dispose)
 *   endpoints() — async {serverUrl, ccOrigin, relayUrl, documentUrl(sid)}
 *   onState(tab) — the tab's state changed
 *   onUnbound(tab, root) — the tab let go of its tree `root` (ended, or failed to connect)
 *   pushTo(tab) — bring the tab's chip up to date (forced; the registry skips hidden tabs)
 */
function createTab({ vscode, view, writer, endpoints, onState, onUnbound, pushTo }) {
  // Bumped when the tab closes; a start/bind/load that began earlier abandons its remaining steps.
  let generation = 0;
  let disposed = false;
  let relay = false;
  // The page shown while no session is bound, and the ids the panel keeps in its state across a reload.
  let notice = null;
  let persisted = { sessionId: null, rootSessionId: null };
  // Whether the cc frame has loaded since the document was last (re)set, and the session asked for before that.
  let loaded = false;
  let queued = null;

  // `root` is the session tree the tab belongs to (null while unbound); `sid` is the session of it the cc frame shows.
  const tab = {
    view, writer, sid: null, root: null, state: null, label: null,
    hasRelay: () => relay && !view.isDisposed(),
  };

  function setState(next) {
    const changed = !tab.state || tab.state.kind !== next.kind || tab.state.code !== next.code;
    tab.state = next;
    onState(tab);
    return changed;
  }

  function release() {
    const old = tab.root;
    tab.sid = null;
    tab.root = null;
    writer.disable();
    if (old) onUnbound(tab, old);
  }

  // The connection failed: the panel keeps its session in its state, so a reload retries it.
  function fail(code, text, show) {
    if (tab.root) persisted = { sessionId: tab.sid, rootSessionId: tab.root };
    release();
    relay = false;
    loaded = false;
    notice = text;
    setState({ kind: 'error', code });
    view.showMessage(text, persisted.sessionId, persisted.rootSessionId);
    if (show) show();
  }

  async function relayReady(ep) {
    try {
      await view.whenReady(RELAY_READY_TIMEOUT_MS);
      relay = true;
      return true;
    } catch {
      // A tab closed mid-connect is the user's doing, not an unreachable cc.
      if (view.isDisposed()) return false;
      fail('RELAY_TIMEOUT', 'cc is not reachable from the tab.', () => vscode.window.showErrorMessage(
        `cc: the cc tab could not reach ${ep.serverUrl} through the extension's proxy. Check that cc is running there, that the code-vscode plugin is enabled in cc (Settings → Plugins; a disabled plugin answers 404), `
        + 'and that it needs no login.',
      ));
      return false;
    }
  }

  async function labelOf(sid) {
    const list = await view.request({ op: 'listConductors' });
    // A conductor still pristine is not listed, so absence says nothing about whether it lives.
    const row = list.ok ? list.value.find((c) => c.sessionId === sid) : null;
    return row?.displayLabel ?? sid.slice(0, 8);
  }

  function showConnected(label) {
    tab.label = label;
    relay = true;
    notice = null;
    persisted = { sessionId: null, rootSessionId: null };
    view.setTitle(`cc: ${label}`);
    setState({ kind: 'connected' });
    writer.enable();
    pushTo(tab);
  }

  Object.assign(tab, {
    /**
     * Loads the relay and the document for `sid` (a session of the tree `root`) into the panel, then connects; the tab is
     * labelled with the root's name from cc unless `label` is given.
     */
    async start(sid, root, label = null) {
      const g = generation;
      const stale = () => g !== generation || view.isDisposed();
      tab.sid = sid;
      tab.root = root;
      loaded = false;
      queued = null;
      setState({ kind: 'connecting' });
      try {
        const ep = await endpoints();
        if (stale()) return;
        view.load({ ccOrigin: ep.ccOrigin, relayUrl: ep.relayUrl, documentUrl: ep.documentUrl(sid), sessionId: sid, rootSessionId: root });
        relay = false;
        if (!(await relayReady(ep)) || stale()) return;
        const name = label ?? await labelOf(root);
        if (stale()) return;
        showConnected(name);
      } catch (e) {
        if (!stale() && tab.root === root) fail('REQUEST_FAILED', 'Could not start the session.');
        throw e;
      }
    },

    /** Shows `sid` (a session of the tree `root`) in a panel whose relay is already loaded, and connects. */
    async bind(sid, root, label) {
      const g = generation;
      tab.sid = sid;
      tab.root = root;
      loaded = false;
      queued = null;
      setState({ kind: 'connecting' });
      try {
        const ep = await endpoints();
        if (g !== generation || view.isDisposed()) return;
        view.setDocument(ep.documentUrl(sid), { sessionId: sid, rootSessionId: root });
        showConnected(label);
      } catch (e) {
        if (g === generation && tab.root === root) fail('REQUEST_FAILED', 'Could not show the session.');
        throw e;
      }
    },

    /** Asks the cc frame to show `sid`; never waits. Before the frame has loaded the request is sent on its next load. */
    navigate(sid) {
      if (!tab.root) return;
      if (loaded) view.toCc(encode(TYPES.showSession, { sessionId: sid }));
      else queued = sid;
    },

    /** The cc frame loaded: it is told which session to show, the one asked for meanwhile or else the one last reported. */
    onCcLoad() {
      loaded = true;
      if (tab.root) view.toCc(encode(TYPES.showSession, { sessionId: queued ?? tab.sid }));
      queued = null;
    },

    /** The cc frame reported the session it shows (the registry has settled which tree that is). */
    onShown({ sessionId, rootSessionId }) {
      const rekeyed = rootSessionId !== tab.root;
      // A navigation queued for the old tree must not be sent into the new one.
      if (rekeyed) queued = null;
      tab.sid = sessionId;
      tab.root = rootSessionId;
      view.saveState({ sessionId, rootSessionId });
      // A new tree: the tab carries its root's name.
      if (rekeyed) {
        const g = generation;
        void labelOf(rootSessionId).then((name) => {
          if (g !== generation || view.isDisposed() || tab.root !== rootSessionId) return;
          tab.label = name;
          view.setTitle(`cc: ${name}`);
          onState(tab);
        });
      }
    },

    /** Loads only the relay (no session), for the picker; resolves true once it is ready. */
    async loadRelay() {
      const g = generation;
      const ep = await endpoints();
      if (g !== generation || view.isDisposed()) return false;
      view.load({ ccOrigin: ep.ccOrigin, relayUrl: ep.relayUrl, sessionId: persisted.sessionId, rootSessionId: persisted.rootSessionId });
      relay = false;
      loaded = false;
      return (await relayReady(ep)) && g === generation;
    },

    /** Lets go of the session: 'ended' (its conductor is gone) or 'none' (a panel that never had one). */
    unbind(kind) {
      const label = tab.label;
      persisted = { sessionId: null, rootSessionId: null };
      release();
      relay = false;
      loaded = false;
      tab.label = null;
      view.setTitle('cc');
      if (kind === 'ended') {
        notice = 'Session ended.';
        setState({ kind: 'ended' });
        view.showMessage(notice);
        vscode.window.showWarningMessage(`cc: ${label ?? 'tab'}: session ended`);
      } else {
        notice = 'No conductor in this tab.';
        setState({ kind: 'unbound' });
        view.showMessage(notice);
      }
    },

    /** Shows the unbound page again (after the picker loaded the relay into it and ended without binding). */
    showNotice() {
      if (tab.root || notice === null || view.isDisposed()) return;
      relay = false;
      loaded = false;
      view.showMessage(notice, persisted.sessionId, persisted.rootSessionId);
    },

    /** One chip write's outcome; the state changes and notifications only on a state change. */
    async onChipResult(result) {
      // A write still in flight when the tab closed resolves for a tab that no longer exists.
      if (disposed || !tab.root || tab.state?.kind === 'connecting') return;
      if (result.ok) {
        if (tab.state.kind !== 'connected') setState({ kind: 'connected' });
        return;
      }
      if (result.code === 'SESSION_NOT_LIVE') { tab.unbind('ended'); return; }
      if (result.code === 'VIEW_ONLY') {
        if (setState({ kind: 'view-only' })) vscode.window.showInformationMessage(`cc: ${tab.label}: cc runs with --ui view or interact, so this session takes no context chip.`);
        return;
      }
      if (setState({ kind: 'error', code: result.code })) vscode.window.showWarningMessage(`cc: ${tab.label}: chip update failed (${result.code}${result.error ? `: ${result.error}` : ''}).`);
    },

    /** The relay (re)loaded while connected: bring the chip up to date. */
    onRelayReady() {
      if (tab.state?.kind === 'connected' || tab.state?.kind === 'view-only') pushTo(tab);
    },

    dispose() { disposed = true; generation += 1; writer.dispose(); },
  });

  return tab;
}

module.exports = { RELAY_READY_TIMEOUT_MS, createTab };
