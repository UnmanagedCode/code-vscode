'use strict';
// Wiring only: builds the collaborators and registers them once.
const { randomBytes } = require('node:crypto');
const { VIEW_TYPE } = require('./view');
const { createChipSync } = require('./chipSync');
const { createTabs } = require('./tabs');
const { createProxies } = require('./proxy');
const { takeLegacySessionId } = require('./migrations');
const { shapeEditor } = require('./chipShape');

function activate(context, vscode = require('vscode')) {
  const source = createChipSync({
    onDidChangeTextEditorSelection: vscode.window.onDidChangeTextEditorSelection,
    onDidChangeActiveTextEditor: vscode.window.onDidChangeActiveTextEditor,
    getActiveEditor: () => vscode.window.activeTextEditor,
    getVisibleEditors: () => vscode.window.visibleTextEditors,
    shape: shapeEditor,
    onChip: (chip) => tabs.onChip(chip),
  });

  // The port stays the same across reloads of a workspace window; an empty window has no storage URI and takes any port.
  const proxies = createProxies({ portKey: context.storageUri?.toString() ?? null });

  const tabs = createTabs({
    vscode,
    proxies,
    extensionUri: context.extensionUri,
    randomBytes,
    getServerUrl: () => vscode.workspace.getConfiguration('codeConductor').get('serverUrl'),
    extensionKind: context.extension.extensionKind,
    source,
    takeLegacySessionId: () => takeLegacySessionId(context.workspaceState),
  });

  context.subscriptions.push(
    vscode.window.registerWebviewPanelSerializer(VIEW_TYPE, tabs.serializer),
    vscode.commands.registerCommand('codeConductor.open', () => tabs.open()),
    { dispose: () => { source.dispose(); tabs.dispose(); } },
    { dispose: () => { void proxies.dispose(); } },
  );
}

function deactivate() {}

module.exports = { activate, deactivate };
