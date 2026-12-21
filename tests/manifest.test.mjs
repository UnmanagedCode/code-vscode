import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createFakeVscode } from './fakes/vscode.mjs';
const require = createRequire(import.meta.url);
const { VIEW_TYPE, createTabView } = require('../extension/src/view.js');
const { VIEW_ID } = require('../extension/src/sidebar.js');
const manifest = JSON.parse(readFileSync(new URL('../extension/package.json', import.meta.url), 'utf8'));

test('the tab can be restored: activation includes onWebviewPanel for the view type', () => {
  assert.ok(manifest.activationEvents.includes(`onWebviewPanel:${VIEW_TYPE}`));
});

test('activation includes onStartupFinished so the status bar entry exists without a tab', () => {
  assert.ok(manifest.activationEvents.includes('onStartupFinished'));
});

test('the editor-title button shows on file, untitled and cc tabs, and nowhere else', () => {
  const item = manifest.contributes.menus['editor/title'].find((m) => m.command === 'codeConductor.open');
  assert.equal(item.when, `activeEditor == workbench.editors.files.textFileEditor || activeEditor == workbench.editors.textResourceEditor || activeWebviewPanelId == '${VIEW_TYPE}'`);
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
  for (const c of manifest.contributes.viewsContainers.activitybar) paths.push(c.icon);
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

// Invariants B1/B10: the side bar is a webview view in its own activity-bar container, with a monochrome SVG icon (an activity-bar icon is a mask).
test('the side bar view is contributed as a webview view with the id the provider registers, inside an activity-bar container whose icon is an SVG', () => {
  const [container] = manifest.contributes.viewsContainers.activitybar;
  const views = manifest.contributes.views[container.id];
  assert.deepEqual(views.map((v) => [v.type, v.id]), [['webview', VIEW_ID]]);
  assert.match(container.icon, /\.svg$/);
  const svg = readFileSync(new URL(`../extension/${container.icon}`, import.meta.url), 'utf8');
  assert.match(svg, /^<svg\b/);
  assert.doesNotMatch(svg, /<rect width="512"/, 'no opaque background: the icon is drawn as a mask');
});

// Invariant: the contributed key is the one the code reads, and its default means "no mapping".
test('codeConductor.pathMappings is contributed as an array defaulting to none', () => {
  const { SETTING } = require('../extension/src/pathMap.js');
  const prop = manifest.contributes.configuration.properties[`codeConductor.${SETTING}`];
  assert.equal(prop.type, 'array');
  assert.deepEqual(prop.default, []);
});

// Invariant B1: the contributed key is the one systems.js reads, a user-level list defaulting to no mapping (the authority
// names a remote from the local side, so it is never a workspace setting); one entry per window, `null` for local windows.
test('codeConductor.systems is contributed as an application-scoped array defaulting to none, remoteAuthority a string or null; no other systems key is contributed', () => {
  const { SETTING } = require('../extension/src/systems.js');
  const props = manifest.contributes.configuration.properties;
  const prop = props[`codeConductor.${SETTING}`];
  assert.equal(prop.type, 'array');
  assert.equal(prop.scope, 'application');
  assert.deepEqual(prop.default, []);
  assert.deepEqual(prop.items.properties.remoteAuthority.type, ['string', 'null']);
  assert.ok(prop.items.required.includes('remoteAuthority'));
  assert.deepEqual(Object.keys(props).filter((k) => /systems/i.test(k)), [`codeConductor.${SETTING}`]);
});

// Invariant B3: the command works in every window, so no palette entry hides it.
test('cc: Map This Window to a cc System is not hidden from the palette in any window', () => {
  assert.ok(manifest.contributes.commands.some((c) => c.command === 'codeConductor.mapWindowToSystem'));
  const hidden = (manifest.contributes.menus.commandPalette ?? []).filter((m) => m.command === 'codeConductor.mapWindowToSystem');
  assert.deepEqual(hidden, []);
});

// Invariant B9: the lockfile mirrors the extension's version.
test('the lockfile mirrors the extension\'s version', () => {
  const lock = JSON.parse(readFileSync(new URL('../extension/package-lock.json', import.meta.url), 'utf8'));
  assert.equal(lock.version, manifest.version);
  assert.equal(lock.packages[''].version, manifest.version);
});
