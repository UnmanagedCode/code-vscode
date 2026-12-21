import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createFakeVscode } from './fakes/vscode.mjs';
import { createFakeProxies } from './fakes/proxies.mjs';
const { endpoints } = createRequire(import.meta.url)('../extension/src/endpoints.js');

const PROXY = 'http://127.0.0.1:50000';

function run(side, serverUrl, external) {
  const fake = createFakeVscode({ serverUrl });
  if (external) fake.vscode.env.asExternalUri = async (u) => { fake.externalCalls.push(u); return { toString: () => external }; };
  const proxies = createFakeProxies({ url: PROXY });
  const kind = fake.vscode.ExtensionKind[side];
  return { fake, proxies, ready: endpoints({ vscode: fake.vscode, getServerUrl: () => serverUrl, getTheme: () => 'dark', extensionKind: kind, proxies }) };
}

test('UI side: asExternalUri is never called; the URLs are the proxy origin plus the setting\'s base path, with and without one', async () => {
  for (const url of ['http://127.0.0.1:8787', 'https://cc.example/base', 'https://cc.example/base/']) {
    const { fake, proxies, ready } = run('UI', url, 'http://tunnel.invalid:1');
    const e = await ready;
    assert.deepEqual(fake.externalCalls, []);
    assert.deepEqual(proxies.asked, [url]);
    assert.deepEqual(proxies.admitted, []);
    const path = new URL(url).pathname.replace(/\/$/, '');
    assert.equal(e.serverUrl, url);
    assert.equal(e.ccOrigin, PROXY);
    assert.equal(e.relayUrl, `${PROXY}${path}/plugins/code-vscode/relay`);
    assert.equal(e.documentUrl('s1'), `${PROXY}${path}/plugins/code-vscode/?focus=s1&hostOpens=file&theme=dark`);
  }
});

test('Workspace side: asExternalUri is called once with the proxy URL, not the setting; its authority is admitted; the URLs are on its origin', async () => {
  const { fake, proxies, ready } = run('Workspace', 'http://127.0.0.1:8787/base', 'https://tunnel.example:5555/ignored');
  const e = await ready;
  assert.deepEqual(fake.externalCalls, [PROXY]);
  assert.deepEqual(proxies.admitted, ['tunnel.example:5555']);
  assert.equal(e.ccOrigin, 'https://tunnel.example:5555');
  assert.equal(e.relayUrl, 'https://tunnel.example:5555/base/plugins/code-vscode/relay');
  assert.equal(e.documentUrl('s 1'), 'https://tunnel.example:5555/base/plugins/code-vscode/?focus=s%201&hostOpens=file&theme=dark');
});

test('a setting that is not a URL fails the lookup', async () => {
  const { ready } = run('UI', 'not a url');
  await assert.rejects(ready);
});

// Invariant B10: the side bar URL is on the same proxy origin and base path as the tab's, on both sides of a Remote window.
test('sidebarUrl is the plugin URL with the contract\'s side bar parameters and the theme, on the same origin as the document; asExternalUri only on the workspace side', async () => {
  for (const [side, expectOrigin, calls] of [['UI', PROXY, 0], ['Workspace', 'https://tunnel.example:5555', 1]]) {
    const { fake, ready } = run(side, 'http://127.0.0.1:8787/base', 'https://tunnel.example:5555/ignored');
    const e = await ready;
    const u = new URL(e.sidebarUrl(null));
    assert.equal(u.origin, expectOrigin);
    assert.equal(u.pathname, '/base/plugins/code-vscode/');
    assert.deepEqual(Object.fromEntries(u.searchParams), { view: 'sidebar', lenses: 'conductors', themeToggle: '0', theme: 'dark' });
    assert.equal(fake.externalCalls.length, calls);
  }
});

// B6
test('sidebarUrl(scope) carries both lenses and the scope, with the theme, on the proxy\'s origin', async () => {
  const { ready } = run('UI', 'http://127.0.0.1:8787/base');
  const e = await ready;
  const u = new URL(e.sidebarUrl({ system: 'docker', remoteId: 'cc-box', paths: ['/app'] }));
  assert.equal(u.origin, PROXY);
  assert.equal(u.searchParams.get('lenses'), 'conductors,projects');
  assert.equal(u.searchParams.get('theme'), 'dark');
  assert.deepEqual(JSON.parse(u.searchParams.get('projectsScope')), { system: 'docker', remoteId: 'cc-box', paths: ['/app'] });
});

test('sidebarUrl carries the theme current when endpoints is called', async () => {
  const fake = createFakeVscode();
  let theme = 'light';
  const call = () => endpoints({ vscode: fake.vscode, getServerUrl: () => 'http://127.0.0.1:8787', getTheme: () => theme, extensionKind: fake.vscode.ExtensionKind.UI, proxies: createFakeProxies({ url: PROXY }) });
  assert.equal(new URL((await call()).sidebarUrl(null)).searchParams.get('theme'), 'light');
  theme = 'dark';
  assert.equal(new URL((await call()).sidebarUrl(null)).searchParams.get('theme'), 'dark');
});

// Invariant: only a tab's focus page declares hostOpens=file (cc asks the tab first for file links); the side bar page declares none.
test('documentUrl declares hostOpens=file; sidebarUrl does not', async () => {
  const { ready } = run('UI', 'http://127.0.0.1:8787');
  const e = await ready;
  assert.equal(new URL(e.documentUrl('s1')).searchParams.get('hostOpens'), 'file');
  assert.equal(new URL(e.sidebarUrl(null)).searchParams.has('hostOpens'), false);
});
