import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createFakeVscode } from './fakes/vscode.mjs';
const { themeOf, currentTheme } = createRequire(import.meta.url)('../extension/src/theme.js');

test('light and high-contrast light map to light; dark and high-contrast dark to dark', () => {
  const { vscode } = createFakeVscode();
  const K = vscode.ColorThemeKind;
  assert.equal(themeOf(vscode, K.Light), 'light');
  assert.equal(themeOf(vscode, K.HighContrastLight), 'light');
  assert.equal(themeOf(vscode, K.Dark), 'dark');
  assert.equal(themeOf(vscode, K.HighContrast), 'dark');
  assert.equal(themeOf(vscode, 99), 'dark', 'an unknown future kind falls back to dark');
});

test('currentTheme reads the active color theme', () => {
  const fake = createFakeVscode();
  assert.equal(currentTheme(fake.vscode), 'dark');
  fake.fireColorTheme(fake.vscode.ColorThemeKind.HighContrastLight);
  assert.equal(currentTheme(fake.vscode), 'light');
});
