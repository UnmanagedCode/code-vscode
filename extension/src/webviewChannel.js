'use strict';
// The channel to one webview (an editor tab's panel or the side bar's view): its HTML and CSP, and message routing between
// the extension and the page's `media/webview.js`. Hosts adapt panel / view concerns around it (view.js, sidebar.js).

// Above the relay's own 10 s request timeout, so the relay's answer wins when it can.
const REQUEST_TIMEOUT_MS = 12_000;

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/**
 * The webview document. `ccOrigin` + `relayUrl` embed the hidden relay frame; `documentUrl` also embeds cc; `message` shows
 * text with a Connect button. The frames carry their URLs as `data-src`: webview.js installs its listeners and then sets `src`.
 * `sessionId` and `rootSessionId` are persisted by webview.js as the panel's state so a restored tab knows its session and tree.
 * `theme` ('dark' | 'light') is what webview.js tells the cc frame. `token` is this render's secret: webview.js acts on a
 * message from the extension only when it carries it (a frame nested in cc's page cannot read the webview's DOM). Scripts need `nonce`; frames are limited to `ccOrigin`,
 * the origin of the extension's loopback proxy to cc: the only origin the webview itself frames (the plugin views nested in cc's
 * document are framed by cc's own page and governed by the proxy's frame-ancestors).
 */
