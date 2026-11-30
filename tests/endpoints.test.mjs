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
    assert.equal(e.documentUrl('s1'), `${PROXY}${path}/plugins/code-vscode/?focus=s1&theme=dark`);
  }
});

test('Workspace side: asExternalUri is called once with the proxy URL, not the setting; its authority is admitted; the URLs are on its origin', async () => {
  const { fake, proxies, ready } = run('Workspace', 'http://127.0.0.1:8787/base', 'https://tunnel.example:5555/ignored');
  const e = await ready;
  assert.deepEqual(fake.externalCalls, [PROXY]);
  assert.deepEqual(proxies.admitted, ['tunnel.example:5555']);
  assert.equal(e.ccOrigin, 'https://tunnel.example:5555');
  assert.equal(e.relayUrl, 'https://tunnel.example:5555/base/plugins/code-vscode/relay');
  assert.equal(e.documentUrl('s 1'), 'https://tunnel.example:5555/base/plugins/code-vscode/?focus=s%201&theme=dark');
});

test('a setting that is not a URL fails the lookup', async () => {
  const { ready } = run('UI', 'not a url');
  await assert.rejects(ready);
});
