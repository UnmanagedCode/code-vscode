'use strict';
// Compiles `codeConductor.pathMappings` and applies it: cc-side (POSIX) paths ↔ the paths this local VS Code window reads.
const os = require('node:os');

const SETTING = 'pathMappings';
const DRIVE = /^[A-Za-z]:[\\/]/;
const DRIVE_PREFIX = /^[A-Za-z]:/;
// `~` or `${userHome}` leading the path, followed by the end or a separator.
const HOME_TOKEN = /^(?:~|\$\{userHome\})(?=$|[\\/])/;

const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const nonEmpty = (v) => typeof v === 'string' && v.length > 0;
const stripTrailing = (p) => p.replace(/\/+$/, '');

/** One raw entry → {entry} or {reason}. */
function compileEntry(raw, home) {
  if (!isObject(raw)) return { reason: 'not an object' };
  if (!nonEmpty(raw.ccPath) || !nonEmpty(raw.vscodePath)) return { reason: 'ccPath and vscodePath must be non-empty strings' };
  if (!raw.ccPath.startsWith('/') || raw.ccPath.startsWith('//')) return { reason: 'ccPath must be a POSIX absolute path' };
  const expanded = raw.vscodePath.replace(HOME_TOKEN, home());
  const absolute = DRIVE.test(expanded) || (expanded.startsWith('/') && !expanded.startsWith('//'));
  if (!absolute) return { reason: 'vscodePath must be an absolute POSIX or drive path (not relative or UNC)' };
  const ccPath = stripTrailing(raw.ccPath);
  const vscodePath = stripTrailing(expanded.replace(/\\/g, '/'));
  if (!ccPath || !vscodePath) return { reason: 'mapping the root is not supported' };
  return { entry: { ccPath, vscodePath, drive: DRIVE_PREFIX.test(vscodePath) } };
}

/** Longest prefix of `path` among `entries` (by `key`), whole segments only; ties go to the earlier entry. Returns {entry, rest}. */
function longest(entries, key, path, caseless) {
  let best = null;
  for (const entry of entries) {
    const prefix = entry[key];
    const fold = caseless(entry);
    const head = path.slice(0, prefix.length);
    const same = fold ? head.toLowerCase() === prefix.toLowerCase() : head === prefix;
    if (!same || (path.length !== prefix.length && path[prefix.length] !== '/')) continue;
    if (!best || prefix.length > best.entry[key].length) best = { entry, rest: path.slice(prefix.length) };
  }
  return best;
}

/**
 * deps: vscode (env.remoteName, workspace.getConfiguration, window.showWarningMessage), homedir (expands `~`).
 * In a Remote window both functions return their input: the setting is a user setting that a Dev Container window on the same
 * mount reads too, and there cc's paths are already the window's.
 */
function createPathMap({ vscode, homedir = os.homedir }) {
  let memo = { key: undefined, entries: [] };

  function entries() {
    const raw = vscode.workspace.getConfiguration('codeConductor').get(SETTING);
    const key = JSON.stringify(raw ?? null);
    if (key === memo.key) return memo.entries;
    const compiled = [];
    const problems = [];
    if (raw !== undefined && raw !== null && !Array.isArray(raw)) problems.push('the setting must be an array');
    (Array.isArray(raw) ? raw : []).forEach((item, i) => {
      const { entry, reason } = compileEntry(item, homedir);
      if (entry) compiled.push(entry);
      else problems.push(`entry ${i + 1}: ${reason}`);
    });
    memo = { key, entries: compiled };
    if (problems.length) vscode.window.showWarningMessage(`cc: codeConductor.pathMappings: skipped ${problems.join('; ')}`);
    return compiled;
  }

  return {
    /** A cc-side path as this window reads it; unchanged when no mapping matches. */
    toWindow(ccPath) {
      if (vscode.env.remoteName) return ccPath;
      const hit = longest(entries(), 'ccPath', ccPath, () => false);
      return hit ? hit.entry.vscodePath + hit.rest : ccPath;
    },
    /** A path as this window reads it, as cc reports it; unchanged when no mapping matches. */
    toCc(windowPath) {
      if (vscode.env.remoteName) return windowPath;
      const hit = longest(entries(), 'vscodePath', windowPath.replace(/\\/g, '/'), (e) => e.drive);
      return hit ? hit.entry.ccPath + hit.rest : windowPath;
    },
  };
}

module.exports = { SETTING, createPathMap };
