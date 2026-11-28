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
- Document headers: `content-security-policy` is cc's own with its `frame-ancestors` directive replaced by `frame-ancestors 'self' vscode-webview: vscode-file:` (`FRAME_ANCESTOR_SOURCES` in `plugin/embed.mjs`; appended when cc sent none; other directives kept); no `x-frame-options`; `x-content-type-options: nosniff`; `cache-control: no-store`.
- Theme shim: with `?theme=dark|light` it makes `matchMedia('(prefers-color-scheme: dark)')` report that theme (other queries untouched), makes `localStorage.getItem('code-conductor:theme')` return `null` (never writes), sets `.dark` on `<html>`, and fires `change` on the emulated query when it gets the message below. Any other `theme` value (or none) leaves the page unpatched.
- Relay headers: `default-src 'none'; script-src 'self'; connect-src 'self'; frame-ancestors <same sources>`, `nosniff`, `no-store`.
- The manifest declares a backend and no `frontend`, so cc's app switcher has no entry for it; cc's proxy still serves the routes for any enabled plugin with a backend.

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

- View-only gate: chip ops answer `VIEW_ONLY` without writing when `uiMode === 'view'`, or `'interact'` and `focusSessionId !== sid` (cc's `sessionViewOnly`, `shared/viewOnly.ts`). The gate's only health read is the one at load, so a gated op makes at most one cc call (none when the gate refuses it) and its worst case, the relay's 10 s timeout, stays below the extension's 12 s request timeout. The `health` op itself does a fresh `GET api/health` each time.
- Codes: cc's pass through (`SESSION_NOT_LIVE`, `INVALID_ARGUMENT`); the relay adds `VIEW_ONLY`, `REQUEST_FAILED` (network error or 10 s timeout) and `HOST_ERROR` (non-2xx with no `code`, or a conductor started without a session id).
- A file chip (empty selection in a file) is ordinary `setChip` data (path and language only); there is no separate op.
- Chip limits (title 200 characters, data 256 KiB) are cc's `CHIP_TITLE_MAX` / `CHIP_DATA_MAX` in `src/contextChip.ts`, duplicated in `extension/src/chipShape.js`.

## What reaps a new conductor

- A pristine conductor (before its first prompt) is unlisted in `GET /api/instances` and kept alive only by websocket viewers (`pristine_view`), tracked by cc's `PristineTracker` (`src/pristine.ts`).
- With no viewer it is abandoned: at once on `pristine_leave`, after `PRISTINE_REAP_GRACE_MS` (60 s) after a socket close or when nothing ever viewed it. Abandoned with a blank draft it is reaped.
- The tab's embedded cc under `?focus=<sid>` registers as a viewer, so showing the conductor right after `newConductor` keeps it; chip writes have no effect on reaping.
- Consequence: absence from `listConductors` never means ended; only `SESSION_NOT_LIVE` does.

## Webview ↔ extension messages (`extension/media/webview.js`, `extension/src/view.js`)

| Direction | Message |
|---|---|
| extension → webview | `{type: 'theme', theme: 'dark'\|'light'}` (VS Code's theme changed; other values ignored); `{type: 'relayRequest', msg: {reqId, op, ...}}`; `{type: 'showDocument', url, sessionId}` (applied only for cc's origin; `sessionId` becomes the panel's webview state) |
| webview → extension | `{type: 'relayReady'}`; `{type: 'relayResult', msg}` (only from the relay frame with cc's origin); `{type: 'connect'}` (Connect button; runs the picker for that tab) |

- Theme: the webview body carries `data-theme` (the theme at render); the cc document URL carries `&theme=<t>` (`documentUrl` in `extension/src/endpoints.js`, read at call time).
- Webview state: `webview.js` calls `setState({sessionId})` on load (from `<body data-session-id>`, empty → `null`) and on `showDocument`. `registerWebviewPanelSerializer` hands it back as `state`; `state.sessionId` names the session the restored tab shows. A panel with no state is the pre-upgrade tab (see `docs/architecture.md`, on-disk state).
- Each panel has its own channel: request ids, the ready flag and pending requests are per panel. The picker's `listConductors` and `newConductor` run through whichever ready tab hosts it.
- Extension → relay uses an explicit target origin (cc's). The extension times a request out at 12 s (`REQUEST_TIMEOUT_MS`), above the relay's 10 s.
- Webview CSP: `default-src 'none'; frame-src <ccOrigin>` (or `'none'`); `script-src 'nonce-<n>'`; `style-src <cspSource> 'unsafe-inline'`.
- Messages from the embedded cc frame are ignored.

## Webview → cc frame

`{type: 'code-vscode:theme', theme: 'dark'|'light'}` (`THEME_MESSAGE_TYPE`), posted by `webview.js` to the cc frame with `targetOrigin` = ccOrigin on each host `theme` message and on every load of the cc frame. The shim accepts it only when `event.source` is `window.parent`, the origin matches `vscode-webview://`, and the theme is valid and different from the current one.

## cc routes relied on

`GET /api/instances` (fields `id`, `sessionId`, `project`, `conducted`, `status`, `displayLabel`), `POST /api/instances`, `GET /api/health` (`uiMode`, `focus.sessionId`), `PUT`/`DELETE /api/sessions/:sid/chip`, and the plugin proxy. The gated smoke test (`tests/real-cc.smoke.test.mjs`) catches drift.

Theme: cc's `web/src/app/theme.ts` (reads `prefers-color-scheme: dark` through `matchMedia`, listens to its `change`, reads the choice from `localStorage['code-conductor:theme']`), and the sidebar theme toggle (`button[aria-label="Dark theme"|"Light theme"]`, probed by the smoke test). `tests/real-cc-theme.smoke.test.mjs` catches drift in these; the `web/index.html` pre-paint script is not pinned (the shim paints first).
