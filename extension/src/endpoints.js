'use strict';
// Where cc is, as the webview reaches it: through the extension's loopback proxy (proxy.js).

const { sidebarParams, focusParams } = require('./ccContract');

const PLUGIN_PATH = 'plugins/code-vscode/';

/**
 * deps: vscode (env.asExternalUri, Uri.parse, ExtensionKind), getServerUrl() — the codeConductor.serverUrl setting,
 * getTheme() — 'dark' | 'light', extensionKind — the side the extension runs on (context.extension.extensionKind),
 * proxies — `for(serverUrl)` resolves to the proxy of that cc: `{url, admit(authority)}`.
 * The URLs are the proxy's origin plus the setting's base path. asExternalUri is called on the proxy's URL on the workspace
 * side only: there it makes the remote proxy reachable. On the UI side of a Remote window it would tunnel a loopback URL
 * to the remote, so the proxy's URL is used as it is.
 */
async function endpoints({ vscode, getServerUrl, getTheme, extensionKind, proxies }) {
  const url = getServerUrl();
  const proxy = await proxies.for(url);
  let external = proxy.url;
  if (extensionKind === vscode.ExtensionKind.Workspace) {
    external = String(await vscode.env.asExternalUri(vscode.Uri.parse(proxy.url)));
    proxy.admit(new URL(external).host);
  }
  const { origin } = new URL(external);
  const base = new URL(`${new URL(url).pathname.replace(/\/+$/, '')}/`, origin);
  return {
    serverUrl: url,
    ccOrigin: origin,
    // cc's side bar page (the plugin serves cc's document for any query), themed like the tabs; `scope` is the window's Projects-lens
    // scope (ccContract.js makeProjectsScope) or null for the Conductors lens only.
    sidebarUrl: (scope) => `${new URL(PLUGIN_PATH, base).toString()}?${new URLSearchParams({ ...Object.fromEntries(sidebarParams(scope)), theme: getTheme() })}`,
    relayUrl: new URL(`${PLUGIN_PATH}relay`, base).toString(),
    // A tab's focus page; it declares the link kinds the host opens (focusParams), so cc asks the tab first.
    documentUrl: (sid) => `${new URL(PLUGIN_PATH, base).toString()}?focus=${encodeURIComponent(sid)}&${focusParams()}&theme=${getTheme()}`,
  };
}

module.exports = { endpoints };
