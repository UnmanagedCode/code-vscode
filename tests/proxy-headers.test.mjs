import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { FRAME_ANCESTORS_POLICY, hostAdmitted, upstreamRequestHeaders, clientResponseHeaders, serializeResponseHead } = createRequire(import.meta.url)('../extension/src/proxyHeaders.js');

const UP = 'https://cc.example:8443';
const flat = (obj) => Object.entries(obj).flat();
const resp = (obj, opts) => clientResponseHeaders(flat(obj), UP, opts);
const csps = (h) => [].concat(h['content-security-policy']);

test('CSP: every frame-ancestors is removed and exactly one policy of ours is added; other directives stay byte-identical', () => {
  const h = resp({ 'Content-Security-Policy': "default-src 'self';  frame-ancestors 'self' ;img-src data:" });
  assert.deepEqual(csps(h), ["default-src 'self';img-src data:", FRAME_ANCESTORS_POLICY]);
  assert.match(FRAME_ANCESTORS_POLICY, /^frame-ancestors 'self' vscode-webview: vscode-file:$/);
});

test('CSP: a policy that was only frame-ancestors is dropped; none from upstream still gets ours; untouched policies are kept verbatim', () => {
  assert.deepEqual(csps(resp({ 'content-security-policy': "frame-ancestors 'self'" })), [FRAME_ANCESTORS_POLICY]);
  assert.deepEqual(csps(resp({ 'content-type': 'text/html' })), [FRAME_ANCESTORS_POLICY]);
  assert.deepEqual(csps(resp({ 'content-security-policy': "default-src 'none'" })), ["default-src 'none'", FRAME_ANCESTORS_POLICY]);
});

test('CSP: comma-separated policies and repeated headers are processed one by one', () => {
  const comma = resp({ 'content-security-policy': "frame-ancestors 'none', default-src 'self'; frame-ancestors 'self'" });
  assert.deepEqual(csps(comma), [" default-src 'self'", FRAME_ANCESTORS_POLICY]);
  const repeated = clientResponseHeaders(['Content-Security-Policy', "frame-ancestors 'none'", 'content-security-policy', "script-src 'self'; frame-ancestors 'self'"], UP);
  assert.deepEqual(csps(repeated), ["script-src 'self'", FRAME_ANCESTORS_POLICY]);
});

test('report-only CSP is left alone', () => {
  const value = "frame-ancestors 'none'; report-uri /r";
  assert.equal(resp({ 'content-security-policy-report-only': value })['content-security-policy-report-only'], value);
});

test('x-frame-options is dropped; repeated set-cookie and other headers pass through one by one', () => {
  const h = clientResponseHeaders(['X-Frame-Options', 'SAMEORIGIN', 'Set-Cookie', 'a=1; Path=/', 'Set-Cookie', 'b=2', 'Cache-Control', 'no-store', 'Content-Length', '5'], UP);
  assert.equal('x-frame-options' in h, false);
  assert.deepEqual(h['set-cookie'], ['a=1; Path=/', 'b=2']);
  assert.equal(h['cache-control'], 'no-store');
  assert.equal(h['content-length'], '5');
});

test('location: an absolute upstream URL becomes path-absolute; foreign, relative and other-scheme URLs are untouched', () => {
  assert.equal(resp({ location: `${UP}/plugins/x/?a=1#h` }).location, '/plugins/x/?a=1#h');
  assert.equal(resp({ location: 'https://other.example/x' }).location, 'https://other.example/x');
  assert.equal(resp({ location: 'http://cc.example:8443/x' }).location, 'http://cc.example:8443/x');
  assert.equal(resp({ location: '/rel?x=1' }).location, '/rel?x=1');
});

test('location: an upstream URL whose path starts with // (also via a backslash or ..//) is never made scheme-relative', () => {
  for (const evil of [`${UP}//evil.example/x`, `${UP}/\\evil.example/x`, `${UP}/..//evil.example/x`]) {
    const out = resp({ location: evil }).location;
    assert.ok(!out.startsWith('//'), `${evil} → ${out}`);
    assert.ok(out.startsWith(UP) || (out.startsWith('/') && !out.startsWith('//')), out);
  }
});

