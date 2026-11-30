import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const { createProxy, createProxies, preferredPortFor, BIND_RETRIES } = createRequire(import.meta.url)('../extension/src/proxy.js');
const { FRAME_ANCESTORS_POLICY } = createRequire(import.meta.url)('../extension/src/proxyHeaders.js');

// A real proxy in front of a fake upstream, both on loopback; each test cleans up what it started.
const cleanups = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()(); });

const noSleep = async () => {};
const listen = (server, host = '127.0.0.1') => new Promise((resolve) => server.listen(0, host, () => resolve(server.address().port)));
const shut = (server) => new Promise((resolve) => { server.close(resolve); server.closeAllConnections?.(); });

async function fakeUpstream(handler, { upgrade, tlsOptions, host } = {}) {
  const server = tlsOptions ? https.createServer(tlsOptions, handler) : http.createServer(handler);
  // An upgraded socket is the handler's to close: end it when the peer does, as a WebSocket server would.
  if (upgrade) server.on('upgrade', (req, socket, head) => { socket.on('end', () => socket.end()); upgrade(req, socket, head); });
  const port = await listen(server, host);
  cleanups.push(() => shut(server));
  return { server, port };
}

async function proxyTo(upstream, options = {}) {
  const proxy = await createProxy({ upstream, sleep: noSleep, log: () => {}, ...options });
  cleanups.push(() => proxy.close());
  return proxy;
}

function call(proxy, { path = '/', method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: proxy.port, path, method, headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, rawHeaders: res.rawHeaders, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

const echo = (req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ host: req.headers.host, origin: req.headers.origin ?? null, url: req.url, method: req.method }));
};

test('every response loses X-Frame-Options and cc\'s frame-ancestors and gains ours; other CSP directives, Set-Cookie and the status pass through', async () => {
  const up = await fakeUpstream((req, res) => {
    res.writeHead(201, { 'x-frame-options': 'SAMEORIGIN', 'content-security-policy': "default-src 'self'; frame-ancestors 'self'", 'set-cookie': ['a=1', 'b=2'], location: `http://127.0.0.1:${up.port}/next?x=1` });
    res.end('hi');
  });
  const proxy = await proxyTo(`http://127.0.0.1:${up.port}`);
  const res = await call(proxy, { headers: { host: `127.0.0.1:${proxy.port}` } });
  assert.equal(res.status, 201);
  assert.equal(res.body, 'hi');
  assert.equal(res.headers['x-frame-options'], undefined);
  const policies = res.rawHeaders.flatMap((v, i) => (i % 2 === 0 && /^content-security-policy$/i.test(v) ? [res.rawHeaders[i + 1]] : []));
  assert.deepEqual(policies, ["default-src 'self'", FRAME_ANCESTORS_POLICY]);
  assert.deepEqual(res.headers['set-cookie'], ['a=1', 'b=2']);
  assert.equal(res.headers.location, '/next?x=1');
});

test('method, path with query and a request body reach cc, and cc\'s body comes back', async () => {
  const up = await fakeUpstream((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => { res.writeHead(200); res.end(`${req.method} ${req.url} ${Buffer.concat(chunks)}`); });
  });
  const proxy = await proxyTo(`http://127.0.0.1:${up.port}`);
  const res = await call(proxy, { method: 'POST', path: '/base/api/x?y=1', body: 'payload', headers: { host: `127.0.0.1:${proxy.port}` } });
  assert.equal(res.body, 'POST /base/api/x?y=1 payload');
});

test('a streamed response reaches the client while cc holds it open; the client aborting closes cc\'s side', async () => {
  let upstreamClosed;
  const closed = new Promise((resolve) => { upstreamClosed = resolve; });
  const up = await fakeUpstream((req, res) => {
    res.writeHead(200, { 'content-type': 'application/x-ndjson' });
    res.write('{"n":1}\n');
    res.on('close', upstreamClosed);
  });
  const proxy = await proxyTo(`http://127.0.0.1:${up.port}`);
  const first = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: proxy.port, path: '/', headers: { host: `127.0.0.1:${proxy.port}` }, agent: false }, (res) => {
      res.once('data', (chunk) => { resolve(chunk.toString()); req.destroy(); });
    });
    req.on('error', () => {});
    req.end();
    setTimeout(() => reject(new Error('no chunk while upstream held the response')), 3000).unref();
  });
  assert.equal(first, '{"n":1}\n');
  await closed;
});

