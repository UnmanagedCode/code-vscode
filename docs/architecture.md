# Architecture

```
VS Code extension host                   webview panels (one editor tab per session tree)          cc
 proxy (127.0.0.1:<port>) ◄─────────────── iframe  cc document ─► /plugins/code-vscode/?focus=<sid>   (framing policy set here;
  │  └─ HTTP + WebSocket, rewritten ──────► iframe  relay (hidden) ─► /plugins/code-vscode/relay ─► cc REST   cc and plugins unchanged)
 tabs ─┬─ tab+view ─ postMessage ─► webview.js        plugin views nested in cc's document load through the same proxy origin
       └─ tab+view ─ postMessage ─► webview.js
 sidebar ─ channel ─ postMessage ─► webview.js ─► iframe  cc side bar page ─► /plugins/code-vscode/?view=sidebar&…   (activity-bar WebviewView)
 sidebar.openSession ─► tabs.openSession;  tabs.onActiveSession ─► sidebar.setActive
 chipSync ─► tabs.onChip ─► visible tabs' chipWriter ─► (chip writes)
```

## Components

| Path | Responsibility |
|---|---|
| `conductor.plugin.json` | cc plugin manifest: backend `node plugin/server.mjs`, health `/health`, no frontend |
| `plugin/server.mjs` | HTTP wiring: routes to embed / relay / health, reads `$PORT` and `$CONDUCTOR_URL` |
| `plugin/embed.mjs` | `ccRootFromPrefix`, `injectHead`, `serveDocument` (cc's CSP passes through unchanged) |
| `plugin/embedTheme.mjs` | the theme shim (`installThemeShim`, shipped as source by `themeScript`), `THEME_STORAGE_KEY`, `THEME_MESSAGE_TYPE` |
| `plugin/relayCore.mjs` | relay logic, imported by the browser page and by node tests |
| `plugin/relay.mjs`, `relay.html` | browser glue and the relay page |
| `extension/src/proxy.js` | `createProxy` (listen, port policy, HTTP and WebSocket forwarding, `admit`, `close`), `createProxies` (one proxy per cc origin, `dispose`), `preferredPortFor` |
| `extension/src/proxyHeaders.js` | pure header policy: `FRAME_ANCESTOR_SOURCES`, `hostAdmitted`, `upstreamRequestHeaders`, `clientResponseHeaders`, `serializeResponseHead` |
| `extension/src/extension.js` | wiring only: `activate(context, vscode)` builds the chip source, the proxies and the registry, registers the serializer and `codeConductor.open`; disposing the subscriptions closes the proxies |
| `extension/src/ccContract.js` | the cc embedding contract (version 1) as the host sees it: `encode`, `decode`, `isTopLevel`, `sidebarParams`; the only module with its spellings |
| `extension/src/placement.js` | `createRecency` (cc tabs, most recently active first), `newTabColumn`, `isCcTabButton`, `WEBVIEW_PANEL_SCHEME`: the one placement helper |
| `extension/src/tabs.js` | registry of tabs (`all`, `byRoot`, `recency` for the last-active tab), the picker flow (`open`), `openSession`, report handling, the serializer, chip fan-out (`onChip`, `pushTo`, `eligible`), `onActiveSession`, the status bar |
| `extension/src/tab.js` | one tab's lifecycle: start/bind, `navigate`, `onCcLoad`, `onShown`, relay readiness (`RELAY_READY_TIMEOUT_MS`), states, `unbind`, chip results |
| `extension/src/webviewChannel.js` | the channel to one webview (tab panel or side bar view): `renderHtml` and CSP, ready flag, pending requests, `load` / `showMessage` / `setDocument`, `toCc`, `saveState`, events `ready`, `connect`, `ccLoad`, `cc` |
| `extension/src/view.js` | `createPanel`, `createTabView`: the channel plus a panel's title, icon, visibility, column, reveal |
| `extension/src/sidebar.js` | the activity-bar `WebviewView` provider: `createSidebar` (`VIEW_ID`, `provider`, `setActive`), connect / retry, `openSession` in, `activeSession` out |
| `extension/media/webview.js` | the page script: a contract-free pipe between the extension and the cc and relay frames; sets frame `src` from `data-src` after installing its listeners; persists the webview state |
| `extension/media/cc-activitybar.svg` | cc's `web/public/icon.svg` without its background rect (an activity-bar icon is drawn as a mask, so it must be transparent); re-copy when cc's icon changes |
| `extension/media/cc-icon.png`, `cc-light.png`, `cc-dark.png` | copies of cc's `web/public/icon-512.png` (Extensions list, manifest `icon`), `favicon-32.png` (light themes) and `favicon-32-dark.png` (dark themes) (tab `iconPath` and the cc: Open button); re-copy when cc's icon changes |
| `extension/src/theme.js` | `themeOf` / `currentTheme`: VS Code's `ColorThemeKind` → `'dark'` \| `'light'` (high contrast maps to its own side) |
| `extension/src/chipSync.js`, `chipShape.js` | the chip source: editor events → debounced chips (each carries a `seq`), `refresh()`, `latestShown(column)` (catch-up source); editor state → `{kind, title, data}` |
| `extension/src/chipWriter.js` | one session's write queue: one write in flight, newest pending wins, file-chip dedupe, the last received `seq` (`has`) |
| `extension/src/picker.js`, `endpoints.js`, `migrations.js` | picker items and prompt; relay, document and side bar URLs from the proxy's origin plus `serverUrl`'s path, the proxy's URL passed through `asExternalUri` only on the workspace side; legacy-state migration (`takeLegacySessionId`) and panel-state upgrade (`upgradePanelState`) |

## Why the proxy

- **Framing.** cc's plugin views are iframes inside cc's document inside the webview, and `frame-ancestors` is checked against every ancestor, `vscode-webview:` included. A plugin sends `frame-ancestors 'self'` or, with none, cc adds `X-Frame-Options: SAMEORIGIN`, so a plugin link showed an empty screen. The proxy owns the framing policy: every response loses `X-Frame-Options` and every `frame-ancestors`, and gains one policy `frame-ancestors 'self' vscode-webview: vscode-file:`. cc and the other plugins are unchanged. The proxy stays a byte-transparent forwarder (no HTML buffering); `<base>` and the theme shim stay in the plugin.
- **Host and Origin.** Host out is always cc's own; Origin is rewritten only for a page the proxy served, so cc's and the plugins' Origin↔Host guards behave as against cc directly; unknown incoming Hosts get 421 (DNS rebinding). Rules and reasons: `docs/protocol.md` "Proxy".
- **Port.** `127.0.0.1` only. Preferred port: sha256 of the workspace storage URI and cc origin mapped into 49152–65535 (stable per workspace, so per-origin storage such as drafts survives reloads); `EADDRINUSE` is retried for about a second (the previous host may still be releasing it), then any free port, logged once. An empty window (no storage URI) takes any port. A second window on the same workspace falls back to its own port and never reuses the first window's proxy.
- **Lifecycle.** One proxy per cc origin per window, started by the first `endpoints()` call, closed (listener and every socket, upgraded ones included) on deactivation. Changing `serverUrl` adds a proxy; loaded tabs keep the old one.
- **Node 16.** The engine is Electron 22 / Node 16.17: no `closeAllConnections`, no `headersDistinct`, no global `fetch` in extension code.

## Why the relay

- Every cc call (list, create, health, chip) is made by the browser context that already renders cc, from cc's own origin (the proxy's). One network path: whatever reaches cc for the embed reaches the API, including the `asExternalUri`-forwarded proxy (workspace side).
- No CORS (cc sends none) and no host/webview location mismatch in a Remote window. The extension host makes no API calls; it only forwards bytes through the proxy.
- A separate relay frame leaves cc's UI untouched apart from `<base>`; the relay is the plugin's own testable code.
- Cost: chips flow only to a tab that exists (a closed tab has no relay) and is alive, hence `retainContextWhenHidden`, and only while it is visible, plus catch-up when shown later under the rule in `docs/features.md` (Chip); the relay reporting ready triggers a push to that tab when it is visible. The picker's list call also needs a tab's relay, so it runs on a ready tab or on a transient new one.

