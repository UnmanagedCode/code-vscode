'use strict';
// Owns `codeConductor.systems`: which cc System (and target) each VS Code window works on, one entry per window keyed by its
// remote authority (null: a local window). The mapping decides which remote-System file links open here and the side bar's
// Projects-lens scope. Also the "map this window" offer and command that record an entry.

const { loadSystemChoices } = require('./systemPicker');

const SETTING = 'systems';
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

/** One raw entry → {entry} or {reason}. `remoteAuthority` must be present: null for a local window, else a non-empty string. */
function compileEntry(raw) {
  if (!isObject(raw)) return { reason: 'not an object' };
  if (!isSystemRef(raw)) return { reason: 'system must be a non-empty string and remoteId a non-empty string or null' };
  if (!Object.hasOwn(raw, 'remoteAuthority') || !(raw.remoteAuthority === null || nonEmpty(raw.remoteAuthority))) {
    return { reason: 'remoteAuthority must be present: null for a local window, else a non-empty string' };
  }
  return { entry: { system: raw.system, remoteId: raw.remoteId, remoteAuthority: raw.remoteAuthority } };
}

const windowName = (authority) => (authority === null ? 'the local window' : authority);

/**
 * deps: vscode (env.remoteName, ExtensionKind, workspace.workspaceFolders / getConfiguration, window.showInformationMessage /
 * showWarningMessage / showErrorMessage / showQuickPick, ConfigurationTarget), extensionKind — the side the extension runs on
 * (context.extension.extensionKind), relay(msg) — one request to cc's relay (always resolves to {ok, ...}).
 */
function createSystems({ vscode, extensionKind, relay }) {
  let memo = { key: undefined, entries: [] };
  // The Systems of the remote links offered in this window, in first-seen order: the command's picker also lists them.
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
      if (!entry) problems.push(`entry ${i + 1}: ${reason}`);
      else if (compiled.some((e) => e.remoteAuthority === entry.remoteAuthority)) problems.push(`entry ${i + 1}: a second entry for ${windowName(entry.remoteAuthority)}`);
      else compiled.push(entry);
    });
    memo = { key, entries: compiled };
    if (problems.length) vscode.window.showWarningMessage(`cc: codeConductor.${SETTING}: skipped ${problems.join('; ')}`);
    return compiled;
  }

  /**
   * This window's key: `{remoteAuthority}` (null for a local window), or null when it cannot be told: a Remote window whose
   * extension runs on the workspace side (VS Code does not tell it the authority) or with no remote folder open.
   */
  function thisWindow() {
    if (!vscode.env.remoteName) return { remoteAuthority: null };
    if (extensionKind === vscode.ExtensionKind.Workspace) return null;
    const authority = remoteFolder(vscode)?.uri.authority;
    return authority ? { remoteAuthority: authority } : null;
  }

  /** The {system, remoteId} the window keyed `remoteAuthority` works on, or null. */
  function systemOf(remoteAuthority) {
    const e = entries().find((x) => x.remoteAuthority === remoteAuthority);
    return e ? { system: e.system, remoteId: e.remoteId } : null;
  }

  /** Replaces this window's entry in place (later ones for it are dropped), or appends one; every other raw entry stays verbatim. */
  async function record({ system, remoteId }, remoteAuthority) {
    const raw = config().get(SETTING) ?? [];
    if (!Array.isArray(raw)) throw new Error(`codeConductor.${SETTING} is not an array; fix it in settings.json first`);
    const entry = { system, remoteId, remoteAuthority };
    const isWindow = (e) => isObject(e) && Object.hasOwn(e, 'remoteAuthority') && e.remoteAuthority === remoteAuthority;
    const first = raw.findIndex(isWindow);
    const next = first === -1
      ? [...raw, entry]
      : raw.flatMap((e, i) => (i === first ? [entry] : isWindow(e) ? [] : [e]));
    if (JSON.stringify(next) === JSON.stringify(raw)) return;
    await config().update(SETTING, next, vscode.ConfigurationTarget.Global);
  }

  /** The picker's items: cc's choices, then the Systems seen in links that are not among them; this window's current one is marked. */
  async function pickItems(current) {
    const { choices, problem } = await loadSystemChoices(relay);
    if (problem) vscode.window.showWarningMessage(`cc: could not list cc's Systems (${problem}); showing this machine and the Systems seen in links.`);
    const all = [...choices];
    for (const s of seen) if (!all.some((c) => sameSystem(c, s))) all.push({ ...s });
    return all.map((c) => ({
      label: systemLabel(c),
      description: `${c.label ?? ''}${current && sameSystem(current, c) ? `${c.label ? ' · ' : ''}this window` : ''}`,
      system: { system: c.system, remoteId: c.remoteId },
    }));
  }

  /** The command: maps this window to `ref` (the offer's action), or to a System picked from cc's and those seen in links. */
  async function mapWindow(ref) {
    const win = thisWindow();
    if (!win) {
      vscode.window.showErrorMessage("cc: this window's System can't be identified: it is a Remote window with no remote folder open, or the extension runs on the remote side, where VS Code does not tell it the window's authority.");
      return;
    }
    let system = isSystemRef(ref) ? { system: ref.system, remoteId: ref.remoteId } : null;
    if (!system) {
      const pick = await vscode.window.showQuickPick(await pickItems(systemOf(win.remoteAuthority)), { placeHolder: 'The cc System this window works on' });
      if (!pick) return;
      system = pick.system;
    }
    try {
      await record(system, win.remoteAuthority);
    } catch (e) {
      vscode.window.showErrorMessage(`cc: could not map this window to ${systemLabel(system)}: ${e?.message ?? e}`);
      return;
    }
    vscode.window.showInformationMessage(`cc: this window is mapped to ${systemLabel(system)}.`);
  }

  return {
    thisWindow,
    systemOf,
    /** The System this window is mapped to, or null (unmapped, or the window unknown). */
    windowSystem() {
      const win = thisWindow();
      return win ? systemOf(win.remoteAuthority) : null;
    },
    /** Whether `authority` (a non-empty remote authority) is mapped to `target`'s System (system and remoteId, null included). Exact compare. */
    isMapped(target, authority) {
      if (!nonEmpty(authority)) return false;
      const mapped = systemOf(authority);
      return mapped !== null && sameSystem(mapped, target);
    },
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

module.exports = { SETTING, remoteFolder, systemLabel, createSystems };
