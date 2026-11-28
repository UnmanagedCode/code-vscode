'use strict';
// Where cc is, as the webview reaches it.

const PLUGIN_PATH = 'plugins/code-vscode/';

/**
 * deps: vscode (env.asExternalUri, Uri.parse, ExtensionKind), getServerUrl() — the codeConductor.serverUrl setting,
 * getTheme() — 'dark' | 'light', extensionKind — the side the extension runs on (context.extension.extensionKind).
 * asExternalUri is called on the workspace side only: there it makes a remote loopback cc reachable. On the UI side of a
 * Remote window it would tunnel a loopback URL to the remote, so the setting is used as written.
 */
async function endpoints({ vscode, getServerUrl, getTheme, extensionKind }) {
  const url = getServerUrl();
  const external = extensionKind === vscode.ExtensionKind.Workspace ? String(await vscode.env.asExternalUri(vscode.Uri.parse(url))) : url;
  const base = new URL(external.endsWith('/') ? external : `${external}/`);
  return {
    serverUrl: url,
    ccOrigin: base.origin,
    relayUrl: new URL(`${PLUGIN_PATH}relay`, base).toString(),
    documentUrl: (sid) => `${new URL(PLUGIN_PATH, base).toString()}?focus=${encodeURIComponent(sid)}&theme=${getTheme()}`,
  };
}

module.exports = { endpoints };