test('cc sees its own Host; a same-origin Origin becomes cc\'s origin; foreign, webview and absent Origins are passed on as they are', async () => {
  const up = await fakeUpstream(echo);
  const proxy = await proxyTo(`http://127.0.0.1:${up.port}`);
  const own = `127.0.0.1:${proxy.port}`;
  const seen = async (origin) => JSON.parse((await call(proxy, { headers: { host: own, ...(origin ? { origin } : {}) } })).body);
  const same = await seen(`http://${own}`);
  assert.deepEqual([same.host, same.origin], [`127.0.0.1:${up.port}`, `http://127.0.0.1:${up.port}`]);
  assert.equal((await seen('https://evil.example')).origin, 'https://evil.example');
  assert.equal((await seen('vscode-webview://abc')).origin, 'vscode-webview://abc');
  assert.equal((await seen(`http://127.0.0.1:${proxy.port + 1}`)).origin, `http://127.0.0.1:${proxy.port + 1}`);
  assert.equal((await seen(null)).origin, null);
});

test('a Host that is neither loopback nor admitted gets 421 and cc is never contacted; admit() opens it', async () => {
  let hits = 0;
  const up = await fakeUpstream((req, res) => { hits += 1; echo(req, res); });
  const proxy = await proxyTo(`http://127.0.0.1:${up.port}`);
  const refused = await call(proxy, { headers: { host: 'rebind.example:80' } });
  assert.equal(refused.status, 421);
  assert.match(refused.body, /rebind\.example:80 not admitted/);
  assert.equal(hits, 0);
  proxy.admit('Rebind.example:80');
  assert.equal((await call(proxy, { headers: { host: 'rebind.example:80' } })).status, 200);
  assert.equal(hits, 1);
});

test('an unreachable cc gives 502 text naming the upstream', async () => {
  const probe = net.createServer();
  const port = await listen(probe);
  await shut(probe);
  const proxy = await proxyTo(`http://127.0.0.1:${port}`);
  const res = await call(proxy, { headers: { host: `127.0.0.1:${proxy.port}` } });
  assert.equal(res.status, 502);
  assert.match(res.headers['content-type'], /^text\/plain/);
  assert.match(res.body, new RegExp(`cc is unreachable at http://127\\.0\\.0\\.1:${port}`));
});

const handshake = (host, extra = '') => `GET /ws HTTP/1.1\r\nHost: ${host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: k\r\nSec-WebSocket-Version: 13\r\n${extra}\r\n`;

function rawClient(port, text) {
  const socket = net.connect(port, '127.0.0.1');
  const chunks = [];
  const waiters = [];
  socket.on('data', (c) => { chunks.push(c); waiters.splice(0).forEach((w) => w()); });
  socket.on('error', () => {});
  socket.write(text);
  cleanups.push(async () => socket.destroy());
  return {
    socket,
    text: () => Buffer.concat(chunks).toString(),
    until: async (pattern) => { while (!pattern.test(Buffer.concat(chunks).toString())) await new Promise((r) => waiters.push(r)); },
    closed: () => new Promise((resolve) => (socket.destroyed ? resolve() : socket.once('close', resolve))),
  };
}

test('a WebSocket upgrade is relayed both ways with the Origin rewritten for a page the proxy served; the 101 keeps its Upgrade headers', async () => {
  let seen;
  const up = await fakeUpstream(echo, {
    upgrade: (req, socket) => {
      seen = { host: req.headers.host, origin: req.headers.origin, key: req.headers['sec-websocket-key'] };
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: acc\r\n\r\n');
      socket.on('data', (d) => socket.write(d));
    },
  });
  const proxy = await proxyTo(`http://127.0.0.1:${up.port}`);
  const own = `127.0.0.1:${proxy.port}`;
  const client = rawClient(proxy.port, handshake(own, `Origin: http://${own}\r\n`));
  await client.until(/\r\n\r\n/);
  assert.match(client.text(), /^HTTP\/1\.1 101 /);
  assert.match(client.text(), /sec-websocket-accept: acc/i);
  assert.match(client.text(), /upgrade: websocket/i);
  client.socket.write('ping');
  await client.until(/ping$/);
  assert.deepEqual(seen, { host: `127.0.0.1:${up.port}`, origin: `http://127.0.0.1:${up.port}`, key: 'k' });
});

