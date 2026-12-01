// The outer webview script: hosts the cc iframe and the hidden relay iframe, and forwards messages between the extension
// host and them. It is a trusted pipe: it knows no cc contract message, only where a message came from.
(function () {
  'use strict';
  const vscode = acquireVsCodeApi();
  const ccOrigin = document.body.dataset.ccOrigin || '';
  const relayFrame = document.getElementById('relay');
  const ccFrame = document.getElementById('cc');
  let theme = document.body.dataset.theme || null;
  // This render's secret. Messages that command the webview are accepted only with it: the extension puts it in every one,
  // and a frame nested in the cc page cannot read it from this document.
  const token = document.body.dataset.token || '';

  // The cc page's theme shim (plugin/embedTheme.mjs) listens for this and accepts it only from this window.
  const sendTheme = () => {
    if (theme && ccFrame && ccOrigin) ccFrame.contentWindow.postMessage({ type: 'code-vscode:theme', theme }, ccOrigin);
  };
  // Every load of the cc page (a reload cc starts itself included): the page's URL carries a stale theme the shim ignores
  // when it already matches, and the extension re-sends whatever the page must be told after a load.
  if (ccFrame) {
    ccFrame.addEventListener('load', () => {
      sendTheme();
      vscode.postMessage({ type: 'ccLoad' });
    });
  }

  // The panel's persisted state: VS Code hands it back to the serializer, so a restored tab knows its session and tree.
  const saveState = (sessionId, rootSessionId) => vscode.setState({ sessionId: sessionId ?? null, rootSessionId: rootSessionId ?? null });
  saveState(document.body.dataset.sessionId || null, document.body.dataset.rootSessionId || null);

  const connect = document.getElementById('connect');
  if (connect) connect.addEventListener('click', () => vscode.postMessage({ type: 'connect' }));

  const from = (ev, frame) => !!frame && ev.source === frame.contentWindow;

  window.addEventListener('message', (ev) => {
    if (from(ev, relayFrame)) {
      // Only the relay page, on cc's origin, speaks for the relay.
      if (ev.origin !== ccOrigin || !ev.data) return;
      if (ev.data.type === 'ready') vscode.postMessage({ type: 'relayReady' });
      else if (ev.data.type === 'result') vscode.postMessage({ type: 'relayResult', msg: ev.data });
      return;
    }
    if (from(ev, ccFrame)) {
      // The cc page's own messages go to the extension, which decodes them; nothing here acts on them.
      if (ev.origin === ccOrigin && ev.data !== null && typeof ev.data === 'object') vscode.postMessage({ type: 'ccMessage', data: ev.data });
      return;
    }

    const msg = ev.data;
    if (!msg || !token || msg.token !== token) return;
    if (msg.type === 'relayRequest' && relayFrame && ccOrigin) {
      relayFrame.contentWindow.postMessage(msg.msg, ccOrigin);
    } else if (msg.type === 'toCc' && ccFrame && ccOrigin) {
      ccFrame.contentWindow.postMessage(msg.data, ccOrigin);
    } else if (msg.type === 'theme' && (msg.theme === 'dark' || msg.theme === 'light')) {
      theme = msg.theme;
      sendTheme();
    } else if (msg.type === 'saveState') {
      saveState(msg.sessionId, msg.rootSessionId);
    } else if (msg.type === 'showDocument' && ccFrame && ccOrigin && new URL(msg.url).origin === ccOrigin) {
      ccFrame.src = msg.url;
      saveState(msg.sessionId, msg.rootSessionId);
    }
  });

  // The listeners are in place before any frame loads: the cc page may post before its load event.
  for (const frame of [ccFrame, relayFrame]) if (frame && frame.dataset.src) frame.src = frame.dataset.src;
})();
