'use strict';
// This window's Projects-lens scope: the cc System it is mapped to (systems.js) and the folders it has open, as cc's
// `projectsScope` (ccContract.js). Null while the window is unmapped or cannot be identified.

const { makeProjectsScope } = require('./ccContract');

const LOCAL_SCHEME = 'file';
const REMOTE_SCHEME = 'vscode-remote';
const WATCHED = ['codeConductor.systems', 'codeConductor.pathMappings'];

/**
 * A scope path in the spelling cc compares: a Windows drive letter upper-cased (VS Code's `fsPath` is `c:\…` and a remote URI path
 * `/c:/…`; cc matches whole segments case-sensitively). Nothing else changes: cc treats `\` and `/` alike.
 */
function scopePath(p) {
  return p.replace(/^\/?([A-Za-z]):(?=[\\/]|$)/, (_, d) => `${d.toUpperCase()}:`);
}

/**
 * deps: vscode (workspace.workspaceFolders / onDidChangeConfiguration / onDidChangeWorkspaceFolders), systems — systems.js
 * createSystems (thisWindow, systemOf), toCc — pathMap.toCc (a local folder's path as cc reads it).
 * Returns {current(), onDidChange(fn) → {dispose}, dispose()}: `fn(scope)` runs when the scope changed after a change to the
 * systems or path mappings setting or to the workspace folders.
 */
function createWindowScope({ vscode, systems, toCc }) {
  const folders = () => vscode.workspace.workspaceFolders ?? [];

  // A local window's file folders, mapped to cc's paths; a Remote window's own remote folders, as their remote paths (pathMappings
  // do not apply there). Empty paths are dropped: cc refuses a scope that contains one.
  function folderPaths(authority) {
    const raw = authority === null
      ? folders().filter((f) => f.uri.scheme === LOCAL_SCHEME).map((f) => toCc(f.uri.fsPath))
      : folders().filter((f) => f.uri.scheme === REMOTE_SCHEME && f.uri.authority === authority).map((f) => f.uri.path);
    return [...new Set(raw.map(scopePath).filter((p) => p !== ''))];
  }

  function compute() {
    const win = systems.thisWindow();
    if (!win) return null;
    const sys = systems.systemOf(win.remoteAuthority);
    return sys ? makeProjectsScope(sys, folderPaths(win.remoteAuthority)) : null;
  }

  let value = compute();
  const listeners = new Set();

  function refresh() {
    const next = compute();
    if (JSON.stringify(next) === JSON.stringify(value)) return;
    value = next;
    for (const fn of [...listeners]) fn(next);
  }

  const subs = [
    vscode.workspace.onDidChangeConfiguration((e) => { if (WATCHED.some((k) => e.affectsConfiguration(k))) refresh(); }),
    vscode.workspace.onDidChangeWorkspaceFolders(refresh),
  ];

  return {
    current: () => value,
    onDidChange(fn) {
      listeners.add(fn);
      return { dispose: () => listeners.delete(fn) };
    },
    dispose() {
      for (const s of subs) s.dispose();
      listeners.clear();
    },
  };
}

module.exports = { scopePath, createWindowScope };
