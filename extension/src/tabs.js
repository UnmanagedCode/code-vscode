'use strict';
// The cc tabs of a window: which exist, which session tree each shows, the picker and side bar requests that open,
// reveal or navigate them, the chip fan-out to the eligible ones, the file links they hand over, the active session, and the status bar.

const { createPanel, createTabView } = require('./view');
const { createTab } = require('./tab');
const { createRecency, newTabColumn } = require('./placement');
const { createChipWriter } = require('./chipWriter');
const { endpoints } = require('./endpoints');
const { pickerItems, pickConductor } = require('./picker');
const { themeOf, currentTheme } = require('./theme');
const { upgradePanelState } = require('./migrations');
const { TYPES, decode, decodeLinkOpen, encodeLinkOpenResult, isTopLevel } = require('./ccContract');

const STATUS_TEXT = {
  connecting: () => 'cc: connecting',
  connected: (tab) => `cc: ${tab.label}`,
  unbound: () => 'cc: no conductor',
  'view-only': () => 'cc: view-only (no chip)',
  ended: () => 'cc: session ended',
  error: (tab) => `cc: ${tab.state.code}`,
};

/**
 * deps:
 *   vscode — window.createWebviewPanel / showQuickPick / showErrorMessage / createStatusBarItem and the tabs' own needs
 *   extensionUri, randomBytes(n)
 *   getServerUrl() — the codeConductor.serverUrl setting
 *   extensionKind — vscode.ExtensionKind of the side this extension runs on; passed to endpoints
 *   proxies — the loopback proxies (proxy.js createProxies); passed to endpoints
 *   vscode.window.onDidChangeActiveColorTheme — every tab, hidden or not, is told the new theme
 *   source — chipSync's refresh() and latestShown(column)
 *   takeLegacySessionId() — migrations: the session of the pre-upgrade single tab, once
 *   opener — openLink.js createLinkOpener: `open(target, tabColumn)` → 'handled' | 'declined', for a tab's `linkOpen`
 * A tab shows one session tree (keyed by its root session: the topmost non-conducted ancestor) and follows the session the
 * embedded cc reports; at most one tab per tree.
 */
