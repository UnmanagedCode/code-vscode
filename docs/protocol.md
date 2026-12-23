# Protocol

## Plugin routes (`plugin/server.mjs`, served by cc under `/plugins/code-vscode/`)

| Route | Response |
|---|---|
| `GET /`, `/index.html` (any query; `?theme=dark\|light` selects the theme) | cc's `/` document from `$CONDUCTOR_URL`, with `<base href="<ccRoot>/">` then the theme shim `<script>` (`themeScript()` in `plugin/embedTheme.mjs`) as the first children of `<head>`. 502 `text/plain` if cc is unreachable, answers non-200, or the document has no `<head>`. |
| `GET /relay` | The relay page. No `<base>`; `data-cc-root="<ccRoot>"` on `<html>`. |
| `GET /relay.mjs`, `/relayCore.mjs` | Relay scripts, `text/javascript`. |
| `GET /health` | `ok` (the manifest's `healthPath`). |
| other | 404; non-GET 405. |

- `ccRoot`: `X-Forwarded-Prefix` (set by cc's plugin proxy) minus the trailing `/plugins/code-vscode`; empty at the root, `/cc` under `CC_BASE_PATH=/cc`. Values that are not plain paths are treated as empty.
- Document headers: `content-security-policy` is cc's own, unchanged (none if cc sent none); `x-content-type-options: nosniff`; `cache-control: no-store`. Framing widening happens in the extension's proxy (below), not here.
- Theme shim: with `?theme=dark|light` it makes `matchMedia('(prefers-color-scheme: dark)')` report that theme (other queries untouched), makes `localStorage.getItem('code-conductor:theme')` return `null` (never writes), sets `.dark` on `<html>`, and fires `change` on the emulated query when it gets the message below. Any other `theme` value (or none) leaves the page unpatched.
- Relay headers: `default-src 'none'; script-src 'self'; connect-src 'self'; frame-ancestors 'self'`, `nosniff`, `no-store`.
- The manifest declares a backend and no `frontend`, so cc's app switcher has no entry for it; cc's proxy still serves the routes for any enabled plugin with a backend.

## Proxy (`extension/src/proxy.js`, `proxyHeaders.js`)

Loopback reverse proxy to cc's origin (`serverUrl` minus its path; paths and queries are forwarded verbatim). Bound to `127.0.0.1`; HTTP, HTTPS upstreams (default CA validation, SNI) and WebSocket upgrades; bodies and responses are streamed, no response timeouts.

| Rule | Behavior |
|---|---|
| Incoming `Host` | Loopback names (`127.0.0.1`, `localhost`, `[::1]`, any port) or an authority passed to `admit()` (the `asExternalUri` authority, workspace side). Else `421` `text/plain` `code-vscode proxy: Host <h> not admitted`, cc not contacted; an upgrade gets the same answer, then the socket closes. |
| Outgoing `Host` | Always cc's authority from `serverUrl`. |
| Outgoing `Origin` | cc's origin only when the Origin's authority equals the incoming `Host`; any other value (foreign, other loopback port, `vscode-webview://…`, `null`) unchanged; absent stays absent. `Referer` untouched. |
| `Content-Security-Policy` | Per header and per comma-separated policy: every `frame-ancestors` directive removed, policies left empty dropped, other directives untouched; then one policy `frame-ancestors 'self' vscode-webview: vscode-file:` is added (`FRAME_ANCESTOR_SOURCES`). `-Report-Only` untouched. |
| `X-Frame-Options` | Dropped. |
| `Location` | An absolute URL on cc's origin becomes path-absolute; relative and foreign URLs untouched. A path starting with `//` (also via `/\`, `/..//`) stays absolute, never a scheme-relative URL to another host. |
| Hop-by-hop | `connection`, `keep-alive`, `proxy-*`, `te`, `trailer`, `transfer-encoding`, `upgrade` (and names listed in `Connection`) stripped both ways, except `Upgrade`/`Connection` on a handshake. No `X-Forwarded-*` added. |
| Upgrade answer | `101`: status line and rewritten headers relayed, bytes piped both ways, an error on either side closes both. Non-101: relayed (headers rewritten) and closed. |
| Own answers | The proxy's 421 and 502 (HTTP and upgrade) carry `content-security-policy: frame-ancestors 'self' vscode-webview: vscode-file:` and `x-content-type-options: nosniff` too: every response has the framing policy. |
| cc unreachable (incl. TLS failure) | `502` `text/plain` `cc is unreachable at <origin>: <error>`; seen through the relay as `RELAY_TIMEOUT`. |
| Everything else | Status, `set-cookie` (each value), content headers and bodies unchanged. |

- Why Host is rewritten: cc and its plugins then see what a browser opened at `serverUrl` would send. code-terminal refuses a Host naming its own backend port, and an HTTPS cc behind a name-routed reverse proxy needs its name. Why Origin only for the proxy's own authority: any other Origin must fail cc's and the plugins' Origin↔Host guards as it would against cc directly. Why 421: cc does not guard DNS rebinding on plain HTTP.
- Port: preferred `49152 + sha256(<workspace storage URI>\n<cc origin>) mod 16384`, 10 retries 100 ms apart on `EADDRINUSE`, then any free port (one log line); no storage URI → any port.

## Relay messages (`plugin/relayCore.mjs`)

The relay accepts window messages only from `window.parent` with an origin whose scheme is `vscode-webview:`, and replies to that origin. On load it reads `GET api/health` once, then posts `{type: 'ready'}`. If that read fails no `ready` is posted, so the extension reports the relay as unreachable (`RELAY_TIMEOUT`).

Request `{reqId, op, ...args}`; response `{type: 'result', reqId, ok: true, value?}` or `{type: 'result', reqId, ok: false, code, error}`.

| `op` | cc call | `value` |
|---|---|---|
| `listConductors` | `GET api/instances`, keeping rows with `project === '.conduct'`, not `conducted`, `status` not `exited`/`crashed`, and a `sessionId` (cc's `isTopLevelConductor`, `shared/conductors.ts`) | `[{sessionId, displayLabel, status}]` |
| `newConductor` | `POST api/instances` `{project: '.conduct', role: 'conductor', mode: 'bypassPermissions', pristine: true}` (cc's `newConductorSpawnBody('code')`) | `{sessionId}` from the response |
| `health` | `GET api/health` | `{uiMode, focusSessionId}` |
| `setChip {sid, title, data}` | `PUT api/sessions/<sid>/chip` | none |
| `clearChip {sid}` | `DELETE api/sessions/<sid>/chip` without `rev` | none |
| `listSystems` | `GET api/settings/systems` | cc's `systems` array: `[{id, label, …, projects: [{name, remoteId}]}]` (`HOST_ERROR` if the answer has no array) |
| `listRemotes {system}` | `GET api/systems/<system>/remotes` (id URL-encoded; a missing, empty or non-string `system` is `INVALID_ARGUMENT` with no cc call) | cc's body unchanged: `{system, label, state: 'listed', remoteIds}`, or `state: 'not-enumerable' \| 'failed'` with a `reason` |

- View-only gate: chip ops answer `VIEW_ONLY` without writing when `uiMode === 'view'`, or `'interact'` and `focusSessionId !== sid` (cc's `sessionViewOnly`, `shared/viewOnly.ts`). The gate's only health read is the one at load, so a gated op makes at most one cc call (none when the gate refuses it) and its worst case, the relay's 10 s timeout, stays below the extension's 12 s request timeout. The `health` op itself does a fresh `GET api/health` each time.
- `listSystems` and `listRemotes` serve the map command's picker (`systemPicker.js`); each makes exactly one cc call (`remotes` asks the provider afresh), so it stays inside the relay's 10 s timeout. A plugin without them never answers, and the extension's request times out (`REQUEST_FAILED`, 12 s).
- Codes: cc's pass through (`SESSION_NOT_LIVE`, `INVALID_ARGUMENT`, and `SYSTEMS_UNAVAILABLE` (501) from `listSystems`); the relay adds `VIEW_ONLY`, `REQUEST_FAILED` (network error or 10 s timeout) and `HOST_ERROR` (non-2xx with no `code`, or a conductor started without a session id).
- A file chip (empty selection in a file) is ordinary `setChip` data (path and language only); there is no separate op.
- In a local window the chip's `path:` field is the path mapped to cc's side by `codeConductor.pathMappings` (`pathMap.toCc`); a file chip's dedupe key is that same path.
- Chip limits (title 200 characters, data 256 KiB) are cc's `CHIP_TITLE_MAX` / `CHIP_DATA_MAX` in `src/contextChip.ts`, duplicated in `extension/src/chipShape.js`.

## What reaps a new conductor

- A pristine conductor (before its first prompt) is unlisted in `GET /api/instances` and kept alive only by websocket viewers (`pristine_view`), tracked by cc's `PristineTracker` (`src/pristine.ts`).
- With no viewer it is abandoned: at once on `pristine_leave`, after `PRISTINE_REAP_GRACE_MS` (60 s) after a socket close or when nothing ever viewed it. Abandoned with a blank draft it is reaped.
- The tab's embedded cc under `?focus=<sid>` registers as a viewer, so showing the conductor right after `newConductor` keeps it; chip writes have no effect on reaping.
- Consequence: absence from `listConductors` never means ended; only `SESSION_NOT_LIVE` does.

## Webview ↔ extension messages (`extension/media/webview.js`, `extension/src/webviewChannel.js`)

The same channel serves an editor tab's panel and the side bar's view.

| Direction | Message |
|---|---|
| extension → webview (each also carries `token`, see below) | `{type: 'theme', theme: 'dark'\|'light'}` (VS Code's theme changed; other values ignored); `{type: 'relayRequest', msg: {reqId, op, ...}}`; `{type: 'showDocument', url, sessionId, rootSessionId}` (applied only for cc's origin; both ids become the webview state); `{type: 'toCc', data}` (`data` is posted to the cc frame with `targetOrigin` = ccOrigin); `{type: 'saveState', sessionId, rootSessionId}` (sets the webview state without a reload) |
| webview → extension | `{type: 'relayReady'}`; `{type: 'relayResult', msg}` (only from the relay frame with the proxy's origin); `{type: 'connect'}` (Connect button; runs the picker for that tab, or reconnects the side bar); `{type: 'ccMessage', data}` (an object the cc frame posted; see below); `{type: 'ccLoad'}` (the cc frame loaded, on every load) |

- Theme: the webview body carries `data-theme` (the theme at render); the cc document URL carries `&theme=<t>` (`documentUrl` in `extension/src/endpoints.js`, read at call time).
- Webview state: `webview.js` calls `setState({sessionId, rootSessionId})` on load (from `<body data-session-id>` and `data-root-session-id`, empty → `null`), on `showDocument` and on `saveState`. `registerWebviewPanelSerializer` hands it back as `state`; `state.sessionId` is the session the restored tab shows and `state.rootSessionId` its tree. A state without `rootSessionId` is migrated at restore (`upgradePanelState`). A panel with no state is the pre-upgrade tab (see `docs/architecture.md`, on-disk state).
- Each panel has its own channel: request ids, the ready flag and pending requests are per panel. The picker's `listConductors` and `newConductor` run through whichever ready tab hosts it.
- Extension → relay uses an explicit target origin (cc's). The extension times a request out at 12 s (`REQUEST_TIMEOUT_MS`), above the relay's 10 s.
- Webview CSP: `default-src 'none'; frame-src <ccOrigin>` (the proxy's origin as the webview reaches it, or `'none'`); `script-src 'nonce-<n>'`; `style-src <cspSource> 'unsafe-inline'`.
- Frames: the document carries each frame's URL as `data-src`; `webview.js` installs its `message` and cc-frame `load` listeners first and then sets `src`, because a cc page can post before its `load` event.
- Command authentication: every render has its own secret token (`data-token` on `<body>`, generated per render in `webviewChannel.js`), and every extension → webview message carries it as `token`. `webview.js` acts on a message that is not from the relay or cc frame only when its `token` matches the page's; with no token in the page it acts on none. A frame nested in the cc page can post to the webview window but cannot read its DOM, so it cannot issue `relayRequest`, `showDocument`, `toCc`, `saveState` or `theme`. The source window is not relied on.
- Message trust: `webview.js` is a contract-free pipe. A message from the cc frame is forwarded as `ccMessage` only when `event.source` is the cc frame's window, `event.origin` is cc's origin and `data` is an object; anything else (the relay frame, a foreign origin, non-objects) is not forwarded as `ccMessage`. A message from any other source is a candidate command and is subject to the token check above. The webview acts on none of it; the extension decodes it with `ccContract.js`, per receiver.

## cc embedding contract

cc's host-embedding contract, version 1, as the host sees it (cc's `docs/embedding.md` is the authority). `extension/src/ccContract.js` owns every spelling (envelope, type names, id patterns, side bar and focus page URL parameters); nothing else spells them.

| Page | URL parameters (beside `theme`) | Receiver accepts | Receiver sends | Receiver |
|---|---|---|---|---|
| side bar (`endpoints().sidebarUrl(scope)`) | `sidebarParams(scope)`: `lenses=conductors` and no `projectsScope` when `scope` is `null`; else `lenses=conductors,projects` and `projectsScope=<JSON {system, remoteId, paths}>` | `openSession` | `activeSession`, `projectsScope` (`{scope}`: an object, or `null` for none) | `extension/src/sidebar.js` |
| tab's cc document (`documentUrl`) | `focus=<sid>` plus `focusParams()` (`hostOpens=file`) | `sessionShown`, `linkOpen` | `showSession`, `linkOpenResult` | `extension/src/tabs.js` / `tab.js`; `openLink.js` for links |

- `decode(data, accepted)` accepts only a version-1 object of a type in the receiver's own set, with both session ids matching the id pattern; every other type (`openView` included) is ignored. Unknown fields are ignored.
- The side bar URL is the plugin URL plus `sidebarParams(scope)` and `theme=<t>`; the plugin serves cc's document for any query, so the tab and the side bar share one plugin route and the theme shim.
- The tab sends `showSession` and the side bar `activeSession` again after **every** cc frame load (`ccLoad`): the tab with the session it last reported or was asked for meanwhile, the side bar with the current active session (`null` included) and, when the page was loaded with a scope, `projectsScope` for the current scope (cc's self-reload keeps only the URL's, possibly stale, scope). `showSession` for an unknown session gets no answer, so nothing waits on one.
- Scope building: `makeProjectsScope({system, remoteId}, paths)` always carries `remoteId` (`null` included); `scopePath` upper-cases a drive letter (cc compares segments case-sensitively); no path is empty (cc ignores a URL scope that contains one). A scope change that keeps the lens set is posted in place with `encodeProjectsScope(scope)`; one that adds or removes the Projects lens re-renders the page with the new URL.
- A report names `sessionId` and `rootSessionId`: the topmost non-conducted ancestor; the session is top-level exactly when they are equal.

### Link opening (tab only)

The tab's URL declares `hostOpens=file` (`HOST_OPENS`), so cc posts `linkOpen` to the tab for every `#open/file/` link followed in it (transcript, plugin pane, dock, boot hash) before any cc plugin, and waits up to its `LINK_HOST_TIMEOUT_MS` (cc's `web/src/features/links/hostSlot.ts`) for `linkOpenResult`. The side bar declares nothing and ignores `linkOpen`.

- `decodeLinkOpen(data)` accepts only a version-1 `linkOpen` whose `reqId` matches the id pattern, `verb` is `open`, `kind` is in `HOST_OPENS`, and whose `target` has a non-empty string `absPath`, a non-empty string `system` (the cc System's id; cc's own machine is `local`, `LOCAL_SYSTEM`), a `remoteId` that is a string or `null`, and `line` / `endLine` / `col` / `endCol` each `null` or an integer ≥ 1. A rejected message is not answered (cc then falls through at its deadline). Any tab accepts one, bound or not.
- The answer goes back through the same tab's `toCc` as `encodeLinkOpenResult(reqId, 'handled' | 'declined')`.
- A target is **remote** when `system` is not `local` (`isRemoteTarget`), whatever its `remoteId`: a remote System's default target has `remoteId: null`.
- For a local target, in a local window, `absPath` is first rewritten by `pathMap.toWindow` (`codeConductor.pathMappings`; the identity in a Remote window or with no match), and every row below, the UNC check included, applies to the resulting path. A remote target's `absPath` is never rewritten: it is the path on that System's target.
- Decision (`createLinkOpener`, `extension/src/openLink.js`):

| Case | Answer | Opens |
|---|---|---|
| remote target, the window has no `vscode-remote` workspace folder (a local window; the workspace side, whose folders are `file:`; the UI side with no remote folder) | `declined`, without a stat | nothing; no offer |
| remote target, the entry of the first `vscode-remote` folder's `uri.authority` in `codeConductor.systems` is missing or not equal on `system` and `remoteId` (`null` included) (`systems.isMapped`) | `declined`, without a stat | nothing; offers once per System per activation to map this window (an information message with the action "Map this window to `<system>/<remoteId>`", not awaited: the answer is never delayed) |
| remote target mapped to this window | the UNC row and the `vscode-remote` rows below, on the unrewritten `absPath` | |
| `absPath` starts with two slashes or backslashes, in any mix (a UNC path: `\\host\share`, `//host/share`, `\\?\…`), in any window | `declined`, without a URI or stat (no SMB connection) | nothing |
| the window has a `vscode-remote` workspace folder (UI side of a Remote window) and `absPath` starts with `/` | stat `absPath` on that folder's authority (`folder.uri.with({path})`) | |
| the same, with a non-POSIX `absPath` | `declined` | nothing |
| no `vscode-remote` folder, `env.remoteName` set, extension on the UI side (`extensionKind` not `Workspace`) | `declined`, without a stat (the local disk is not checked for a remote's path) | nothing |
| otherwise (local window; workspace side, whose folders are `file:` on the remote) | stat `Uri.file(absPath)` | |
| stat fails, is not a regular file (`type & (File \| Directory)` is not `File`: a directory, device, FIFO, socket, `Unknown`), or exceeds `LINK_STAT_DEADLINE_MS` (kept below cc's timeout) | `declined` | nothing, ever (a late stat result is dropped) |
| stat finds a file | `handled`, sent before opening | `openTextDocument` → `showTextDocument` (`preserveFocus: false`), then `revealRange(…, InCenterIfOutsideViewport)`. If `openTextDocument` rejects, for any reason, the `vscode.open` command opens the same URI with the same column and `preserveFocus: false`, and the link's position is ignored |

- Selection (zero-based, clamped to the file): lines `line`…`endLine ?? line`, whole lines unless `col` (start, 1-based) or `endCol` (inclusive) narrow it; no `line` → no selection. A line past the end clamps to the last line, a column past a line's end to that end.
- Group: `fileColumn(tabColumn, visibleTextEditors)` (`placement.js`): the first visible text editor's group that is not the cc tab's, else `ViewColumn.Beside` (beside the cc tab, the active editor during the click).
- After `handled`, a rejected `showTextDocument` or `vscode.open` shows `cc: could not open <resolved path>: <error>`; a file VS Code's viewer cannot open shows VS Code's own error page in that column. cc is not asked again in either case.

## Webview → cc frame

`{type: 'code-vscode:theme', theme: 'dark'|'light'}` (`THEME_MESSAGE_TYPE`), posted by `webview.js` to the cc frame with `targetOrigin` = ccOrigin on each host `theme` message and on every load of the cc frame. The shim accepts it only when `event.source` is `window.parent`, the origin matches `vscode-webview://`, and the theme is valid and different from the current one.

## cc routes relied on

`GET /api/instances` (fields `id`, `sessionId`, `project`, `conducted`, `status`, `displayLabel`), `POST /api/instances`, `GET /api/health` (`uiMode`, `focus.sessionId`), `PUT`/`DELETE /api/sessions/:sid/chip`, `GET /api/settings/systems` (the registered Systems, each with the `projects` naming it; 501 `SYSTEMS_UNAVAILABLE` without the Systems feature), `GET /api/systems/:id/remotes` (one System's target enumeration, always 200 with a `state`), and the plugin proxy. The gated smoke test (`tests/real-cc.smoke.test.mjs`) catches drift.

Theme: cc's `web/src/app/theme.ts` (reads `prefers-color-scheme: dark` through `matchMedia`, listens to its `change`, reads the choice from `localStorage['code-conductor:theme']`), and the sidebar theme toggle (`button[aria-label="Dark theme"|"Light theme"]`, probed by the smoke test). `tests/real-cc-theme.smoke.test.mjs` catches drift in these; the `web/index.html` pre-paint script is not pinned (the shim paints first).
