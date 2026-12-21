'use strict';
// The choices of cc: Map This Window to a cc System, built from what cc says about its Systems (through the side bar's relay).

const { LOCAL_SYSTEM } = require('./ccContract');

const LOCAL = { system: LOCAL_SYSTEM, remoteId: null };

const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const nonEmpty = (v) => typeof v === 'string' && v.length > 0;

/**
 * The targets a user can map a window to, as `[{system, remoteId, label}]`, in cc's registry order without duplicates.
 * `rows` is cc's Systems list (each with the `projects` that name it); `remotesById` maps a System id to cc's `remotes` answer for
 * it (absent when it could not be asked; only `state: 'listed'` carries targets).
 * Local yields only its own machine. Any other System yields its default target, then the targets of a `listed` answer in the
 * provider's order, then the targets its projects already use. The local machine comes first when the registry lacks it.
 */
function systemChoices(rows, remotesById = {}) {
  const out = [];
  const add = (system, remoteId, label) => {
    if (out.some((c) => c.system === system && c.remoteId === remoteId)) return;
    out.push({ system, remoteId, label: typeof label === 'string' ? label : undefined });
  };
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!isObject(row) || !nonEmpty(row.id)) continue;
    add(row.id, null, row.label);
    if (row.id === LOCAL_SYSTEM) continue;
    const answer = remotesById[row.id];
    if (isObject(answer) && answer.state === 'listed' && Array.isArray(answer.remoteIds)) {
      for (const id of answer.remoteIds) if (nonEmpty(id)) add(row.id, id, row.label);
    }
    if (Array.isArray(row.projects)) {
      for (const p of row.projects) if (isObject(p) && nonEmpty(p.remoteId)) add(row.id, p.remoteId, row.label);
    }
  }
  if (!out.some((c) => c.system === LOCAL_SYSTEM)) out.unshift({ ...LOCAL, label: undefined });
  return out.map((c) => (c.label === undefined ? { system: c.system, remoteId: c.remoteId } : c));
}

/**
 * Asks cc (`relay(msg)` → {ok, value | code, error}) for its Systems and each non-local System's targets: one cc call per relay op.
 * Resolves to `{choices, problem}`; `problem` is null unless cc's Systems could not be listed (cc answering 501 SYSTEMS_UNAVAILABLE,
 * i.e. it has no Systems feature, is not a problem), in which case `choices` is only the local machine.
 */
async function loadSystemChoices(relay) {
  const listed = await relay({ op: 'listSystems' });
  if (!listed.ok && listed.code === 'SYSTEMS_UNAVAILABLE') return { choices: [{ ...LOCAL }], problem: null };
  if (!listed.ok) return { choices: [{ ...LOCAL }], problem: `${listed.code}: ${listed.error}` };
  if (!Array.isArray(listed.value)) return { choices: [{ ...LOCAL }], problem: 'cc answered without a Systems list' };
  const rows = listed.value;
  const ids = rows.filter((r) => isObject(r) && nonEmpty(r.id) && r.id !== LOCAL_SYSTEM).map((r) => r.id);
  const answers = await Promise.all(ids.map((system) => relay({ op: 'listRemotes', system })));
  const byId = {};
  ids.forEach((id, i) => { if (answers[i].ok) byId[id] = answers[i].value; });
  return { choices: systemChoices(rows, byId), problem: null };
}

module.exports = { LOCAL, systemChoices, loadSystemChoices };
