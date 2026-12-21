'use strict';
// The cc ⇄ host embedding contract (version 1), host side. The only module that spells its envelope, types and URL parameters.

const ENVELOPE_VERSION = 1;
const TYPES = {
  openSession: 'openSession',
  activeSession: 'activeSession',
  sessionShown: 'sessionShown',
  showSession: 'showSession',
  linkOpen: 'linkOpen',
  linkOpenResult: 'linkOpenResult',
  projectsScope: 'projectsScope',
};
const SESSION_ID = /^[A-Za-z0-9_-]+$/;
// The reqId rule of linkOpen / linkOpenResult.
const LINK_REQ_ID = /^[A-Za-z0-9_-]+$/;
// The answers to a linkOpen.
const LINK_RESULTS = { handled: 'handled', declined: 'declined' };
// The lens tokens of the side bar page's `lenses` parameter; hostViews is never sent (cc's default: off).
const LENSES = { conductors: 'conductors', projects: 'projects' };
// The URL parameter carrying the Projects lens's host scope (JSON of `makeProjectsScope`).
const PROJECTS_SCOPE_PARAM = 'projectsScope';
// The `#open/<kind>/` link kinds a tab's focus page hands to the host (`hostOpens`); the side bar page shows no links, so declares none.
const HOST_OPENS = ['file'];
// The `system` of a target on cc's own machine (cc's LOCAL_SYSTEM_ID); any other System is remote.
const LOCAL_SYSTEM = 'local';

/** The lenses the side bar page shows: Conductors, plus Projects when the window has a scope (non-null). */
function sidebarLenses(scope) {
  return scope === null ? [LENSES.conductors] : [LENSES.conductors, LENSES.projects];
}

/** The Projects lens's host scope: one System target (`remoteId` always present, null for the default) and the paths it is limited to. */
function makeProjectsScope({ system, remoteId }, paths) {
  return { system, remoteId, paths: [...paths] };
}

/**
 * Query parameters that make cc's page the side bar: no theme toggle (the host owns the theme), the lenses of `sidebarLenses(scope)`
 * and, for a non-null `scope`, the scope as JSON. `scope` is null or a `makeProjectsScope` value.
 */
function sidebarParams(scope = null) {
  const params = { view: 'sidebar', lenses: sidebarLenses(scope).join(',') };
  if (scope !== null) params[PROJECTS_SCOPE_PARAM] = JSON.stringify(scope);
  return new URLSearchParams({ ...params, themeToggle: '0' });
}

/** Query parameters of a tab's focus page beside `focus`: the link kinds the host opens itself (`HOST_OPENS`). */
function focusParams() {
  return new URLSearchParams({ hostOpens: HOST_OPENS.join(',') });
}

/** The message envelope to post to a cc page. */
function encode(type, fields = {}) {
  return { cc: ENVELOPE_VERSION, type, ...fields };
}

const isObject = (data) => data !== null && typeof data === 'object' && !Array.isArray(data);

/**
 * A message from a cc page as `{type, sessionId, rootSessionId}`, or null when it is not a version-1 message of a type in
 * `accepted` (the receiver's own set) with well-formed session ids. Unknown fields are ignored.
 */
function decode(data, accepted) {
  if (!isObject(data)) return null;
  if (data.cc !== ENVELOPE_VERSION || !accepted.includes(data.type)) return null;
  const { sessionId, rootSessionId } = data;
  const ok = (id) => typeof id === 'string' && SESSION_ID.test(id);
  if (!ok(sessionId) || !ok(rootSessionId)) return null;
  return { type: data.type, sessionId, rootSessionId };
}

const lineNumber = (n) => n === null || (Number.isSafeInteger(n) && n >= 1);

/**
 * A `linkOpen` for a kind in `HOST_OPENS` as `{reqId, target}`, or null unless it is a version-1 `linkOpen` with a
 * well-formed `reqId`, verb `open`, a declared kind and a file target whose `absPath` and `system` are non-empty strings, `remoteId`
 * a string or null, and every line/column null or an integer ≥ 1. `target` keeps only the fields the host reads; other fields
 * are ignored.
 */
function decodeLinkOpen(data) {
  if (!isObject(data) || data.cc !== ENVELOPE_VERSION || data.type !== TYPES.linkOpen) return null;
  if (typeof data.reqId !== 'string' || !LINK_REQ_ID.test(data.reqId)) return null;
  if (data.verb !== 'open' || !HOST_OPENS.includes(data.kind) || !isObject(data.target)) return null;
  const { absPath, system, remoteId = undefined, line = null, endLine = null, col = null, endCol = null } = data.target;
  if (typeof absPath !== 'string' || absPath === '') return null;
  if (typeof system !== 'string' || system === '') return null;
  if (remoteId !== null && typeof remoteId !== 'string') return null;
  if (![line, endLine, col, endCol].every(lineNumber)) return null;
  return { reqId: data.reqId, target: { absPath, system, remoteId, line, endLine, col, endCol } };
}

/** Whether a decoded link target lies on a cc System other than cc's own machine (whatever its `remoteId`, null included). */
function isRemoteTarget(target) {
  return target.system !== LOCAL_SYSTEM;
}

/** The host's answer to the `linkOpen` `reqId`: `result` is one of `LINK_RESULTS`. */
function encodeLinkOpenResult(reqId, result) {
  return encode(TYPES.linkOpenResult, { reqId, result });
}

/** The host → cc message that re-scopes the Projects lens in place: `scope` is a `makeProjectsScope` value, or null for no scope. */
function encodeProjectsScope(scope) {
  return encode(TYPES.projectsScope, { scope });
}

/** Whether the session is a top-level one: its root (topmost non-conducted ancestor) is itself. */
function isTopLevel({ sessionId, rootSessionId }) {
  return sessionId === rootSessionId;
}

module.exports = {
  ENVELOPE_VERSION, TYPES, SESSION_ID, LINK_RESULTS, LENSES, PROJECTS_SCOPE_PARAM, HOST_OPENS, LOCAL_SYSTEM,
  sidebarLenses, makeProjectsScope, sidebarParams, encodeProjectsScope, focusParams, encode, decode, decodeLinkOpen, encodeLinkOpenResult, isRemoteTarget, isTopLevel,
};