test('an upgrade with a foreign Origin reaches cc with that Origin, and cc\'s non-101 answer is relayed with the framing headers rewritten', async () => {
  let origin;
  const up = await fakeUpstream(echo, {
    upgrade: (req, socket) => {
      origin = req.headers.origin;
      socket.end("HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\ncontent-length: 2\r\nx-frame-options: SAMEORIGIN\r\ncontent-security-policy: frame-ancestors 'self'\r\n\r\nno");
    },
  });
  const proxy = await proxyTo(`http://127.0.0.1:${up.port}`);
  const client = rawClient(proxy.port, handshake(`127.0.0.1:${proxy.port}`, 'Origin: https://evil.example\r\n'));
  await client.closed();
  const text = client.text();
  assert.equal(origin, 'https://evil.example');
  assert.match(text, /^HTTP\/1\.1 403 /);
  assert.match(text, /\r\n\r\nno$/);
  assert.doesNotMatch(text, /x-frame-options/i);
  assert.match(text, /content-security-policy: frame-ancestors 'self' vscode-webview: vscode-file:/i);
});

test('an upgrade with a refused Host is answered 421 and closed without contacting cc', async () => {
  let hits = 0;
  const up = await fakeUpstream(echo, { upgrade: (req, socket) => { hits += 1; socket.destroy(); } });
  const proxy = await proxyTo(`http://127.0.0.1:${up.port}`);
  const client = rawClient(proxy.port, handshake('rebind.example'));
  await client.closed();
  assert.match(client.text(), /^HTTP\/1\.1 421 /);
  assert.equal(hits, 0);
});

test('the proxy\'s own answers (421 and 502, HTTP and upgrade) carry the framing policy and nosniff', async () => {
  const probe = net.createServer();
  const dead = await listen(probe);
  await shut(probe);
  const up = await fakeUpstream(echo);
  const alive = await proxyTo(`http://127.0.0.1:${up.port}`);
  const down = await proxyTo(`http://127.0.0.1:${dead}`);

  const refused = await call(alive, { headers: { host: 'rebind.example' } });
  const unreachable = await call(down, { headers: { host: `127.0.0.1:${down.port}` } });
  assert.deepEqual([refused.status, unreachable.status], [421, 502]);
  for (const res of [refused, unreachable]) {
    assert.equal(res.headers['content-security-policy'], FRAME_ANCESTORS_POLICY);
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
  }

  const upgradeRefused = rawClient(alive.port, handshake('rebind.example'));
  const upgradeDown = rawClient(down.port, handshake(`127.0.0.1:${down.port}`));
  await Promise.all([upgradeRefused.closed(), upgradeDown.closed()]);
  assert.match(upgradeRefused.text(), /^HTTP\/1\.1 421 /);
  assert.match(upgradeDown.text(), /^HTTP\/1\.1 502 /);
  for (const client of [upgradeRefused, upgradeDown]) {
    assert.ok(client.text().includes(`content-security-policy: ${FRAME_ANCESTORS_POLICY}\r\n`), client.text());
    assert.match(client.text(), /x-content-type-options: nosniff/i);
  }
});

const tlsOptions = {
  key: readFileSync(new URL('./fixtures/tls/test-only-key.pem', import.meta.url)),
  cert: readFileSync(new URL('./fixtures/tls/test-only-cert.pem', import.meta.url)),
};

test('an HTTPS upstream is reached with SNI and its own Host, trusting only the given CA; without it the self-signed cert gives 502', async () => {
  const sni = [];
  const up = await fakeUpstream(echo, { tlsOptions });
  up.server.on('secureConnection', (socket) => sni.push(socket.servername));
  const upstream = `https://localhost:${up.port}`;
  const trusting = await proxyTo(upstream, { tls: { ca: tlsOptions.cert } });
  const ok = await call(trusting, { headers: { host: `127.0.0.1:${trusting.port}` } });
  assert.equal(ok.status, 200);
  assert.equal(JSON.parse(ok.body).host, `localhost:${up.port}`);
  assert.deepEqual(sni, ['localhost']);
  const strict = await proxyTo(upstream);
  const bad = await call(strict, { headers: { host: `127.0.0.1:${strict.port}` } });
  assert.equal(bad.status, 502);
  assert.match(bad.body, /cc is unreachable at https:\/\/localhost/);
});

async function freePort() {
  const probe = net.createServer();
  const port = await listen(probe);
  await shut(probe);
  return port;
}

test('the preferred port is a pure function of key and upstream, in the dynamic range, and differs across them', () => {
  const a = preferredPortFor('file:///w/a', 'http://127.0.0.1:8787');
  assert.equal(a, preferredPortFor('file:///w/a', 'http://127.0.0.1:8787'));
  assert.ok(a >= 49152 && a <= 65535);
  assert.notEqual(a, preferredPortFor('file:///w/b', 'http://127.0.0.1:8787'));
  assert.notEqual(a, preferredPortFor('file:///w/a', 'https://cc.example'));
});

