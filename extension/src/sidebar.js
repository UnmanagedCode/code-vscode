'use strict';
// The activity-bar view: cc's side bar page in a WebviewView: the Conductors lens, plus the Projects lens scoped to this window
// while the window is mapped to a cc System. It tells the host which session to open and is told which one is active and the
// Projects-lens scope (contract: ccContract.js).

const { createWebviewChannel } = require('./webviewChannel');
const { RELAY_READY_TIMEOUT_MS } = require('./tab');
const { encode, decode, encodeProjectsScope, TYPES } = require('./ccContract');
const { themeOf } = require('./theme');

const VIEW_ID = 'codeConductor.sidebar';

/**
 * deps: {vscode, extensionUri, randomBytes(n), getTheme(), endpoints() (async, as endpoints.js), onOpenSession({sessionId, rootSessionId}),
 * relayTimeoutMs, scope — windowScope.js ({current(), onDidChange(fn)}: this window's Projects-lens scope, null while unmapped)}.
 * Returns {VIEW_ID, provider, setActive(sid | null), request(msg), dispose()}.
 */
function createSidebar({ vscode, extensionUri, randomBytes, getTheme, endpoints, onOpenSession, scope, relayTimeoutMs = RELAY_READY_TIMEOUT_MS }) {
  let channel = null;
  let loaded = false;
  let active = null;
  // Whether the page now in the frame was loaded with a scope, i.e. with the Projects lens.
  let withProjects = false;
  // Counts connects, so a superseded one does not load.
  let gen = 0;
  let channelWaiters = [];
  const subs = new Set();

  async function connect(ch) {
    loaded = false;
    const g = ++gen;
    let ep;
    try {
      ep = await endpoints();
      if (ch.isDisposed() || g !== gen) return;
      const s = scope.current();
      withProjects = s !== null;
      ch.load({ ccOrigin: ep.ccOrigin, relayUrl: ep.relayUrl, documentUrl: ep.sidebarUrl(s) });
      await ch.whenReady(relayTimeoutMs);
    } catch (e) {
      if (ch.isDisposed() || g !== gen) return;
      ch.showMessage(ep && e?.message === 'relay not ready' ? `cc is not reachable from the side bar at ${ep.serverUrl}.` : `Could not open the side bar: ${e?.message ?? e}`);
    }
  }

  const provider = {
    resolveWebviewView(view) {
      const { webview } = view;
      webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'media')] };
      const ch = createWebviewChannel({ vscode, extensionUri, randomBytes, webview, getTheme });
      channel = ch;
      for (const w of channelWaiters) w();
      channelWaiters = [];
      ch.on('connect', () => { void connect(ch); });
      // cc re-reads only the URL's scope when it reloads itself, so both messages follow every load.
      ch.on('ccLoad', () => {
        loaded = true;
        ch.toCc(encode(TYPES.activeSession, { sessionId: active }));
        const s = withProjects ? scope.current() : null;
        if (s) ch.toCc(encodeProjectsScope(s));
      });
      ch.on('cc', (data) => {
        const opened = decode(data, [TYPES.openSession]);
        if (opened) onOpenSession(opened);
      });
      const themeSub = vscode.window.onDidChangeActiveColorTheme((e) => ch.setTheme(themeOf(vscode, e.kind)));
      subs.add(themeSub);
      view.onDidDispose(() => {
        themeSub.dispose();
        subs.delete(themeSub);
        ch.markDisposed();
        if (channel === ch) channel = null;
      });
      void connect(ch);
    },
  };

  subs.add(scope.onDidChange((next) => {
    if (!channel) return;
    // A change of lens set needs a new URL; otherwise the scope is re-sent in place (before the first load, the load sends it).
    if ((next !== null) !== withProjects) void connect(channel);
    else if (next && loaded) channel.toCc(encodeProjectsScope(next));
  }));

  /** Waits up to relayTimeoutMs for the view to be resolved. */
  function viewResolved() {
    if (channel) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => { clearTimeout(timer); resolve(); };
      const timer = setTimeout(() => { channelWaiters = channelWaiters.filter((w) => w !== done); resolve(); }, relayTimeoutMs);
      channelWaiters.push(done);
    });
  }

  return {
    VIEW_ID,
    provider,
    /** The session the last-active tab shows; sent to the page once it has loaded (and again after each load). */
    setActive(sid) {
      if (sid === active) return;
      active = sid;
      if (channel && loaded) channel.toCc(encode(TYPES.activeSession, { sessionId: active }));
    },
    /**
     * One relay request on behalf of the host (the extension host makes no API calls itself): reveals the view when it is not
     * resolved yet, waits for its relay, then asks. Always resolves to {ok, ...}.
     */
    async request(msg) {
      if (!channel) {
        try { await vscode.commands.executeCommand(`${VIEW_ID}.focus`); } catch { /* reported below when no view appears */ }
        await viewResolved();
      }
      const ch = channel;
      if (!ch) return { ok: false, code: 'REQUEST_FAILED', error: 'the cc side bar did not open' };
      try {
        await ch.whenReady(relayTimeoutMs);
      } catch {
        return { ok: false, code: 'RELAY_TIMEOUT', error: 'cc is not reachable from the side bar' };
      }
      return ch.request(msg);
    },
    dispose() { for (const s of subs) s.dispose(); subs.clear(); },
  };
}

module.exports = { VIEW_ID, createSidebar };