test('hop-by-hop response headers are dropped, including those named by Connection; upgrade keeps Upgrade and Connection', () => {
  const raw = { connection: 'keep-alive, x-private', 'keep-alive': 'timeout=5', 'transfer-encoding': 'chunked', 'x-private': '1', 'x-keep': '2' };
  const h = resp(raw);
  assert.deepEqual(Object.keys(h).filter((k) => k !== 'content-security-policy'), ['x-keep']);
  const up = resp({ upgrade: 'websocket', connection: 'Upgrade', 'sec-websocket-accept': 'k' }, { upgrade: true });
  assert.deepEqual([up.upgrade, up.connection, up['sec-websocket-accept']], ['websocket', 'Upgrade', 'k']);
});

test('serializeResponseHead writes the status line and every header value, repeats as separate lines', () => {
  assert.equal(serializeResponseHead(101, 'Switching Protocols', { upgrade: 'websocket', 'set-cookie': ['a=1', 'b=2'] }),
    'HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nset-cookie: a=1\r\nset-cookie: b=2\r\n\r\n');
});

test('Host admission: loopback names on any port and admitted authorities pass; anything else, malformed or missing is refused', () => {
  const admitted = new Set(['tunnel.example:5555']);
  for (const ok of ['127.0.0.1:50000', '127.0.0.1', 'localhost:1234', 'LOCALHOST:9', '[::1]:8080', 'tunnel.example:5555', 'Tunnel.Example:5555']) assert.equal(hostAdmitted(ok, admitted), true, ok);
  for (const bad of ['evil.example:50000', 'tunnel.example:5556', 'tunnel.example', '127.0.0.1.evil.example', 'localhost.evil.example:1', 'a@127.0.0.1', '127.0.0.1/x', '', undefined, '::::']) assert.equal(hostAdmitted(bad, admitted), false, String(bad));
});

const req = (obj, opts = {}) => upstreamRequestHeaders(flat(obj), { upstream: UP, ...opts });

test('outgoing Host is always the upstream authority', () => {
  assert.equal(req({ Host: '127.0.0.1:50000' }).host, 'cc.example:8443');
  assert.equal(req({ Host: 'tunnel.example:5555' }).host, 'cc.example:8443');
});

test('Origin becomes the upstream origin only when its authority equals the incoming Host', () => {
  assert.equal(req({ Host: '127.0.0.1:50000', Origin: 'http://127.0.0.1:50000' }).origin, UP);
  assert.equal(req({ Host: 'tunnel.example:5555', Origin: 'https://tunnel.example:5555' }).origin, UP);
});

test('a foreign Origin, another loopback port, a webview origin and null pass through unchanged; a missing Origin stays missing', () => {
  for (const origin of ['https://evil.example', 'http://127.0.0.1:50001', 'vscode-webview://abc', 'null']) {
    assert.equal(req({ Host: '127.0.0.1:50000', Origin: origin }).origin, origin, origin);
  }
  assert.equal('origin' in req({ Host: '127.0.0.1:50000' }), false);
});

test('Referer and other end-to-end request headers are untouched; hop-by-hop request headers are dropped', () => {
  const h = req({ Host: '127.0.0.1:50000', Referer: 'http://127.0.0.1:50000/x', Cookie: 'a=1', Connection: 'keep-alive', 'Transfer-Encoding': 'chunked', 'Proxy-Authorization': 'x', Upgrade: 'h2c' });
  assert.equal(h.referer, 'http://127.0.0.1:50000/x');
  assert.equal(h.cookie, 'a=1');
  for (const name of ['connection', 'transfer-encoding', 'proxy-authorization', 'upgrade']) assert.equal(name in h, false, name);
});

test('a WebSocket handshake keeps Upgrade and Connection and its Sec-WebSocket headers', () => {
  const h = req({ Host: '127.0.0.1:50000', Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Key': 'k' }, { upgrade: true });
  assert.deepEqual([h.connection, h.upgrade, h['sec-websocket-key']], ['Upgrade', 'websocket', 'k']);
});