## Why `<base>` and the theme shim

cc's document uses root-relative assets, so a document served at `/plugins/code-vscode/` needs `<base href="<ccRoot>/">`. The plugin passes cc's CSP through unchanged; framing is the proxy's job (above).

The same injection point carries the theme shim, ahead of cc's own pre-paint script so the emulated `prefers-color-scheme` and hidden stored choice are in place before cc reads them. cc's CSP is only `frame-ancestors`, so inline scripts run; a stricter cc `script-src` would stop the shim. Plugin views copy cc's theme from the parent document (cc's `pluginBridge`), so they follow the shim as long as they are same-origin with the cc document, which they are through the proxy.

## Security notes

- Any `vscode-webview:` / `vscode-file:` context that knows the proxy's port may frame anything served through it: cc's whole UI and every plugin, code-terminal included. Accepted: a webview's content is controlled by an extension, which already runs arbitrary code in the extension host (it can spawn shells or call cc's API directly). The residual risk is clickjacking by a webview that renders untrusted HTML.
- Web pages gain nothing: ordinary web origins are not in `frame-ancestors`; their requests reach cc with their own Origin and get what they would get at cc directly; DNS-rebinding requests are refused by the Host admission (stricter than cc direct).
- The proxy binds `127.0.0.1` only. With a non-loopback `serverUrl` it exposes that cc to local processes, which could reach it directly anyway.
- The plugin no longer widens framing: at cc's own origin its pages are framable only by cc.
- The embedded cc runs under cc's own `--ui` mode; `?focus` grants no control.
- The shim accepts theme messages only from `window.parent` with a `vscode-webview://` origin; it never writes storage.
- The relay accepts parent messages only from a `vscode-webview:` origin; the outer webview accepts relay messages only from the relay frame at the proxy's origin, and forwards a cc-frame message only from that frame's window on that origin, never acting on it; the extension decodes it strictly per receiver (`ccContract.js`).

