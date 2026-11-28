import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createFakeVscode } from './fakes/vscode.mjs';
const { endpoints } = createRequire(import.meta.url)('../extension/src/endpoints.js');

function run(side, serverUrl, external) {
  const fake = createFakeVscode({ serverUrl });
  if (external) fake.vscode.env.asExternalUri = async (u) => { fake.externalCalls.push(u); return { toString: () => external }; };
  const kind = fake.vscode.ExtensionKind[side];
  return { fake, ready: endpoints({ vscode: fake.vscode, getServerUrl: () => serverUrl, getTheme: () => 'dark', extensionKind: kind }) };
}

test('UI side: asExternalUri is never called and the URLs are built from the setting verbatim, with and without a base path', async () => {
  for (const url of ['http://127.0.0.1:8787', 'https://cc.example/base']) {
    const { fake, ready } = run('UI', url, 'http://tunnel.invalid:1');
    const e = await ready;
    assert.deepEqual(fake.externalCalls, []);
    const origin = new URL(url).origin;
    const path = new URL(url).pathname.replace(/\/$/, '');
    assert.equal(e.ccOrigin, origin);
    assert.equal(e.relayUrl, `${origin}${path}/plugins/code-vscode/relay`);
    assert.equal(e.documentUrl('s1'), `${origin}${path}/plugins/code-vscode/?focus=s1&theme=dark`);
  }
});

test('Workspace side: asExternalUri is called once with the parsed setting and the URLs are built from its result', async () => {
  const { fake, ready } = run('Workspace', 'http://127.0.0.1:8787', 'http://127.0.0.1:5555/base');
  const e = await ready;
  assert.deepEqual(fake.externalCalls, ['http://127.0.0.1:8787']);
  assert.equal(e.ccOrigin, 'http://127.0.0.1:5555');
  assert.equal(e.relayUrl, 'http://127.0.0.1:5555/base/plugins/code-vscode/relay');
  assert.equal(e.documentUrl('s1'), 'http://127.0.0.1:5555/base/plugins/code-vscode/?focus=s1&theme=dark');
});
