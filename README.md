# code-vscode

A [cc](https://github.com/UnmanagedCode/code-conductor) plugin plus a VS Code extension. The extension shows cc conductor sessions in VS Code editor tabs, one session per tab; the live editor selection, or the active file when nothing is selected, becomes the context chip of the sessions in the visible tabs, so the next prompt carries what you were looking at.

## What you get

- `cc` editor tabs, each embedding one conductor without cc's sidebar; split or drag them like any editor. **cc: Open** (also the editor-title button and the status bar) shows a picker of the live conductors plus "New conductor": a session that already has a tab is revealed, any other opens in a new tab. Each tab reconnects to its own session on reload.
- Tabs follow VS Code's light/dark theme (high contrast included), live, with no reload; cc's own theme choice in a browser is not touched.
- Select text in any editor and the chip `file.ts:12-18 (7 lines)` appears in the composer, with the selected code as its data. With nothing selected the chip names the active file (path only).
- A status bar item shows the last-active cc tab's state (`cc: <label>`, `no tab open`, `view-only (no chip)`, `session ended`, or an error code).

Details: [docs/features.md](docs/features.md).

## Quick start

1. **Plugin.** Put this repo in cc's projects root (`PROJECTS_ROOT`) as a project or clone. In cc: Settings → Plugins → Rescan → Enable `code-vscode`. Its backend starts lazily on the tab's first request.
2. **Extension.** `make install` builds `extension/code-vscode-<version>.vsix` and installs it with the `code` CLI. Without `code` on PATH, run `make package` and use Extensions → "Install from VSIX…".
3. Set `codeConductor.serverUrl` (default `http://127.0.0.1:8787`, cc's standard local URL) to cc as seen from the machine the extension runs on.
4. Run **cc: Open** (or click the editor-title button).

## Supported setups

- A local cc.
- A cc forwarded to loopback: `ssh -L 8787:127.0.0.1:8787 <host>` with the default URL, or in a VS Code Remote window the host's loopback URL (`asExternalUri` forwards it).
- Any HTTPS cc URL that needs no login.

## Dev Container window, cc on the Docker host

The manifest declares no `extensionKind`, so in a Dev Container window the extension runs inside the container. There `codeConductor.serverUrl` is resolved in the container, whose loopback is not the host's, and `asExternalUri` forwards a port nothing listens on. Pick one fix, best first.

None of A–C has been exercised in a real Dev Container window.

**A. Run the extension on the UI side** (VS Code desktop on the same machine as cc). Install the `.vsix` in the local VS Code, not in the container, and add to the user settings:

```json
"remote.extensionKind": { "code-conductor.code-vscode": ["ui"] }
```

The id is `publisher.name` from `extension/package.json`. Reload the window.

- `codeConductor.serverUrl` is then resolved on the local machine, so the default reaches cc's host loopback; `asExternalUri` is a no-op there.
- The extension only talks to the VS Code API, never to `fs` or `child_process`, so it needs no access to the container's files.
- Chip `path:` is the document URI (`vscode-remote://…`), not a container or host path: workspace documents are not `file:` documents on the UI side.
- An empty selection writes no file chip (it needs the `file` scheme); selections still chip, with their text.
- Don't set `extensionKind` in the manifest: `ui` would break Remote-SSH, where cc is on the remote.

**B. Host networking.** In `devcontainer.json`: `"runArgs": ["--network=host"]`. Needs Docker Engine on Linux, or Docker Desktop 4.34+ with Settings → Resources → Network → "Enable host networking". The container shares the host's network stack, so every host port is reachable from it; Docker ignores `-p`/`--publish` in this mode. The default `serverUrl` then works unchanged.

**C. A forwarder inside the container.** Needs `socat` in the image. In `devcontainer.json`:

```json
"postStartCommand": "nohup sh -c 'socat TCP-LISTEN:8787,bind=127.0.0.1,fork,reuseaddr TCP:host.docker.internal:8787 &' >/tmp/socat-cc.log 2>&1"
```

`postStartCommand` runs under `/bin/sh` in string form and must exit, or the container won't start. The listener is spawned from inside `nohup sh -c '…&'`, the form a VS Code Remote maintainer suggested when a plainly backgrounded last command did not survive; the dev-containers docs themselves give no pattern for background processes. The log is `/tmp/socat-cc.log`.

- **Docker Desktop:** `host.docker.internal` resolves inside containers. Docker's docs don't say whether it reaches a service bound only to the host's loopback, such as cc's default bind. If it doesn't, use the Linux Engine host-side forwarder below.
- **Docker Engine on Linux:** also add `"runArgs": ["--add-host=host.docker.internal:host-gateway"]`. `host-gateway` resolves to the default bridge's address (`host-gateway-ip` in `dockerd`), and a loopback-bound cc does not listen there. Run a host-side forwarder from that address to cc, e.g. `socat TCP-LISTEN:8787,bind=<bridge address>,fork,reuseaddr TCP:127.0.0.1:8787`. It exposes cc's API to every container on that bridge.

**Don't:**

- Set `serverUrl` to `http://host.docker.internal:8787`: plain `http://` on a non-loopback address is unsupported (see Known limitations).
- Start cc with `HOST=0.0.0.0` (cc's bind address): cc's API is open to anything that reaches its port.

## Known limitations

- code-hub shares behind its login are unsupported (its `hub_auth` cookie is `SameSite=Lax`, which Chromium drops in the tab's cross-site iframe).
- Plain `http://` on a non-loopback address is unsupported (presumed blocked as mixed content).
- Desktop VS Code only; browser-hosted VS Code (vscode.dev, code-server) is untested and not admitted.
- Chips reach only visible cc tabs. A tab shown later gets the chip it missed only if the editor that produced it is still visible and the tab didn't already get it. A cc tab in the same editor group as the file is therefore never caught up from it, and a chip cleared with × does not return on a switch.
- After a reload, a session whose background tab has not been shown yet opens a second tab when picked; the stale tab closes when shown.
- Only the primary selection of a multi-cursor selection is chipped; no path mapping for a remote cc.
- A never-prompted conductor whose cc tab is closed, or hidden behind another tab at window reload, is reaped by cc after 60 s.
- A file chip carries the path only; the conductor reads the saved file where cc runs.
- Embedded tabs take VS Code's theme by emulating `prefers-color-scheme` inside cc's page and hiding cc's stored choice from reads. This depends on cc's `web/src/app/theme.ts` following `prefers-color-scheme` live when no choice is stored, and on the storage key `code-conductor:theme` (`THEME_STORAGE_KEY` in `plugin/embedTheme.mjs`). If cc changes either, embedded tabs may stop following VS Code's theme; `tests/real-cc-theme.smoke.test.mjs` fails on it. cc's `web/index.html` pre-paint script is not covered: the shim paints first, so it only matters for the first frame if the shim were absent.
- A reload cc starts itself after a live theme switch can briefly show the theme the tab opened with.
- Any VS Code webview can frame the plugin's pages; cc's API is open to whatever reaches its port regardless.

## Development

Run from the repo root; needs `make`, node and npm.

| Target | Does |
|---|---|
| `make` | `test`, then `package` |
| `make test` | `npm test`: every suite (`node:test`, no dependencies) |
| `make package` | `npm ci` in `extension/` when its lockfile changed or deps are missing, then `npm run package` → `extension/code-vscode-<version>.vsix` |
| `make install` | `package`, then `code --install-extension` on that `.vsix`; fails with a message if `code` isn't on PATH |
| `make clean` | removes the built `extension/code-vscode-*.vsix` files |

- `RUN_REAL_CC=1 CC_URL=http://127.0.0.1:<port> CHROME_BIN=<chromium binary> npm test` — adds the smoke tests (`CHROME_BIN` is a Chromium or chromium-headless-shell binary). With `RUN_REAL_CC=1` a missing `CC_URL` (both smoke tests) or `CHROME_BIN` (the theme one) fails instead of skipping. Runs against a scratch cc (`npm run start:isolated` in a cc checkout) with the plugin enabled. Never point it at a cc you use.
- Internals: [docs/architecture.md](docs/architecture.md); contracts: [docs/protocol.md](docs/protocol.md).
