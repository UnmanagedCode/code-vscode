'use strict';
// Opens a file link a cc tab hands to the host (`linkOpen`) in a VS Code editor, or declines it so cc's own plugins take it.

const { fileColumn } = require('./placement');

/**
 * How long the existence check may take before the link is declined. Kept below cc's `LINK_HOST_TIMEOUT_MS`
 * (`web/src/features/links/hostSlot.ts`): an answer after cc's deadline is ignored and cc has already run its plugins, so a
 * slow check must decline in time rather than open the file a second time.
 */
const LINK_STAT_DEADLINE_MS = 1000;
const REMOTE_SCHEME = 'vscode-remote';
// A UNC path in either separator flavour (`\\host\share`, `//host/share`, `\\?\…`), declined on every platform.
const UNC = /^[\\/]{2}/;

/**
 * The URI of `target` in this window's own flavour, or null to decline. Never opened here: a target on a remote System, a UNC
 * path. In a window with a remote folder the POSIX path is read through that folder's remote authority. On the UI side of a
 * Remote window with no remote folder the link is declined: a `file:` path would resolve on the local disk, not the remote.
 * Otherwise (a local window, or the workspace side, whose folders are `file:` on the remote) it is a `file:` path where the
 * extension runs. `extensionKind`: vscode.ExtensionKind of the side the extension runs on.
 */
function targetUri(vscode, target, extensionKind, toWindow = (p) => p) {
  if (target.remoteId !== null) return null;
  const absPath = toWindow(target.absPath);
  // A UNC path would make the stat open an SMB connection (and send the user's NTLM response) to the host it names.
  if (UNC.test(absPath)) return null;
  const remote = (vscode.workspace.workspaceFolders ?? []).find((f) => f.uri.scheme === REMOTE_SCHEME);
  if (remote) return absPath.startsWith('/') ? remote.uri.with({ path: absPath }) : null;
  if (vscode.env.remoteName && extensionKind !== vscode.ExtensionKind.Workspace) return null;
  return vscode.Uri.file(absPath);
}

/** The link's selection in `doc`, zero-based: whole lines unless `col`/`endCol` (inclusive) narrow it, clamped to the file. */
function selectionIn(vscode, doc, { line, endLine, col, endCol }) {
  const last = doc.lineCount - 1;
  const lineEnd = (n) => doc.lineAt(n).range.end.character;
  const startLine = Math.min(line - 1, last);
  const stopLine = Math.min((endLine ?? line) - 1, last);
  const startChar = Math.min((col ?? 1) - 1, lineEnd(startLine));
  const stopChar = endCol === null ? lineEnd(stopLine) : Math.min(endCol, lineEnd(stopLine));
  return new vscode.Range(startLine, startChar, stopLine, stopChar);
}

/**
 * deps: vscode (workspace.workspaceFolders / fs.stat / openTextDocument, window.showTextDocument / visibleTextEditors /
 * showErrorMessage, env.remoteName, Uri.file, Range, FileType, ViewColumn, TextEditorRevealType, ExtensionKind), extensionKind —
 * the side the extension runs on (context.extension.extensionKind).
 * `open(target, tabColumn)` resolves to 'handled' once the file is known to exist (it is then opened beside the cc tab in
 * `tabColumn`, after the answer) or 'declined' without opening anything. It never rejects.
 */
function createLinkOpener({ vscode, extensionKind, toWindow = (p) => p }) {
  async function isFile(uri) {
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(() => resolve(false), LINK_STAT_DEADLINE_MS); });
    // A regular file (a symlink to one included) only: a device, FIFO or socket (FileType.Unknown) could make the open read forever.
    const { File, Directory } = vscode.FileType;
    const stat = vscode.workspace.fs.stat(uri).then((s) => (s.type & (File | Directory)) === File, () => false);
    try { return await Promise.race([stat, late]); } finally { clearTimeout(timer); }
  }

  async function show(uri, target, column) {
    const doc = await vscode.workspace.openTextDocument(uri);
    const selection = target.line === null ? null : selectionIn(vscode, doc, target);
    const editor = await vscode.window.showTextDocument(doc, { viewColumn: column ?? vscode.ViewColumn.Beside, preserveFocus: false, ...(selection ? { selection } : {}) });
    if (selection) editor.revealRange(selection, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
  }

  return {
    async open(target, tabColumn) {
      let uri;
      try {
        uri = targetUri(vscode, target, extensionKind, toWindow);
        if (!uri || !(await isFile(uri))) return 'declined';
      } catch {
        return 'declined';
      }
      const column = fileColumn(tabColumn, vscode.window.visibleTextEditors);
      show(uri, target, column).catch((e) => vscode.window.showErrorMessage(`cc: could not open ${toWindow(target.absPath)}: ${e?.message ?? e}`));
      return 'handled';
    },
  };
}

module.exports = { LINK_STAT_DEADLINE_MS, targetUri, createLinkOpener };
