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
const { createSystems } = require('./systems');
const { createWindowScope } = require('./windowScope');

function activate(context, vscode = require('vscode')) {
  const pathMap = createPathMap({ vscode });
  // The relay is the side bar's: the extension host makes no API calls itself. Built lazily, the sidebar is created below.
  const systems = createSystems({ vscode, extensionKind: context.extension.extensionKind, relay: (msg) => sidebar.request(msg) });
  const windowScope = createWindowScope({ vscode, systems, toCc: pathMap.toCc });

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
    opener: createLinkOpener({ vscode, extensionKind: context.extension.extensionKind, toWindow: pathMap.toWindow, systems }),
  });

  const sidebar = createSidebar({
    vscode,
    extensionUri: context.extensionUri,
    randomBytes,
    getTheme,
    endpoints: () => endpoints({ vscode, getServerUrl, getTheme, extensionKind: context.extension.extensionKind, proxies }),
    onOpenSession: (r) => tabs.openSession(r),
    scope: windowScope,
  });
  tabs.onActiveSession((sid) => sidebar.setActive(sid));

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(sidebar.VIEW_ID, sidebar.provider, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.window.registerWebviewPanelSerializer(VIEW_TYPE, tabs.serializer),
    vscode.commands.registerCommand('codeConductor.open', (resource, context) => tabs.open({ fromCcTabButton: isCcTabButton(resource, context) })),
    vscode.commands.registerCommand('codeConductor.mapWindowToSystem', (system) => systems.mapWindow(system)),
    windowScope,
    { dispose: () => { source.dispose(); tabs.dispose(); sidebar.dispose(); } },
    { dispose: () => { void proxies.dispose(); } },
  );
}

function deactivate() {}

module.exports = { activate, deactivate };