## Tests (`npm test`)

- Plain `node:test`, no dependencies; extension modules are CommonJS and imported through `createRequire`.
- Injected fakes: a fake upstream `http.Server` for the plugin, a fake `fetch` and message events for `relayCore`, fake editor event emitters with `mock.timers` for `chipSync`, `tests/fakes/vscode.mjs` (`createFakeVscode`: panels with settable `visible`/`active`, scripted quick picks, a scripted relay behind `postMessage`, editor emitters, `window.visibleTextEditors`, per-panel `viewColumn`, `createWebviewPanel` honouring `show.viewColumn`, `revealArgs` recorded) for `tabs`, `view` and the wiring test; fake view and writer for `tab`; `media/webview.js` run in `node:vm`; `tests/extension-wiring.test.mjs` drives the real `activate()` (command → picker → panel → relay → chip); `tests/manifest.test.mjs` guards that the manifest's activation event, menu commands, contributed commands and `extensionKind` match the code, and that every icon path (manifest `icon`, command icons, the tab's `iconPath`) resolves to a shipped file, with the tab and the button sharing one icon pair; `tests/endpoints.test.mjs` pins when `asExternalUri` is called and on what; the fake has `ExtensionKind` and an `externalCalls` log of `asExternalUri` arguments.
- `tests/proxy-headers.test.mjs` (pure header policy) and `tests/proxy.test.mjs` (a real proxy in front of fake upstream servers on loopback: framing rewrite, bodies, streaming and abort, Host/Origin, 421, 502, WebSocket, HTTPS with the test-only certificate in `tests/fixtures/tls/`, port policy, dispose); `tests/fakes/proxies.mjs` is the fake `proxies` for `endpoints`, `tab` and `tabs` tests; `tests/extension-wiring.test.mjs` runs the real `createProxies` and checks disposal closes the listener.
- `tests/real-cc.smoke.test.mjs` is skipped unless `RUN_REAL_CC=1`; then a missing `CC_URL` fails. It starts the real `createProxy` against `CC_URL` and checks framing headers, the relay, `/ws` Origin handling and 421 through it.
- `tests/embed-theme.test.mjs` runs the shim against a fake window; `tests/theme.test.mjs` pins the theme-kind mapping; `tests/fakes/vscode.mjs` has `ColorThemeKind`, `activeColorTheme` and `fireColorTheme`.
- `tests/real-cc-theme.smoke.test.mjs` (`RUN_REAL_CC=1`; a missing `CC_URL` or `CHROME_BIN` fails, not skips) drives a headless Chromium through `tests/support/cdp.mjs` against a scratch cc: it probes cc's storage key, then checks first paint, no flip, no change to any localStorage item at load or on the live switch, and the origin check. It posts a synthetic `MessageEvent` because a real `vscode-webview:` parent exists only inside VS Code.
- `tests/makefile.test.mjs` runs the real `Makefile` (`make -f <repo>/Makefile -C <tmp>`) on a temp fixture holding a copy of `extension/package.json`, with a PATH of only `sed` plus stub `code`/`node`/`npm` scripts that log their argv; it pins the sed-read `.vsix` name against `JSON.parse`, the node-free install path, and that with node/npm `install` still builds first.
- `tests/real-cc-embed.smoke.test.mjs` (`RUN_REAL_CC=1`; a missing `CC_URL` or `CHROME_BIN` fails) renders the real webview document and `webview.js` in a headless Chromium as a cross-origin, non-opaque parent on its own loopback port, in front of the real proxy and a scratch cc. The proxy admits only `vscode-webview:` / `vscode-file:` parents, so the test browser alone adds the host's origin to the proxy's responses (CDP `Fetch`, fulfilling each response with a widened `frame-ancestors`); the proxy's rules are unchanged. `tests/support/cdp.mjs` reaches the frames (`trackFrames`, `frameEvaluate`). The test browser runs with `--disable-features=LocalNetworkAccessChecks`: otherwise Chromium blocks cc's WebSocket from the page framed by a host on another loopback origin, and cc never reports a session. The theme shim accepts only a `vscode-webview://` parent, so the live theme switch is a message synthesised inside the cc frame, as in the theme smoke test. It checks `sessionShown` delivery, `showSession` answered and not answered for an unknown session, a wrong version or origin ignored, the side bar page without theme toggle or lens tabs, and a Conduct click posting `openSession`.
- Not automatable: whether VS Code's own `vscode-webview://` origin is non-opaque in the cc page's `location.ancestorOrigins`, which decides whether cc sends `openSession` / `sessionShown`. Check it in desktop VS Code: the side bar shows Conductors only, a click opens a tab, in-tab navigation moves the side bar highlight, Conduct opens a tab that survives 90 s, a window reload reopens the last-shown session, and a stopped cc shows Connect that recovers.
- `tests/webview-layout.browser.test.mjs` (needs no cc; skipped without `CHROME_BIN`, but with `RUN_REAL_CC=1` a missing `CHROME_BIN` fails) renders the real `renderHtml` document in headless Chromium with VS Code's default webview styles and a stub cc frame, and asserts neither document overflows and the cc frame fills the tab across a size sweep.
- VS Code itself is not automated; the end-to-end check is manual in desktop VS Code.

