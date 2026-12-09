'use strict';
// Owns `codeConductor.remoteSystems`: which VS Code remote authorities are attached to which cc System, so a file link into a
// project on that System opens in a window mapped to it. Also the "map this window" offer and command that record an entry.

const SETTING = 'remoteSystems';
const REMOTE_SCHEME = 'vscode-remote';

const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const nonEmpty = (v) => typeof v === 'string' && v.length > 0;
const sameSystem = (a, b) => a.system === b.system && a.remoteId === b.remoteId;
const isSystemRef = (v) => isObject(v) && nonEmpty(v.system) && (v.remoteId === null || nonEmpty(v.remoteId));

/** How a cc System is named to the user: `system/remoteId`, or `system/(default)` for the provider's default target. */
const systemLabel = ({ system, remoteId }) => `${system}/${remoteId ?? '(default)'}`;

/**
 * The window's first `vscode-remote` workspace folder, or undefined. Present only on the UI side of a Remote window with a remote
 * folder open: a local window has none, and on the workspace side the folders are `file:`.
 */
function remoteFolder(vscode) {
  return (vscode.workspace.workspaceFolders ?? []).find((f) => f.uri.scheme === REMOTE_SCHEME);
}

/** One raw entry → {entry} or {reason}. */
function compileEntry(raw) {
  if (!isObject(raw)) return { reason: 'not an object' };
  if (!isSystemRef(raw)) return { reason: 'system must be a non-empty string and remoteId a non-empty string or null' };
  if (!nonEmpty(raw.remoteAuthority)) return { reason: 'remoteAuthority must be a non-empty string' };
  return { entry: { system: raw.system, remoteId: raw.remoteId, remoteAuthority: raw.remoteAuthority } };
}

/**
 * deps: vscode (workspace.workspaceFolders / getConfiguration, window.showInformationMessage / showWarningMessage /
 * showErrorMessage / showQuickPick, ConfigurationTarget).
 */
function createRemoteSystems({ vscode }) {
  let memo = { key: undefined, entries: [] };
  // The Systems of the remote links offered in this window, in first-seen order: the command's picker.
  const seen = [];
  const config = () => vscode.workspace.getConfiguration('codeConductor');

  function entries() {
    const raw = config().get(SETTING);
    const key = JSON.stringify(raw ?? null);
    if (key === memo.key) return memo.entries;
    const compiled = [];
    const problems = [];
    if (raw !== undefined && raw !== null && !Array.isArray(raw)) problems.push('the setting must be an array');
    (Array.isArray(raw) ? raw : []).forEach((item, i) => {
      const { entry, reason } = compileEntry(item);
      if (entry) compiled.push(entry);
      else problems.push(`entry ${i + 1}: ${reason}`);
    });
    memo = { key, entries: compiled };
    if (problems.length) vscode.window.showWarningMessage(`cc: codeConductor.${SETTING}: skipped ${problems.join('; ')}`);
    return compiled;
  }

  const windowAuthority = () => remoteFolder(vscode)?.uri.authority || null;

  /** Appends {system, remoteId, remoteAuthority} to the user setting unless an identical entry is there; other entries stay. */
  async function record({ system, remoteId }, remoteAuthority) {
    const raw = config().get(SETTING) ?? [];
    if (!Array.isArray(raw)) throw new Error(`codeConductor.${SETTING} is not an array; fix it in settings.json first`);
    const entry = { system, remoteId, remoteAuthority };
    if (raw.some((e) => isObject(e) && sameSystem(e, entry) && e.remoteAuthority === remoteAuthority)) return;
    await config().update(SETTING, [...raw, entry], vscode.ConfigurationTarget.Global);
  }

  /** The command: maps this window's authority to `ref`, or to a System picked from those seen; never guesses an authority. */
  async function mapWindow(ref) {
    const authority = windowAuthority();
    if (!authority) {
      vscode.window.showErrorMessage('cc: this window has no remote authority to map: it is not a Remote window with a remote folder open, or the extension runs on the remote side, where VS Code does not tell it the window\'s authority.');
      return;
    }
    let system = isSystemRef(ref) ? { system: ref.system, remoteId: ref.remoteId } : null;
    if (!system) {
      if (!seen.length) {
        vscode.window.showInformationMessage('cc: no cc System to map yet: click a cc file link on that System first.');
        return;
      }
      const pick = await vscode.window.showQuickPick(seen.map((s) => ({ label: systemLabel(s), system: s })), { placeHolder: 'The cc System this window is attached to' });
      if (!pick) return;
      system = pick.system;
    }
    try {
      await record(system, authority);
    } catch (e) {
      vscode.window.showErrorMessage(`cc: could not map this window to ${systemLabel(system)}: ${e?.message ?? e}`);
      return;
    }
    vscode.window.showInformationMessage(`cc: this window is mapped to ${systemLabel(system)}; its file links now open here.`);
  }

  return {
    windowAuthority,
    /** Whether an entry maps `target`'s System (system and remoteId, null included) to `authority`. Exact compare. */
    isMapped: (target, authority) => entries().some((e) => sameSystem(e, target) && e.remoteAuthority === authority),
    record,
    mapWindow,
    /**
     * Offers, at most once per System per activation, to map this window to `target`'s System; never awaited, so it never delays
     * a link's answer. The System joins the command's picker.
     */
    offer(target) {
      const system = { system: target.system, remoteId: target.remoteId };
      if (seen.some((s) => sameSystem(s, system))) return;
      seen.push(system);
      const action = `Map this window to ${systemLabel(system)}`;
      Promise.resolve(vscode.window.showInformationMessage(`cc: ${systemLabel(system)} is not mapped to this window, so cc opened the link.`, action))
        .then((choice) => (choice === action ? mapWindow(system) : undefined))
        .catch((e) => vscode.window.showErrorMessage(`cc: ${e?.message ?? e}`));
    },
  };
}

module.exports = { SETTING, remoteFolder, systemLabel, createRemoteSystems };
