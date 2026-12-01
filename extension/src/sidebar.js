'use strict';
// The activity-bar view: cc's side bar page (Conductors lens) in a WebviewView. It tells the host which session to open and
// is told which one is active (contract: ccContract.js).

const { createWebviewChannel } = require('./webviewChannel');
const { RELAY_READY_TIMEOUT_MS } = require('./tab');
const { encode, decode, TYPES } = require('./ccContract');
const { themeOf } = require('./theme');

const VIEW_ID = 'codeConductor.sidebar';

/**
 * deps: {vscode, extensionUri, randomBytes(n), getTheme(), endpoints() (async, as endpoints.js), onOpenSession({sessionId, rootSessionId}),
 * relayTimeoutMs}. Returns {VIEW_ID, provider, setActive(sid | null), dispose()}.
 */
function createSidebar({ vscode, extensionUri, randomBytes, getTheme, endpoints, onOpenSession, relayTimeoutMs = RELAY_READY_TIMEOUT_MS }) {
  let channel = null;
  let loaded = false;
  let active = null;
  const subs = new Set();

  async function connect(ch) {
    loaded = false;
    let ep;
    try {
      ep = await endpoints();
      if (ch.isDisposed()) return;
      ch.load({ ccOrigin: ep.ccOrigin, relayUrl: ep.relayUrl, documentUrl: ep.sidebarUrl });
      await ch.whenReady(relayTimeoutMs);
    } catch (e) {
      if (ch.isDisposed()) return;
      ch.showMessage(ep && e?.message === 'relay not ready' ? `cc is not reachable from the side bar at ${ep.serverUrl}.` : `Could not open the side bar: ${e?.message ?? e}`);
    }
  }

  const provider = {
    resolveWebviewView(view) {
      const { webview } = view;
      webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'media')] };
      const ch = createWebviewChannel({ vscode, extensionUri, randomBytes, webview, getTheme });
      channel = ch;
      ch.on('connect', () => { void connect(ch); });
      ch.on('ccLoad', () => { loaded = true; ch.toCc(encode(TYPES.activeSession, { sessionId: active })); });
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

  return {
    VIEW_ID,
    provider,
    /** The session the last-active tab shows; sent to the page once it has loaded (and again after each load). */
    setActive(sid) {
      if (sid === active) return;
      active = sid;
      if (channel && loaded) channel.toCc(encode(TYPES.activeSession, { sessionId: active }));
    },
    dispose() { for (const s of subs) s.dispose(); subs.clear(); },
  };
}

module.exports = { VIEW_ID, createSidebar };
