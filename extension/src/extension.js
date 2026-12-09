'use strict';
// Wiring only: builds the collaborators and registers them once.
const { randomBytes } = require('node:crypto');
const { VIEW_TYPE } = require('./view');
const { createChipSync } = require('./chipSync');
const { createTabs } = require('./tabs');
const { createProxies } = require('./proxy');
const { takeLegacySessionId } = require('./migrations');
const { shapeEditor } = require('./chipShape');
const { createSidebar } = require('./sidebar');
const { endpoints } = require('./endpoints');
const { isCcTabButton } = require('./placement');
const { currentTheme } = require('./theme');
const { createLinkOpener } = require('./openLink');
const { createPathMap } = require('./pathMap');
const { createRemoteSystems } = require('./remoteSystems');

function activate(context, vscode = require('vscode')) {
  const pathMap = createPathMap({ vscode });
  const remoteSystems = createRemoteSystems({ vscode });

  const source = createChipSync({
    onDidChangeTextEditorSelection: vscode.window.onDidChangeTextEditorSelection,
    onDidChangeActiveTextEditor: vscode.window.onDidChangeActiveTextEditor,
    getActiveEditor: () => vscode.window.activeTextEditor,
    getVisibleEditors: () => vscode.window.visibleTextEditors,
    shape: (editor) => shapeEditor(editor, pathMap.toCc),
    onChip: (chip) => tabs.onChip(chip),
  });

  // The port stays the same across reloads of a workspace window; an empty window has no storage URI and takes any port.
  const proxies = createProxies({ portKey: context.storageUri?.toString() ?? null });

  const getServerUrl = () => vscode.workspace.getConfiguration('codeConductor').get('serverUrl');
  const getTheme = () => currentTheme(vscode);

  const tabs = createTabs({
    vscode,
    proxies,
    extensionUri: context.extensionUri,
    randomBytes,
    getServerUrl,
    extensionKind: context.extension.extensionKind,
    source,
    takeLegacySessionId: () => takeLegacySessionId(context.workspaceState),
    opener: createLinkOpener({ vscode, extensionKind: context.extension.extensionKind, toWindow: pathMap.toWindow, remoteSystems }),
  });

  const sidebar = createSidebar({
    vscode,
    extensionUri: context.extensionUri,
    randomBytes,
    getTheme,
    endpoints: () => endpoints({ vscode, getServerUrl, getTheme, extensionKind: context.extension.extensionKind, proxies }),
    onOpenSession: (r) => tabs.openSession(r),
  });
  tabs.onActiveSession((sid) => sidebar.setActive(sid));

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(sidebar.VIEW_ID, sidebar.provider, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.window.registerWebviewPanelSerializer(VIEW_TYPE, tabs.serializer),
    vscode.commands.registerCommand('codeConductor.open', (resource, context) => tabs.open({ fromCcTabButton: isCcTabButton(resource, context) })),
    vscode.commands.registerCommand('codeConductor.mapWindowToSystem', (system) => remoteSystems.mapWindow(system)),
    { dispose: () => { source.dispose(); tabs.dispose(); sidebar.dispose(); } },
    { dispose: () => { void proxies.dispose(); } },
  );
}

function deactivate() {}

module.exports = { activate, deactivate };
