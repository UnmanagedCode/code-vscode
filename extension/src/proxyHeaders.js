'use strict';
// The header policy of the loopback proxy: pure functions over raw header lists, no I/O.

/** Framing sources the proxy admits next to its own origin: desktop VS Code webview and file contexts. */
const FRAME_ANCESTOR_SOURCES = ["'self'", 'vscode-webview:', 'vscode-file:'];
const FRAME_ANCESTORS_POLICY = `frame-ancestors ${FRAME_ANCESTOR_SOURCES.join(' ')}`;

const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade']);
const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]']);
const FRAME_ANCESTORS_DIRECTIVE = /^\s*frame-ancestors(?=\s|$)/i;

/** `[name, value, name, value, …]` (node's `rawHeaders`) → `{lowercased name: value | [values]}`; repeats become arrays. */
function groupHeaders(rawHeaders) {
  const out = {};
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    const name = rawHeaders[i].toLowerCase();
    const value = rawHeaders[i + 1];
    if (!(name in out)) out[name] = value;
    else out[name] = [].concat(out[name], value);
  }
  return out;
}

/** The names a message's `Connection` header marks hop-by-hop, plus the fixed set. */
function hopNames(headers) {
  const names = new Set(HOP_BY_HOP);
  for (const token of [].concat(headers.connection ?? []).join(',').split(',')) if (token.trim()) names.add(token.trim().toLowerCase());
  return names;
}

/** Whether an incoming `Host` may be served: a loopback name on any port, or one of the `admitted` authorities (a Set of lowercase `host[:port]`). */
function hostAdmitted(host, admitted) {
  if (typeof host !== 'string' || !host) return false;
  let parsed;
  try { parsed = new URL(`http://${host}`); } catch { return false; }
  if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) return false;
  return LOOPBACK_HOSTNAMES.has(parsed.hostname) || admitted.has(host.toLowerCase());
}

/**
 * The request headers sent to cc, as `{name: value | [values]}`. `Host` becomes the upstream authority; `Origin` becomes the
 * upstream origin only when its authority equals the incoming `Host` (a page this proxy served); any other Origin, `null`
 * included, passes through. With `upgrade`, `Upgrade` and `Connection` are kept for a WebSocket handshake.
 */
function upstreamRequestHeaders(rawHeaders, { upstream, upgrade = false }) {
  const headers = groupHeaders(rawHeaders);
  const target = new URL(upstream);
  const drop = hopNames(headers);
  if (upgrade) { drop.delete('upgrade'); drop.delete('connection'); }
  for (const name of drop) delete headers[name];
  const incomingHost = String(headers.host ?? '').toLowerCase();
  const origin = headers.origin;
  if (typeof origin === 'string' && incomingHost) {
    let from = null;
    try { from = new URL(origin); } catch { /* "null" or malformed: not ours */ }
    if (from && from.host === incomingHost) headers.origin = target.origin;
  }
  headers.host = target.host;
  return headers;
}

function stripFrameAncestors(policyList) {
  const kept = [];
  for (const policy of policyList.split(',')) {
    const directives = policy.split(';');
    if (!directives.some((d) => FRAME_ANCESTORS_DIRECTIVE.test(d))) { kept.push(policy); continue; }
    const rest = directives.filter((d) => !FRAME_ANCESTORS_DIRECTIVE.test(d));
    if (rest.some((d) => d.trim())) kept.push(rest.join(';'));
  }
  return kept.join(',');
}

function relativeLocation(value, upstreamOrigin) {
  let url;
  try { url = new URL(value); } catch { return value; }
  if (url.origin !== upstreamOrigin) return value;
  // A path starting with `//` (also from `/\` or `/..//`) would read as a scheme-relative URL to another host: leave it absolute.
  return url.pathname.startsWith('//') ? value : `${url.pathname}${url.search}${url.hash}`;
}

/**
 * The response headers sent to the client, as `{name: value | [values]}`: `X-Frame-Options` dropped, every `frame-ancestors`
 * removed from the CSP headers and one policy of ours added, an absolute `Location` on the upstream origin made path-absolute (never into a `//…` URL).
 * Hop-by-hop headers are dropped, except `Upgrade`/`Connection` with `upgrade`.
 */
function clientResponseHeaders(rawHeaders, upstreamOrigin, { upgrade = false } = {}) {
  const headers = groupHeaders(rawHeaders);
  const drop = hopNames(headers);
  if (upgrade) { drop.delete('upgrade'); drop.delete('connection'); }
  for (const name of drop) delete headers[name];
  delete headers['x-frame-options'];
  const csp = [].concat(headers['content-security-policy'] ?? []).map(stripFrameAncestors).filter((p) => p.trim());
  headers['content-security-policy'] = [...csp, FRAME_ANCESTORS_POLICY];
  if (typeof headers.location === 'string') headers.location = relativeLocation(headers.location, upstreamOrigin);
  return headers;
}

/** The head of an HTTP/1.1 response written by hand (a relayed 101 or non-101 answer to an upgrade). */
function serializeResponseHead(statusCode, statusMessage, headers) {
  const lines = [`HTTP/1.1 ${statusCode} ${statusMessage ?? ''}`.trimEnd()];
  for (const [name, value] of Object.entries(headers)) for (const v of [].concat(value)) lines.push(`${name}: ${v}`);
  return `${lines.join('\r\n')}\r\n\r\n`;
}

module.exports = { FRAME_ANCESTOR_SOURCES, FRAME_ANCESTORS_POLICY, hostAdmitted, upstreamRequestHeaders, clientResponseHeaders, serializeResponseHead };
