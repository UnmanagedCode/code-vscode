'use strict';
// VS Code's color theme reduced to what an embedded cc tab understands.

/** 'light' for the light kinds (high contrast light included), 'dark' for every other kind. */
function themeOf(vscode, kind) {
  const { Light, HighContrastLight } = vscode.ColorThemeKind;
  return kind === Light || kind === HighContrastLight ? 'light' : 'dark';
}

/** The active color theme as 'dark' | 'light'. */
function currentTheme(vscode) {
  return themeOf(vscode, vscode.window.activeColorTheme.kind);
}

module.exports = { themeOf, currentTheme };