function createTabs({ vscode, extensionUri, randomBytes, getServerUrl, extensionKind, proxies, source, takeLegacySessionId, opener }) {
  const getTheme = () => currentTheme(vscode);
  const bar = vscode.window.createStatusBarItem();
  bar.command = 'codeConductor.open';
  // Every tab, in creation order; byRoot holds the bound ones — at most one tab per tree.
  const all = new Set();
  const byRoot = new Map();
  const activeListeners = [];
  let reportedActive = null;
  const recency = createRecency();
  let picking = false;

  /**
   * Reports the session the last-active tab shows (null when none) to the listeners, when it changed. Evaluated at the end of
   * the current turn, so a tab adopted and bound in one go never reports a moment without a session.
   */
  let activeQueued = false;
  function refreshActive() {
    if (activeQueued) return;
    activeQueued = true;
    queueMicrotask(() => {
      activeQueued = false;
      const sid = recency.latest()?.sid ?? null;
      if (sid === reportedActive) return;
      reportedActive = sid;
      for (const fn of activeListeners) fn(sid);
    });
  }

  function refreshBar() {
    const last = recency.latest();
    bar.text = last ? STATUS_TEXT[last.state?.kind ?? 'unbound'](last) : 'cc: no tab open';
    bar.show();
    refreshActive();
  }

  /** The tab owns `root`, and releases any tree it held before. */
  function claim(tab, root) {
    for (const [r, t] of byRoot) if (t === tab) byRoot.delete(r);
    byRoot.set(root, tab);
  }

  /** A tab takes chips only while it shows a top-level session: the chip goes to its root, which is that session. */
  const eligible = (tab) => !!tab.root && isTopLevel({ sessionId: tab.sid, rootSessionId: tab.root });

  const reportFailure = (e) => vscode.window.showErrorMessage(`cc: ${e?.message ?? e}`);

  /** A visible tab gets the current chip, forced past the file-chip dedupe; a hidden one gets nothing by any path. */
  function pushTo(tab) {
    if (!tab.view.isVisible() || !eligible(tab)) return;
    const chip = source.refresh();
    if (chip) tab.writer.offer(chip, { force: true });
  }

  /** A tab shown again gets the chip it missed, when the editor that produced it is still visible beside it. */
  function catchUp(tab) {
    if (!eligible(tab)) return;
    const chip = source.latestShown(tab.view.viewColumn());
    if (chip && !tab.writer.has(chip.seq)) tab.writer.offer(chip); // not forced: the file-key dedupe keeps a × on a file chip
  }

  function adopt(panel) {
    const view = createTabView({ vscode, extensionUri, randomBytes, panel, getTheme });
    let tab;
    const writer = createChipWriter({
      send: (message) => (tab.root ? view.request({ ...message, sid: tab.root }) : Promise.resolve({ ok: false, code: 'SESSION_NOT_LIVE' })),
      onResult: (result) => tab.onChipResult(result),
    });
    tab = createTab({
      vscode, view, writer,
      endpoints: () => endpoints({ vscode, getServerUrl, getTheme, extensionKind, proxies }),
      onState: refreshBar,
      onUnbound: (t, root) => { if (byRoot.get(root) === t) byRoot.delete(root); },
      pushTo,
    });
    all.add(tab);
    recency.add(tab, { active: panel.active });
    view.on('ready', () => tab.onRelayReady());
    view.on('connect', () => { void open({ target: tab }); });
    view.on('ccLoad', () => tab.onCcLoad());
    view.on('cc', (data) => {
      const link = decodeLinkOpen(data);
      if (link) {
        // Answered from this tab's own channel; the file opens beside this tab.
        void opener.open(link.target, view.viewColumn()).then((result) => view.toCc(encodeLinkOpenResult(link.reqId, result)));
        return;
      }
      const shown = tab.root ? decode(data, [TYPES.sessionShown]) : null;
      if (shown) onShown(tab, shown);
    });
    let shown = view.isVisible();
    view.on('viewState', ({ active, visible }) => {
      if (active) { recency.touch(tab); refreshBar(); }
      const becameVisible = visible && !shown;
      shown = visible;
      if (becameVisible) catchUp(tab);
    });
    view.on('close', () => {
      tab.dispose();
      all.delete(tab);
      for (const [root, t] of byRoot) if (t === tab) byRoot.delete(root);
      recency.remove(tab);
      refreshBar();
    });
    refreshBar();
    return tab;
  }

  /** The tab's cc frame reported the session it shows. */
  function onShown(tab, shown) {
    const { sessionId, rootSessionId } = shown;
    if (rootSessionId === tab.root) {
      const wasEligible = eligible(tab);
      tab.onShown(shown);
      if (!wasEligible && eligible(tab) && tab.view.isVisible()) catchUp(tab);
    } else {
      const owner = byRoot.get(rootSessionId);
      if (owner && owner !== tab) {
        // The tree already has a tab, which wins (as on restore).
        owner.view.reveal();
        if (owner.sid !== sessionId) owner.navigate(sessionId);
        tab.view.dispose();
        return;
      }
      // A new top-level session in this tab is a bind to a new tree.
      claim(tab, rootSessionId);
      tab.writer.disable();
      tab.writer.enable();
      tab.onShown(shown);
      pushTo(tab);
    }
    refreshActive();
  }

  /** Reveals the tab of a tree, showing `sid` in it. */
  function showIn(tab, sid) {
    tab.view.reveal();
    if (tab.sid !== sid) tab.navigate(sid);
  }

  /** Binds an unbound tab whose relay is loaded. A tree that already has a tab reveals that tab instead. */
  async function bindTab(tab, sid, label) {
    const existing = byRoot.get(sid);
    if (existing && existing !== tab) { showIn(existing, sid); return; }
    claim(tab, sid);
    await tab.bind(sid, sid, label);
  }

  /** The column a new tab opens in (see placement.js); undefined means beside the active editor. */
  const placement = (pred) => newTabColumn(recency, pred);

  /** A new tab in `column` (beside the active editor when undefined), created bound to `sid`, a session of the tree `root`. */
  async function openNew(sid, root, label, column) {
    const tab = adopt(createPanel(vscode, extensionUri, column));
    claim(tab, root);
    await tab.start(sid, root, label);
  }

  const readyTabs = () => [...all].filter((t) => t.hasRelay());

  function pickHost() {
    const ready = readyTabs();
    const last = recency.latest((t) => ready.includes(t));
    return last ?? ready.at(-1) ?? null;
  }

  /**
   * The picker: lists conductors through a ready tab's relay (the one given as `target`, else the last-active, else any,
   * else a new one) and opens, reveals or rebinds a tab for the pick. `fromCcTabButton`: the call came from a cc tab's
   * title button, so only visible cc tabs count for placement, and a visible unbound one is the target.
   */
  async function open({ target = null, fromCcTabButton = false } = {}) {
    if (picking) return;
    picking = true;
    let pred;
    if (fromCcTabButton) {
      const clicked = recency.latest((t) => t.view.isVisible());
      if (clicked) {
        pred = (t) => t.view.isVisible();
        if (!clicked.root && !target) target = clicked;
      }
    }
    let host = target ?? pickHost();
    const transient = !host;
    try {
      if (transient) host = adopt(createPanel(vscode, extensionUri, placement(pred)));
      const done = () => {
        if (transient) host.view.dispose();
        else host.showNotice();
      };
      if (!host.hasRelay() && !(await host.loadRelay())) { if (transient && !host.view.isDisposed()) host.view.dispose(); return; }

      const list = await host.view.request({ op: 'listConductors' });
      if (host.view.isDisposed()) return;
      if (!list.ok) {
        vscode.window.showErrorMessage(`cc: could not list conductors (${list.code}: ${list.error ?? ''}).`);
        done();
        return;
      }
      const pick = await pickConductor(vscode, pickerItems(list.value, [...byRoot].map(([root, t]) => ({ sid: root, label: t.label ?? root.slice(0, 8) }))));
      if (host.view.isDisposed()) return;
      if (!pick) { done(); return; }

      let sid = pick.sessionId;
      let label = pick.label;
      if (pick.isNew) {
        const made = await host.view.request({ op: 'newConductor' });
        if (host.view.isDisposed()) return;
        if (!made.ok) {
          vscode.window.showErrorMessage(`cc: could not start a conductor (${made.code}: ${made.error ?? ''}).`);
          done();
          return;
        }
        sid = made.value.sessionId;
        label = 'New conductor';
      }
      const existing = byRoot.get(sid);
      if (existing) {
        showIn(existing, sid);
        if (existing !== host) done();
      } else if (!host.root && (host === target || transient || host.view.viewColumn() === placement(pred))) {
        await bindTab(host, sid, label);
      } else {
        await openNew(sid, sid, label, placement(pred));
        if (!host.root) done();
      }
    } catch (e) {
      reportFailure(e);
      // A transient host that never got a session would be a blank tab.
      if (transient && host && !host.root && !host.view.isDisposed()) host.view.dispose();
    } finally { picking = false; }
  }

  // Hidden panels keep their context (retainContextWhenHidden), so every tab gets the message.
  const themeSub = vscode.window.onDidChangeActiveColorTheme((e) => {
    const theme = themeOf(vscode, e.kind);
    for (const tab of all) tab.view.setTheme(theme);
  });

  refreshBar();

  return {
    open,
    /** Chips go to tabs that are visible right now and show a top-level session; a hidden tab catches up when shown (see catchUp). */
    onChip(chip) {
      for (const tab of all) if (eligible(tab) && tab.view.isVisible()) tab.writer.offer(chip);
    },
    /** A session of the tree `root` was asked for (the side bar): its tab is revealed and navigated, or one opens on it. */
    async openSession({ sessionId, rootSessionId }) {
      const owner = byRoot.get(rootSessionId);
      if (owner) { showIn(owner, sessionId); return; }
      try { await openNew(sessionId, rootSessionId, null, placement()); } catch (e) { reportFailure(e); }
    },
    /** `fn(sid | null)` whenever the session shown by the last-active tab changes. */
    onActiveSession(fn) { activeListeners.push(fn); },
    /** Registered for VIEW_TYPE so a window reload restores each tab with the session its panel state names. */
    serializer: {
      async deserializeWebviewPanel(panel, state) {
        const saved = upgradePanelState(state);
        let sid = saved?.sessionId ?? null;
        let root = saved?.rootSessionId ?? null;
        if (root && byRoot.has(root)) { panel.dispose(); return; }
        const tab = adopt(panel);
        // A panel with no state of its own (no sessionId key at all; an unbound or ended tab persists null) is the single
        // tab of the pre-upgrade extension: its session is in workspaceState, and it was a top-level conductor.
        if (!sid && !(saved && 'sessionId' in saved)) { sid = (await takeLegacySessionId()) ?? null; root = sid; }
        if (sid && root && !byRoot.has(root)) {
          claim(tab, root);
          tab.start(sid, root).catch(reportFailure);
        } else {
          tab.unbind('none');
        }
      },
    },
    dispose() { bar.dispose(); themeSub.dispose(); },
  };
}

module.exports = { createTabs };
