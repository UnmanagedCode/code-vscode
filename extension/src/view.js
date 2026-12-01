'use strict';
// One cc editor tab's panel: the shared webview channel plus the panel concerns (title, icon, visibility, column, reveal).

const { createWebviewChannel } = require('./webviewChannel');

const VIEW_TYPE = 'codeConductor.session';

/** A new cc panel in editor group `viewColumn`, beside the current editor when undefined. */
function createPanel(vscode, extensionUri, viewColumn) {
  return vscode.window.createWebviewPanel(
    VIEW_TYPE,
    'cc',
    { viewColumn: viewColumn ?? vscode.ViewColumn.Beside, preserveFocus: false },
    { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'media')], retainContextWhenHidden: true },
  );
}

/**
 * One panel's view: adopts `panel` (new or restored). deps: {vscode, extensionUri, randomBytes(n), panel, getTheme()}.
 * Events (`on(name, fn)`): the channel's ready, connect, ccLoad, cc, plus close and viewState({active, visible}).
 */
function createTabView({ vscode, extensionUri, randomBytes, panel, getTheme }) {
  const channel = createWebviewChannel({ vscode, extensionUri, randomBytes, webview: panel.webview, getTheme });
  const own = { close: [], viewState: [] };
  const emit = (name, arg) => { for (const fn of own[name]) fn(arg); };

  panel.title = 'cc';
  panel.iconPath = { light: vscode.Uri.joinPath(extensionUri, 'media', 'cc-light.png'), dark: vscode.Uri.joinPath(extensionUri, 'media', 'cc-dark.png') };
  panel.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'media')] };
  panel.onDidChangeViewState(() => emit('viewState', { active: panel.active, visible: panel.visible }));
  panel.onDidDispose(() => {
    channel.markDisposed();
    emit('close');
  });

  const live = () => !channel.isDisposed();
  return {
    ...channel,
    on(name, fn) { (own[name] ?? null) ? own[name].push(fn) : channel.on(name, fn); },
    /** Whether the panel is its group's shown editor in a visible group (not focus). */
    isVisible() { return live() && panel.visible; },
    /** The editor group the panel is in, or undefined once disposed. */
    viewColumn() { return live() ? panel.viewColumn : undefined; },
    isActive() { return live() && panel.active; },
    reveal() { if (live()) panel.reveal(); },
    dispose() { if (live()) panel.dispose(); },
    setTitle(title) { if (live()) panel.title = title; },
  };
}

module.exports = { VIEW_TYPE, createPanel, createTabView };