function renderHtml({ nonce, token = '', cspSource, scriptUri, ccOrigin = null, relayUrl = null, documentUrl = null, message = null, sessionId = null, rootSessionId = null, theme = null }) {
  const csp = [
    "default-src 'none'",
    `frame-src ${ccOrigin ?? "'none'"}`,
    `script-src 'nonce-${nonce}'`,
    `style-src ${cspSource} 'unsafe-inline'`,
  ].join('; ');
  const ccSrc = documentUrl ? ` data-src="${escapeHtml(documentUrl)}"` : '';
  const frames = ccOrigin
    ? `<iframe id="cc"${ccSrc} title="cc"></iframe><iframe id="relay" data-src="${escapeHtml(relayUrl)}" title="relay" hidden></iframe>`
    : '';
  const notice = message === null ? '' : `<main><p>${escapeHtml(message)}</p><button id="connect">Connect</button></main>`;
  // The frames are display:block: an inline 100%-tall iframe leaves a baseline gap that makes the document scroll.
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<style>html,body{height:100%;margin:0;padding:0}iframe{display:block;border:0;width:100%;height:100%}iframe[hidden]{display:none}main{padding:12px}</style>
</head><body data-cc-origin="${escapeHtml(ccOrigin ?? '')}" data-session-id="${escapeHtml(sessionId ?? '')}" data-root-session-id="${escapeHtml(rootSessionId ?? '')}" data-theme="${escapeHtml(theme ?? '')}" data-token="${escapeHtml(token)}">${notice}${frames}<script nonce="${nonce}" src="${escapeHtml(scriptUri)}"></script></body></html>`;
}

const newNonce = (randomBytes) => randomBytes(16).toString('hex');

/**
 * deps: {vscode, extensionUri, randomBytes(n), webview, getTheme()}.
 * Events (`on(name, fn)`): ready, connect, ccLoad, cc(data) — the raw object the cc frame posted (the webview forwards only
 * messages from the cc frame itself, on cc's origin; contract decoding is the receiver's).
 */
function createWebviewChannel({ vscode, extensionUri, randomBytes, webview, getTheme }) {
  let ready = false;
  let disposed = false;
  // The secret of the page last rendered; every message to the webview carries it.
  let token = '';
  let readyWaiters = [];
  const pending = new Map();
  let nextReq = 1;
  const listeners = { ready: [], connect: [], ccLoad: [], cc: [] };
  const emit = (name, arg) => { for (const fn of listeners[name]) fn(arg); };
  const notOpen = () => ({ ok: false, code: 'REQUEST_FAILED', error: 'the cc tab is not open' });

  function resetChannel() {
    ready = false;
    for (const [id, entry] of pending) { clearTimeout(entry.timer); entry.resolve({ ok: false, code: 'REQUEST_FAILED', error: 'the cc tab reloaded or closed' }); pending.delete(id); }
  }

  const post = (msg) => webview.postMessage({ ...msg, token });

  function render(args) {
    if (disposed) throw new Error('the cc tab is not open');
    resetChannel();
    token = newNonce(randomBytes);
    webview.html = renderHtml({
      nonce: newNonce(randomBytes),
      token,
      cspSource: webview.cspSource,
      scriptUri: webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', 'webview.js')).toString(),
      theme: getTheme(),
      ...args,
    });
  }

  webview.onDidReceiveMessage((msg) => {
    if (msg?.type === 'relayReady') {
      ready = true;
      for (const w of readyWaiters) w.resolve();
      readyWaiters = [];
      emit('ready');
    } else if (msg?.type === 'relayResult') {
      const entry = pending.get(msg.msg?.reqId);
      if (entry) { pending.delete(msg.msg.reqId); clearTimeout(entry.timer); entry.resolve(msg.msg); }
    } else if (msg?.type === 'connect') {
      emit('connect');
    } else if (msg?.type === 'ccLoad') {
      emit('ccLoad');
    } else if (msg?.type === 'ccMessage') {
      emit('cc', msg.data);
    }
  });

  return {
    on(name, fn) { listeners[name].push(fn); },
    isDisposed() { return disposed; },
    /** The host's webview is gone: pending requests fail, waiters reject. A later `load` is refused. */
    markDisposed() {
      if (disposed) return;
      disposed = true;
      resetChannel();
      for (const w of readyWaiters) w.reject(new Error('the cc tab closed'));
      readyWaiters = [];
    },
    /** Loads the relay (and cc, when `documentUrl` is given) for `ccOrigin`; the ids are persisted as the webview's state. */
    load({ ccOrigin, relayUrl, documentUrl = null, sessionId = null, rootSessionId = null }) { render({ ccOrigin, relayUrl, documentUrl, sessionId, rootSessionId }); },
    /** Shows text with a Connect button and no frames; the ids keep a session in the state across a reload. */
    showMessage(message, sessionId = null, rootSessionId = null) { if (!disposed) render({ message, sessionId, rootSessionId }); },
    /** Points the cc frame at `url` and persists the ids; the relay frame must already be loaded for the same origin. */
    setDocument(url, { sessionId = null, rootSessionId = null } = {}) {
      if (disposed) throw new Error('the cc tab is not open');
      post({ type: 'showDocument', url, sessionId, rootSessionId });
    },
    /** Tells the webview to switch the cc frame to `theme` ('dark' | 'light'), no reload. */
    setTheme(theme) { if (!disposed) post({ type: 'theme', theme }); },
    /** Posts `data` (a contract message) to the cc frame. */
    toCc(data) { if (!disposed) post({ type: 'toCc', data }); },
    /** Persists the session and its tree as the webview's state, without a reload. */
    saveState({ sessionId, rootSessionId }) { if (!disposed) post({ type: 'saveState', sessionId, rootSessionId }); },
    /** Resolves once the relay frame reports ready; rejects after `ms` or when the webview closes. */
    whenReady(ms) {
      if (ready) return Promise.resolve();
      return new Promise((resolve, reject) => {
        const waiter = { resolve: () => { clearTimeout(timer); resolve(); }, reject: (e) => { clearTimeout(timer); reject(e); } };
        const timer = setTimeout(() => { readyWaiters = readyWaiters.filter((w) => w !== waiter); reject(new Error('relay not ready')); }, ms);
        readyWaiters.push(waiter);
      });
    },
    /** One relay request; always resolves to {ok, ...}. */
    request(msg) {
      if (disposed) return Promise.resolve(notOpen());
      const reqId = String(nextReq++);
      return new Promise((resolve) => {
        const timer = setTimeout(() => { pending.delete(reqId); resolve({ ok: false, code: 'REQUEST_FAILED', error: 'the relay did not answer' }); }, REQUEST_TIMEOUT_MS);
        pending.set(reqId, { resolve, timer });
        post({ type: 'relayRequest', msg: { ...msg, reqId } });
      });
    },
  };
}

module.exports = { REQUEST_TIMEOUT_MS, renderHtml, createWebviewChannel };