test('a proxy takes its preferred port again after it was closed', async () => {
  const port = await freePort();
  const first = await createProxy({ upstream: 'http://127.0.0.1:1', preferredPort: port, sleep: noSleep });
  assert.equal(first.port, port);
  await first.close();
  const second = await createProxy({ upstream: 'http://127.0.0.1:1', preferredPort: port, sleep: noSleep });
  cleanups.push(() => second.close());
  assert.equal(second.port, port);
});

test('a preferred port that frees up during the retries is taken; one that stays busy falls back to another port with one log line', async () => {
  const port = await freePort();
  const holder = net.createServer();
  await new Promise((resolve) => holder.listen(port, '127.0.0.1', resolve));
  let sleeps = 0;
  const freeing = async () => { sleeps += 1; if (sleeps === 3) await shut(holder); };
  const late = await createProxy({ upstream: 'http://127.0.0.1:1', preferredPort: port, sleep: freeing, log: () => {} });
  cleanups.push(() => late.close());
  assert.equal(late.port, port);
  assert.equal(sleeps, 3);

  const logs = [];
  let waited = 0;
  const fallback = await createProxy({ upstream: 'http://127.0.0.1:1', preferredPort: port, sleep: async () => { waited += 1; }, log: (m) => logs.push(m) });
  cleanups.push(() => fallback.close());
  assert.notEqual(fallback.port, port);
  assert.equal(waited, BIND_RETRIES);
  assert.equal(logs.length, 1);
});

test('createProxies: one proxy per upstream origin, shared by every serverUrl path; no key means no preferred port; the key picks the preferred port', async () => {
  const proxies = createProxies({ portKey: null, sleep: noSleep, log: () => {} });
  cleanups.push(() => proxies.dispose());
  const a = await proxies.for('http://127.0.0.1:8787');
  assert.equal(a, await proxies.for('http://127.0.0.1:8787/base/'));
  assert.notEqual(a, await proxies.for('https://cc.example'));

  const key = 'file:///workspace-storage/abc';
  const origin = 'http://127.0.0.1:8787';
  const wanted = preferredPortFor(key, origin);
  const holder = net.createServer();
  const held = await new Promise((resolve) => { holder.once('error', () => resolve(false)); holder.listen(wanted, '127.0.0.1', () => resolve(true)); });
  let waited = 0;
  const keyed = createProxies({ portKey: key, sleep: async () => { waited += 1; }, log: () => {} });
  cleanups.push(() => keyed.dispose(), () => (held ? shut(holder) : undefined));
  const proxy = await keyed.for(origin);
  // Whether the preferred port was ours to hold or already someone else's, it was the one tried: it is busy, so retries ran.
  assert.equal(waited, BIND_RETRIES);
  assert.notEqual(proxy.port, wanted);
});

test('createProxies binds exactly the key-derived port when it is free, and again after dispose and re-create', async (t) => {
  const origin = 'http://127.0.0.1:8787';
  // The derived port depends on the key: take the first of a few keys whose port is free on this machine.
  let key = null;
  let wanted = null;
  for (let i = 0; i < 8 && key === null; i += 1) {
    const candidate = `file:///workspace-storage/stable-${i}`;
    const port = preferredPortFor(candidate, origin);
    const probe = net.createServer();
    const free = await new Promise((resolve) => { probe.once('error', () => resolve(false)); probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true))); });
    if (free) { key = candidate; wanted = port; }
  }
  if (key === null) { t.skip('every candidate key\'s derived port is in use on this machine'); return; }
  const first = createProxies({ portKey: key, sleep: noSleep, log: () => {} });
  cleanups.push(() => first.dispose());
  assert.equal((await first.for(`${origin}/base`)).port, wanted);
  await first.dispose();
  const second = createProxies({ portKey: key, sleep: noSleep, log: () => {} });
  cleanups.push(() => second.dispose());
  assert.equal((await second.for(origin)).port, wanted);
});

test('dispose closes the listener and every open connection, upgraded ones included', async () => {
  const up = await fakeUpstream(echo, {
    upgrade: (req, socket) => { socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n'); socket.on('data', (d) => socket.write(d)); },
  });
  const proxies = createProxies({ portKey: null, sleep: noSleep });
  const proxy = await proxies.for(`http://127.0.0.1:${up.port}`);
  const client = rawClient(proxy.port, handshake(`127.0.0.1:${proxy.port}`));
  await client.until(/\r\n\r\n/);
  await proxies.dispose();
  await client.closed();
  await assert.rejects(new Promise((resolve, reject) => { const s = net.connect(proxy.port, '127.0.0.1', resolve); s.on('error', reject); }), { code: 'ECONNREFUSED' });
  await assert.rejects(proxies.for(`http://127.0.0.1:${up.port}`), /disposed/);
});