## Tab lifecycle

- A tab is **bound** when it has a tree (`tab.root`, and an entry in `tabs`' `byRoot`) and **unbound** otherwise (the transient picker host, a restored panel with no state, an ended tab). `tab.sid` is the session of that tree the cc frame shows. Invariant: at most one tab per tree; every claim goes through `claim`, and a bind reveals the existing tab instead of binding a second.
- Following: the cc frame reports `sessionShown`; `tabs` decodes it (ignored for an unbound tab). Same tree → `tab.onShown` (new `sid`, state saved with `saveState`). A tree another tab owns → that owner is revealed and navigated, and the reporting tab is disposed (the existing owner wins, as on restore). A new unowned tree → the tab is re-keyed (`claim`), its chip writer restarts, and it is pushed the current chip.
- Navigating: `tab.navigate(sid)` never waits. After a `ccLoad` it posts `showSession` at once; before, it queues the request for the next load. `tab.sid` changes only on a report, so a `showSession` cc ignores (unknown session) leaves the tab as it was. Every `ccLoad` re-sends `showSession` for the queued session, else the last reported one. A report that precedes a reloaded page's own `ccLoad` wins over the re-send.
- Eligibility: `eligible(tab)` is a tab on a top-level session (`isTopLevel`); chips (`onChip`, `pushTo`, `catchUp`) require it on top of visibility, and writes target `tab.root`. Becoming eligible within the same tree (navigating back) runs `catchUp` (not forced, seq-gated).
- Active session: `refreshActive` (run wherever the status bar refreshes, coalesced to the end of the turn) reports the last-active tab's `sid`, `null` with none, to `onActiveSession` listeners; `extension.js` forwards it to `sidebar.setActive`.
- Creation: the picker's and the side bar's `openNew` create a panel bound from its first render (`documentUrl`, `sessionId` and `rootSessionId` in the first `load`), so its webview state names session and tree from the start; the tree is claimed synchronously, so two fast `openSession` requests make one tab. Binding an unbound tab uses its loaded relay: `setDocument(url, {sessionId, rootSessionId})` posts `showDocument`, and `webview.js` stores both.
- Picker host: the `target` tab, else the last-active ready tab, else any ready tab, else a new transient tab. A host without a loaded relay loads one first. A transient host is disposed on cancel or failure; an unbound target gets its message page back. A pick binds an unbound host in place only when the host is the target, transient, or already in the placement column; otherwise a new tab opens in the placement column and the host gets its notice back.
- Placement: `placement(pred)` = `newTabColumn(recency, pred)` is the only place a new tab's column is decided (`createPanel(vscode, extensionUri, column)`; undefined → `ViewColumn.Beside`). `recency` also drives the status bar, `pickHost` and the active session. `extension.js` passes `fromCcTabButton: isCcTabButton(resource, context)`: editor-title commands get `(resourceUri, {groupId})`, `groupId` is internal and maps to no group, and a title click does not focus its group, so the button's group is guessed as the most recently active visible cc tab (`pred` = visible); the `webview-panel` URI scheme only tells a cc-tab click from a text-tab click. A visible unbound clicked tab becomes the `target`.
- Visibility: `view.isVisible()` reads `panel.visible` at the moment of use. A hidden → visible transition (tracked per tab in `adopt`) calls `catchUp`; any other view-state change only updates the last-active tab.
- `view` emits `ready`, `connect`, `viewState` and `close`. On `close` the tab is disposed (its generation bumped so an in-flight start/bind abandons its steps, its writer disabled), removed from the registry, and the status bar recomputed. No chip is cleared: the relay is gone.
- Ended: `SESSION_NOT_LIVE` from a chip write calls `tab.unbind('ended')`: writer disabled, session released, the page shows `Session ended.` with the button, and the re-render stores `sessionId: null` so a reload restores it unbound.
- Restore (`tabs.serializer`): the state is upgraded (`upgradePanelState`); its tree not yet owned → adopt and `tab.start(sid, root)`; already owned → dispose the restored panel; no `sessionId` key → try the legacy migration (a `{sessionId: null}` state is an unbound tab and leaves the legacy key) (the session is its own tree), else adopt unbound. VS Code revives a hidden (background) tab only when it is first shown, so a never-prompted conductor in a tab hidden at reload can be reaped (the 60 s reap in `docs/protocol.md`); no API reveals it without making it the group's active editor.

## On-disk state

- Webview state per panel (`{sessionId, rootSessionId}`), owned by VS Code, written by `media/webview.js`. `upgradePanelState` (`migrations.js`) gives a state with a session and no tree that session as its root (such a tab only ever showed a top-level conductor); a state already in the current shape, or unbound, is returned as it is. It runs at restore, the only point a panel's state exists.
- `workspaceState` key `codeConductor.sessionId` belonged to the single-tab extension. Migration: `takeLegacySessionId` (`migrations.js`) runs when a restored panel has no `sessionId` in its state (the one pre-upgrade tab): it returns the stored id and deletes the key, so it applies once and later stateless restores are unbound. It runs at restore, not at startup, because a background panel's state is only available when VS Code revives it. A leftover key whose tab was closed before the upgrade is never read.
