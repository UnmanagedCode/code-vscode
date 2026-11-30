'use strict';
// A loopback reverse proxy to one cc origin: the tab loads cc through it so every response carries the framing policy
// (see proxyHeaders.js). Node 16 APIs only (the engine's Electron).
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const { createHash } = require('node:crypto');
const { FRAME_ANCESTORS_POLICY, hostAdmitted, upstreamRequestHeaders, clientResponseHeaders, serializeResponseHead } = require('./proxyHeaders');

const BIND_ADDRESS = '127.0.0.1';
const PORT_MIN = 49152;
const PORT_MAX = 65535;
/** After a window reload the previous host may still hold the port: retry this many times, this far apart, then take any port. */
const BIND_RETRIES = 10;
const BIND_RETRY_MS = 100;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The proxy's own answers (421, 502) carry the framing policy like every other response.
function plain(res, status, text) {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-security-policy': FRAME_ANCESTORS_POLICY });
  res.end(text);
}

function rawResponse(status, text) {
  return `HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\ncontent-type: text/plain; charset=utf-8\r\nx-content-type-options: nosniff\r\ncontent-security-policy: ${FRAME_ANCESTORS_POLICY}\r\ncontent-length: ${Buffer.byteLength(text)}\r\nconnection: close\r\n\r\n${text}`;
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    const onError = (e) => { server.off('listening', onListening); reject(e); };
    const onListening = () => { server.off('error', onError); resolve(server.address().port); };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, BIND_ADDRESS);
  });
}

/**
 * Starts a proxy to `upstream` (an origin) on 127.0.0.1 and resolves to `{url, port, admit(authority), close()}`.
 * opts: preferredPort (null → any port), tls (extra options for HTTPS requests to the upstream, e.g. {ca}),
 * sleep(ms) (the retry delay), log(message).
 */
async function createProxy({ upstream, preferredPort = null, tls = {}, sleep: wait = sleep, log = console.warn }) {
  const target = new URL(upstream);
  const upstreamOrigin = target.origin;
  const secure = target.protocol === 'https:';
  const lib = secure ? https : http;
  const hostname = target.hostname.replace(/^\[|\]$/g, '');
  const admitted = new Set();
  const sockets = new Set();

  const track = (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  };

  function requestOptions(req, headers) {
    return {
      hostname, port: target.port || (secure ? 443 : 80), method: req.method, path: req.url, headers, agent: false,
      ...(secure ? { ...(net.isIP(hostname) ? {} : { servername: hostname }), ...tls } : {}),
    };
  }

  const unreachable = (e) => `cc is unreachable at ${upstreamOrigin}: ${e?.message ?? e}`;
  const refused = (req) => `code-vscode proxy: Host ${req.headers.host ?? '(none)'} not admitted`;

  const server = http.createServer((req, res) => {
    if (!hostAdmitted(req.headers.host, admitted)) { plain(res, 421, refused(req)); return; }
    const up = lib.request(requestOptions(req, upstreamRequestHeaders(req.rawHeaders, { upstream: upstreamOrigin })), (answer) => {
      res.writeHead(answer.statusCode, answer.statusMessage, clientResponseHeaders(answer.rawHeaders, upstreamOrigin));
      res.flushHeaders();
      answer.on('error', () => res.destroy());
      answer.pipe(res);
    });
    up.on('error', (e) => {
      if (!res.headersSent) plain(res, 502, unreachable(e));
      else res.destroy();
    });
    res.on('close', () => { if (!res.writableFinished) up.destroy(); });
    req.on('error', () => up.destroy());
    req.pipe(up);
  });
  server.requestTimeout = 0;
  server.on('connection', track);

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    if (!hostAdmitted(req.headers.host, admitted)) { socket.end(rawResponse(421, refused(req))); return; }
    const up = lib.request(requestOptions(req, upstreamRequestHeaders(req.rawHeaders, { upstream: upstreamOrigin, upgrade: true })));
    up.on('upgrade', (answer, upSocket, upHead) => {
      track(upSocket);
      const both = () => { socket.destroy(); upSocket.destroy(); };
      socket.on('error', both).on('close', both);
      upSocket.on('error', both).on('close', both);
      socket.write(serializeResponseHead(answer.statusCode, answer.statusMessage, clientResponseHeaders(answer.rawHeaders, upstreamOrigin, { upgrade: true })));
      if (upHead.length) socket.write(upHead);
      if (head.length) upSocket.write(head);
      socket.pipe(upSocket);
      upSocket.pipe(socket);
    });
    up.on('response', (answer) => {
      const headers = clientResponseHeaders(answer.rawHeaders, upstreamOrigin);
      headers.connection = 'close';
      socket.write(serializeResponseHead(answer.statusCode, answer.statusMessage, headers));
      answer.on('error', () => socket.destroy());
      answer.pipe(socket);
    });
    up.on('error', (e) => socket.end(rawResponse(502, unreachable(e))));
    socket.on('close', () => up.destroy());
    up.end();
  });

  let port;
  if (preferredPort == null) {
    port = await listen(server, 0);
  } else {
    for (let attempt = 0; ; attempt += 1) {
      try { port = await listen(server, preferredPort); break; } catch (e) {
        if (e.code !== 'EADDRINUSE') throw e;
        if (attempt < BIND_RETRIES) { await wait(BIND_RETRY_MS); continue; }
        log(`code-vscode proxy: port ${preferredPort} stays in use, falling back to a free port`);
        port = await listen(server, 0);
        break;
      }
    }
  }

  return {
    url: `http://${BIND_ADDRESS}:${port}`,
    port,
    /** Accepts requests whose Host is `authority` (the `host[:port]` a tunnel presents instead of the loopback one). */
    admit(authority) { admitted.add(String(authority).toLowerCase()); },
    close() {
      return new Promise((resolve) => {
        server.close(() => resolve());
        for (const socket of sockets) socket.destroy();
      });
    },
  };
}

/** The port a workspace gets by preference: stable for the same key and upstream, spread over the dynamic range. */
function preferredPortFor(portKey, upstreamOrigin) {
  const digest = createHash('sha256').update(`${portKey}\n${upstreamOrigin}`).digest();
  return PORT_MIN + (digest.readUInt32BE(0) % (PORT_MAX - PORT_MIN + 1));
}

/**
 * One proxy per upstream origin, started on first use. `portKey` (the workspace's storage URI, null in an empty window)
 * makes the port stable across reloads. `dispose()` closes them all; `for` after it rejects.
 */
function createProxies({ portKey = null, ...options } = {}) {
  const byOrigin = new Map();
  let disposed = false;
  return {
    for(serverUrl) {
      if (disposed) return Promise.reject(new Error('code-vscode proxy: disposed'));
      const origin = new URL(serverUrl).origin;
      if (!byOrigin.has(origin)) {
        const preferredPort = portKey == null ? null : preferredPortFor(portKey, origin);
        const started = createProxy({ ...options, upstream: origin, preferredPort });
        started.catch(() => byOrigin.delete(origin));
        byOrigin.set(origin, started);
      }
      return byOrigin.get(origin);
    },
    async dispose() {
      disposed = true;
      const all = [...byOrigin.values()];
      byOrigin.clear();
      await Promise.all(all.map((p) => p.then((proxy) => proxy.close(), () => {})));
    },
  };
}

module.exports = { createProxy, createProxies, preferredPortFor, BIND_RETRIES };
