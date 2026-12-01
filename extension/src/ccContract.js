'use strict';
// The cc ⇄ host embedding contract (version 1), host side. The only module that spells its envelope, types and URL parameters.

const ENVELOPE_VERSION = 1;
const TYPES = { openSession: 'openSession', activeSession: 'activeSession', sessionShown: 'sessionShown', showSession: 'showSession' };
const SESSION_ID = /^[A-Za-z0-9_-]+$/;
// The lenses the side bar page shows; hostViews is never sent (cc's default: off).
const SIDEBAR_LENSES = ['conductors'];

/** Query parameters that make cc's page the side bar: no theme toggle (the host owns the theme), only `SIDEBAR_LENSES`. */
function sidebarParams() {
  return new URLSearchParams({ view: 'sidebar', lenses: SIDEBAR_LENSES.join(','), themeToggle: '0' });
}

/** The message envelope to post to a cc page. */
function encode(type, fields = {}) {
  return { cc: ENVELOPE_VERSION, type, ...fields };
}

/**
 * A message from a cc page as `{type, sessionId, rootSessionId}`, or null when it is not a version-1 message of a type in
 * `accepted` (the receiver's own set) with well-formed session ids. Unknown fields are ignored.
 */
function decode(data, accepted) {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return null;
  if (data.cc !== ENVELOPE_VERSION || !accepted.includes(data.type)) return null;
  const { sessionId, rootSessionId } = data;
  const ok = (id) => typeof id === 'string' && SESSION_ID.test(id);
  if (!ok(sessionId) || !ok(rootSessionId)) return null;
  return { type: data.type, sessionId, rootSessionId };
}

/** Whether the session is a top-level one: its root (topmost non-conducted ancestor) is itself. */
function isTopLevel({ sessionId, rootSessionId }) {
  return sessionId === rootSessionId;
}

module.exports = { ENVELOPE_VERSION, TYPES, SESSION_ID, SIDEBAR_LENSES, sidebarParams, encode, decode, isTopLevel };
