// The outer webview script: hosts the cc iframe and the hidden relay iframe,
// and forwards messages between the extension host and the relay.
(function () {
  'use strict';
  const vscode = acquireVsCodeApi();
  const ccOrigin = document.body.dataset.ccOrigin || '';
  const relayFrame = document.getElementById('relay');
  const ccFrame = document.getElementById('cc');
  let theme = document.body.dataset.theme || null;

  // The cc page's theme shim (plugin/embedTheme.mjs) listens for this and accepts it only from this window.
  const sendTheme = () => {
    if (theme && ccFrame && ccOrigin) ccFrame.contentWindow.postMessage({ type: 'code-vscode:theme', theme }, ccOrigin);
  };
  // A reload cc starts itself reopens the page with the URL's stale theme; the shim ignores this when it already matches.
  if (ccFrame) ccFrame.addEventListener('load', sendTheme);

  // The panel's persisted state: VS Code hands it back to the serializer, so a restored tab knows its session.
  vscode.setState({ sessionId: document.body.dataset.sessionId || null });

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
    // Nothing the embedded cc page posts is acted on.
    if (from(ev, ccFrame)) return;

    const msg = ev.data;
    if (!msg) return;
    if (msg.type === 'relayRequest' && relayFrame && ccOrigin) {
      relayFrame.contentWindow.postMessage(msg.msg, ccOrigin);
    } else if (msg.type === 'theme' && (msg.theme === 'dark' || msg.theme === 'light')) {
      theme = msg.theme;
      sendTheme();
    } else if (msg.type === 'showDocument' && ccFrame && ccOrigin && new URL(msg.url).origin === ccOrigin) {
      ccFrame.src = msg.url;
      vscode.setState({ sessionId: msg.sessionId ?? null });
    }
  });
})();
