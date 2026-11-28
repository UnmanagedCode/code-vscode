import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createFakeVscode } from './fakes/vscode.mjs';
const { VIEW_TYPE, createTabView } = createRequire(import.meta.url)('../extension/src/view.js');
const manifest = JSON.parse(readFileSync(new URL('../extension/package.json', import.meta.url), 'utf8'));

test('the tab can be restored: activation includes onWebviewPanel for the view type', () => {
  assert.ok(manifest.activationEvents.includes(`onWebviewPanel:${VIEW_TYPE}`));
});

test('activation includes onStartupFinished so the status bar entry exists without a tab', () => {
  assert.ok(manifest.activationEvents.includes('onStartupFinished'));
});

test('the editor-title button covers file and untitled text editors', () => {
  const item = manifest.contributes.menus['editor/title'].find((m) => m.command === 'codeConductor.open');
  assert.equal(item.when, 'activeEditor == workbench.editors.files.textFileEditor || activeEditor == workbench.editors.textResourceEditor');
});

test('every command used in a menu is contributed', () => {
  const contributed = new Set(manifest.contributes.commands.map((c) => c.command));
  for (const items of Object.values(manifest.contributes.menus ?? {})) {
    for (const { command } of items) assert.ok(contributed.has(command), command);
  }
});

test('every command the extension registers is contributed', () => {
  const src = readFileSync(new URL('../extension/src/extension.js', import.meta.url), 'utf8');
  const registered = [...src.matchAll(/registerCommand\('([^']+)'/g)].map((m) => m[1]);
  const contributed = new Set(manifest.contributes.commands.map((c) => c.command));
  assert.ok(registered.length > 0);
  for (const c of registered) assert.ok(contributed.has(c), c);
});

test('every icon path in the manifest resolves to a file in extension/', () => {
  const paths = [manifest.icon];
  for (const c of manifest.contributes.commands) if (c.icon) paths.push(c.icon.light, c.icon.dark);
  assert.ok(paths.length > 0);
  for (const path of paths) readFileSync(new URL(`../extension/${path}`, import.meta.url));
});

test('the Extensions-list icon is a PNG of at least 128px', () => {
  const buf = readFileSync(new URL(`../extension/${manifest.icon}`, import.meta.url));
  assert.deepEqual([...buf.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.ok(buf.readUInt32BE(16) >= 128);
  assert.ok(buf.readUInt32BE(20) >= 128);
});

test('the tab icon is the cc: Open button icon and both files exist', () => {
  const ext = fileURLToPath(new URL('../extension', import.meta.url));
  const cmdIcon = manifest.contributes.commands.find((c) => c.command === 'codeConductor.open').icon;
  const fake = createFakeVscode();
  const panel = fake.makePanel({ auto: false });
  createTabView({ vscode: fake.vscode, extensionUri: ext, randomBytes: () => ({ toString: () => 'n' }), panel, getTheme: () => 'dark' });
  assert.deepEqual(panel.iconPath, { light: `${ext}/${cmdIcon.light}`, dark: `${ext}/${cmdIcon.dark}` });
  readFileSync(panel.iconPath.light);
  readFileSync(panel.iconPath.dark);
});

test('contributed commands are exactly those registered', () => {
  const src = readFileSync(new URL('../extension/src/extension.js', import.meta.url), 'utf8');
  const registered = new Set([...src.matchAll(/registerCommand\('([^']+)'/g)].map((m) => m[1]));
  const contributed = new Set(manifest.contributes.commands.map((c) => c.command));
  assert.deepEqual([...contributed].sort(), [...registered].sort());
});

test('the extension runs on the UI side when installed locally and falls back to the workspace side', () => {
  assert.deepEqual(manifest.extensionKind, ['ui', 'workspace']);
});
