'use strict';
// Opens a file link a cc tab hands to the host (`linkOpen`) in VS Code (a text editor, or VS Code's own viewer for what is not text), or declines it so cc's own plugins take it.

const { fileColumn } = require('./placement');
const { isRemoteTarget } = require('./ccContract');
const { remoteFolder } = require('./systems');

/**
 * How long the existence check may take before the link is declined. Kept below cc's `LINK_HOST_TIMEOUT_MS`
 * (`web/src/features/links/hostSlot.ts`): an answer after cc's deadline is ignored and cc has already run its plugins, so a
 * slow check must decline in time rather than open the file a second time.
 */
const LINK_STAT_DEADLINE_MS = 1000;
// A UNC path in either separator flavour (`\\host\share`, `//host/share`, `\\?\…`), declined on every platform.
const UNC = /^[\\/]{2}/;

/**
 * Where to read `target` in this window: `{uri, path}` (`path` is the path the user is told about), or `{uri: null}` to decline,
 * with `offer: true` when the window could open it once mapped to the target's System. Never opened here: a UNC path.
 * - A target on a remote cc System (`isRemoteTarget`) is read only through the window's `vscode-remote` folder, and only when
 *   `systems` maps that folder's authority to the target's System; `toWindow` is never applied (it maps cc-host paths).
 * - Any other target: `toWindow(absPath)`. In a window with a remote folder the POSIX path is read through that folder's
 *   authority. On the UI side of a Remote window with no remote folder the link is declined: a `file:` path would resolve on the
 *   local disk, not the remote. Otherwise (a local window, or the workspace side, whose folders are `file:` on the remote) it is
 *   a `file:` path where the extension runs.
 * `extensionKind`: vscode.ExtensionKind of the side the extension runs on.
 */
function targetUri(vscode, target, { extensionKind, toWindow = (p) => p, systems } = {}) {
  const decline = { uri: null };
  const remote = remoteFolder(vscode);
  if (isRemoteTarget(target)) {
    if (!remote) return decline;
    if (!systems.isMapped(target, remote.uri.authority)) return { uri: null, offer: true };
  }
  const absPath = isRemoteTarget(target) ? target.absPath : toWindow(target.absPath);
  // A UNC path would make the stat open an SMB connection (and send the user's NTLM response) to the host it names.
  if (UNC.test(absPath)) return decline;
  if (remote) return absPath.startsWith('/') ? { uri: remote.uri.with({ path: absPath }), path: absPath } : decline;
  if (vscode.env.remoteName && extensionKind !== vscode.ExtensionKind.Workspace) return decline;
  return { uri: vscode.Uri.file(absPath), path: absPath };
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
 * deps: vscode (workspace.workspaceFolders / fs.stat / openTextDocument, commands.executeCommand, window.showTextDocument / visibleTextEditors /
 * showErrorMessage, env.remoteName, Uri.file, Range, FileType, ViewColumn, TextEditorRevealType, ExtensionKind), extensionKind —
 * the side the extension runs on (context.extension.extensionKind), toWindow — pathMap.toWindow, systems —
 * systems.js createSystems (isMapped, offer).
 * `open(target, tabColumn)` resolves to 'handled' once the file is known to exist (it is then opened beside the cc tab in
 * `tabColumn`, after the answer) or 'declined' without opening anything; a remote-System link declined only for want of a
 * mapping also offers one (not awaited). It never rejects.
 */
function createLinkOpener({ vscode, extensionKind, toWindow = (p) => p, systems }) {
  async function isFile(uri) {
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(() => resolve(false), LINK_STAT_DEADLINE_MS); });
    // A regular file (a symlink to one included) only: a device, FIFO or socket (FileType.Unknown) could make the open read forever.
    const { File, Directory } = vscode.FileType;
    const stat = vscode.workspace.fs.stat(uri).then((s) => (s.type & (File | Directory)) === File, () => false);
    try { return await Promise.race([stat, late]); } finally { clearTimeout(timer); }
  }

  async function show(uri, target, column) {
    const options = { viewColumn: column ?? vscode.ViewColumn.Beside, preserveFocus: false };
    let doc;
    try {
      doc = await vscode.workspace.openTextDocument(uri);
    } catch {
      // Not openable as text (binary, or too large). The reason is only a localized message, so every rejection goes to VS Code's
      // own viewer, which shows its own error page when it cannot open the file either. The options keep vscode.open on the editor service.
      await vscode.commands.executeCommand('vscode.open', uri, options);
      return;
    }
    const selection = target.line === null ? null : selectionIn(vscode, doc, target);
    const editor = await vscode.window.showTextDocument(doc, { ...options, ...(selection ? { selection } : {}) });
    if (selection) editor.revealRange(selection, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
  }

  return {
    async open(target, tabColumn) {
      let where;
      try {
        where = targetUri(vscode, target, { extensionKind, toWindow, systems });
        if (where.offer) systems.offer(target);
        if (!where.uri || !(await isFile(where.uri))) return 'declined';
      } catch {
        return 'declined';
      }
      const column = fileColumn(tabColumn, vscode.window.visibleTextEditors);
      show(where.uri, target, column).catch((e) => vscode.window.showErrorMessage(`cc: could not open ${where.path}: ${e?.message ?? e}`));
      return 'handled';
    },
  };
}

module.exports = { LINK_STAT_DEADLINE_MS, targetUri, createLinkOpener };
