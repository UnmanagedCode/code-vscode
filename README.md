# code-vscode

A [cc](https://github.com/UnmanagedCode/code-conductor) plugin plus a VS Code extension. The extension shows cc conductor sessions in VS Code editor tabs, one tab per session tree; the live editor selection, or the active file when nothing is selected, becomes the context chip of the sessions in the visible tabs, so the next prompt carries what you were looking at.

## What you get

- A Code Conductor view in the activity bar: cc's side bar with the Conductors lens, live state, in VS Code's theme, plus the Projects lens of this window's System and folders when the window is mapped to a cc System (see "Map a window to a cc System"). One click on a session opens it in an editor tab.
- `cc` editor tabs, one per session tree (a conductor and the sessions it conducts); split or drag them like any editor. A tab follows navigation inside it, and opening any session of a tree reveals that tree's tab and shows the session there. **cc: Open** (also the editor-title button, shown on file and cc tabs, and the status bar) shows a picker of the live conductors plus "New conductor": a conductor whose tree has a tab reveals and navigates that tab, any other opens in a new tab in the group of the most recently active cc tab, or beside the active editor when there is none. A side-bar click places a new tab the same way. Each tab reconnects to the session it last showed on reload.
- Tabs follow VS Code's light/dark theme (high contrast included), live, with no reload; cc's own theme choice in a browser is not touched.
- Select text in any editor and the chip `file.ts:12-18 (7 lines)` appears in the composer, with the selected code as its data. With nothing selected the chip names the active file (path only).
- The chip goes to a tab only while it shows a top-level session; a tab showing a session a conductor conducts takes none, and catches up when it navigates back.
- A status bar item shows the last-active cc tab's state (`cc: <label>`, `no tab open`, `view-only (no chip)`, `session ended`, or an error code).

The extension runs a loopback reverse proxy to cc, and the tabs load cc through it, so plugin views (code-editor, code-terminal, …) open inside the tab. Details: [docs/features.md](docs/features.md).

## Quick start

1. **Plugin.** Put this repo in cc's projects root (`PROJECTS_ROOT`) as a project or clone. In cc: Settings → Plugins → Rescan → Enable `code-vscode`. Its backend starts lazily on the tab's first request.
2. **Extension.**
   - Build where node is (e.g. the dev container): `make package` → `extension/code-vscode-<version>.vsix`.
   - Install from a host terminal: `make install`. Without node/npm on PATH it installs that existing `.vsix` (the checkout is shared) and never builds; if the `.vsix` is missing it says to run `make package`. With node/npm it builds first.
   - Run `make install` in a terminal on the machine running VS Code desktop, not in a Remote window's integrated terminal (its `code` installs on the remote).
   - Without `code` on PATH, use Extensions → "Install from VSIX…" on the built `.vsix`.
3. **Upgrade both halves together.** The plugin half goes live when cc reloads the plugin (Rescan); the extension only after `make install` and a window reload. An old extension against the new plugin shows a blank tab, because the plugin no longer widens framing. Install the new extension and reload the window first (it works with the old plugin), then rescan the plugin in cc.
4. Set `codeConductor.serverUrl` (default `http://127.0.0.1:8787`, cc's standard local URL) to cc as seen from the machine the extension runs on: the local machine by default, also in Remote windows (see "Remote windows").
5. Run **cc: Open** (or click the editor-title button).

## Path mappings (cc in a container)

When cc runs in a container, its paths (`/workspaces/projects/…`) do not exist on the machine a local VS Code window reads. `codeConductor.pathMappings` maps them, so cc file links open in VS Code and chips carry paths the conductor can read:

```json
"codeConductor.pathMappings": [
  { "ccPath": "/workspaces/projects", "vscodePath": "~/Desktop/cc-projects" }
]
```

A Windows host uses a drive path: `"vscodePath": "C:\\Users\\me\\cc-projects"`.

- Also converts a local window's folders into the paths of the side bar's Projects-lens scope (see "Map a window to a cc System").
- Local windows only. A Remote window (Dev Container, SSH, WSL) ignores the setting: it is a user setting, so a Dev Container window on the same mount reads it too, and there cc's paths are already the window's.
- Longest prefix wins; whole path segments only; `~` and `${userHome}` expand in `vscodePath`; for drive paths `\` and `/` are alike and the drive letter's case is ignored.
- Applied on every link and chip, so a change needs no reload. Invalid entries are skipped with one warning.

Details: [docs/features.md](docs/features.md).

## Map a window to a cc System

`codeConductor.systems` says which cc System (cc's Settings → Systems) and target each VS Code window works on, one entry per window, keyed by the window's remote authority (`null` for local windows):

```json
"codeConductor.systems": [
  { "system": "local", "remoteId": null, "remoteAuthority": null },
  { "system": "docker", "remoteId": "cc-box", "remoteAuthority": "attached-container+…" }
]
```

- Don't type the entries. Run **cc: Map This Window to a cc System** (any window): it lists cc's Systems and their targets (this machine first), then writes this window's entry to user settings. In a Remote window attached to a System's target, clicking a cc file link into one of its projects also offers **Map this window to docker/cc-box**.
- One entry per window: mapping again replaces it, other entries stay, and all local windows share the one `null` entry. `remoteId` is `null` for a System's default target.
- Effects:
  - The side bar adds cc's **Projects** lens, listing only that System and target's projects inside the window's folders. Folder changes and setting changes apply live. A local window's folders are converted with `codeConductor.pathMappings`; a Remote window's are its remote paths; with no folder open the lens lists the whole System.
  - A cc file link into a remote-System project opens in a Remote window mapped to that System (needs a folder open and the extension on the local (UI) side).
- A window the extension cannot identify (the extension on the workspace side by `remote.extensionKind` opt-out, or a Remote window with no remote folder) is never mapped: its side bar shows only the Conductors lens, and remote-System links go to cc.
- A mapping goes stale when a Remote window's authority changes (e.g. attached from another folder); remove it in settings.json.

Details: [docs/features.md](docs/features.md).

## Supported setups

- A local cc.
- A cc forwarded to loopback: `ssh -L 8787:127.0.0.1:8787 <host>` with the default URL, also from a Remote window (see "Remote windows").
- Any HTTPS cc URL that needs no login.

## Remote windows

The manifest declares `"extensionKind": ["ui", "workspace"]`. In a Remote window (Dev Container, Remote-SSH, WSL, Codespaces) the extension runs on the local VS Code side when it is installed locally. `codeConductor.serverUrl` is then resolved on the local machine by the extension's proxy and never forwarded.

Not exercised in a real Remote window.

- **Dev Container, cc on the Docker host** (VS Code desktop on that machine): the default URL reaches cc. Nothing is needed in `devcontainer.json`.
- **Install it locally:** `make install` from a host terminal, as in Quick start. If it is installed only on the remote (`customizations.vscode.extensions` in `devcontainer.json`, or `make install` inside the container), VS Code runs it there; the proxy then runs on the remote, resolves `serverUrl` there, and the tab reaches the proxy through `asExternalUri`.
- **Chips:** a remote document's `path:` is its path on the remote (from the `vscode-remote` URI), and empty-selection file chips work. `codeConductor.pathMappings` is ignored in Remote windows, so the path is used as is: the conductor reads it where cc runs.
- **File links:** a cc file link opens the path cc reports, read through the window's remote folder (UI side) or on the side the extension runs (workspace side); `codeConductor.pathMappings` is ignored in Remote windows. A path that is missing there goes to cc's own handling; a link into a project on a remote cc System opens only in a window mapped to that System (see "Map a window to a cc System"). On the UI side of a Remote window with no remote folder open (no folder, or only local ones), every file link goes to cc's own handling: the local disk is never checked for a remote's path. UNC paths (`\\host\share`, `//host/share`) and anything other than a regular file (a directory, a device, a FIFO, a socket) always go to cc's own handling.

**cc on the remote** (Remote-SSH, Codespaces, a cc inside the container). Pick one:

- **Opt out of the local side.** In user settings:

  ```json
  "remote.extensionKind": { "code-conductor.code-vscode": ["workspace"] }
  ```

  The id is `publisher.name` from `extension/package.json`. Install the extension on the remote too (Extensions view → "Install in <remote>"); with `workspace` only, a local-only install does not run. Reload. The proxy then runs on the remote, `serverUrl` is resolved on the remote (any URL works, not only loopback), and the tab reaches the proxy through `asExternalUri`; Codespaces' forwarding is untested.
- **Keep it local and forward the port:** Ports view → Forward a Port → 8787, or `ssh -L 8787:127.0.0.1:8787 <host>`, with the default URL. If local 8787 is taken (a local cc), forward to another local port and set `serverUrl` to it.

## Known limitations

- code-hub shares behind its login are unsupported (its `hub_auth` cookie is `SameSite=Lax`, which Chromium drops in the tab's cross-site iframe).
- The tab's cc runs at the proxy's `http://127.0.0.1:<port>`, not at `serverUrl`'s origin, so its browser storage (composer drafts, cc UI preferences, session stash, service worker, plugins' own storage) is separate from a browser cc at `serverUrl`, from other workspaces' tabs and from empty windows. The port is stable per workspace while it is free, so drafts survive a window reload there; in an empty window, or after the port fell back to a free one (the same workspace open in two windows), they do not. Tab state saved under the old `serverUrl` origin is lost once on upgrade.
- Desktop VS Code only; browser-hosted VS Code (vscode.dev, code-server) is untested and not admitted.
- Chips reach only visible cc tabs. A tab shown later gets the chip it missed only if the editor that produced it is still visible and the tab didn't already get it. A cc tab in the same editor group as the file is therefore never caught up from it, and a chip cleared with × does not return on a switch.
- After a reload, a session tree whose background tab has not been shown yet opens a second tab when picked; the stale tab closes when shown.
- With cc tabs visible in several groups, the button on a cc tab opens the new tab in the group of the most recently active visible cc tab, because VS Code does not expose which group's button was clicked.
- Only the primary selection of a multi-cursor selection is chipped; `codeConductor.pathMappings` applies in local windows only, so a remote cc's paths are never mapped.
- The Projects lens scope's paths are matched by cc exactly and case-sensitively on whole path segments; only a drive letter's case is normalised. A folder that differs from cc's path otherwise (a symlink, another case, a missing `codeConductor.pathMappings` entry) lists nothing.
- The map command's picker needs the plugin half of this version (`listSystems`, `listRemotes` relay ops): against an old plugin it waits 12 s, then offers this machine and the Systems seen in links.
- A never-prompted conductor whose cc tab is closed, or hidden behind another tab at window reload, is reaped by cc after 60 s.
- A file chip carries the path only; the conductor reads the saved file where cc runs (mapped with `codeConductor.pathMappings` in a local window).
- cc running natively on Windows (a non-POSIX `ccPath`) is unsupported.
- File links open in VS Code only for paths that exist on the window's side after path mapping, decided within cc's link deadline; anything else (a remote cc System's link in a window not mapped to it with `codeConductor.systems`, UNC paths, missing paths or ones that are not a regular file, a UI-side Remote window with no remote folder, a slow file system) goes to cc's own handling.
- Embedded tabs take VS Code's theme by emulating `prefers-color-scheme` inside cc's page and hiding cc's stored choice from reads. This depends on cc's `web/src/app/theme.ts` following `prefers-color-scheme` live when no choice is stored, and on the storage key `code-conductor:theme` (`THEME_STORAGE_KEY` in `plugin/embedTheme.mjs`). If cc changes either, embedded tabs may stop following VS Code's theme; `tests/real-cc-theme.smoke.test.mjs` fails on it. cc's `web/index.html` pre-paint script is not covered: the shim paints first, so it only matters for the first frame if the shim were absent.
- A reload cc starts itself after a live theme switch can briefly show the theme the tab opened with.
- Any `vscode-webview:` / `vscode-file:` context that knows the proxy's port can frame everything served through it: cc's whole UI and every plugin. Ordinary web pages cannot, and requests reach cc with their own Origin as they would directly; cc's API is open to whatever reaches its port regardless.
- With a non-loopback `serverUrl` the loopback proxy exposes that cc to local processes, which could reach it directly anyway.

## Development

Run from the repo root; needs `make`, node and npm, except `make install` with a built `.vsix`, which needs only `make`, `sed` and `code`.

| Target | Does |
|---|---|
| `make` | `test`, then `package` |
| `make test` | `npm test`: every suite (`node:test`, no dependencies) |
| `make package` | `npm ci` in `extension/` when its lockfile changed or deps are missing, then `npm run package` → `extension/code-vscode-<version>.vsix` |
| `make install` | with node/npm: `package`, then `code --install-extension` on that `.vsix`; without: installs the existing `.vsix`, failing with a message if it's missing. Fails with a message if `code` isn't on PATH |
| `make clean` | removes the built `extension/code-vscode-*.vsix` files |

- `RUN_REAL_CC=1 CC_URL=http://127.0.0.1:<port> CHROME_BIN=<chromium binary> CC_CHECKOUT=<cc checkout> npm test` — adds the smoke tests (`CHROME_BIN` is a Chromium or chromium-headless-shell binary; `CC_CHECKOUT` is the scratch cc's source checkout, whose `src/systems/referenceProvider.ts` serves a temporary remote System). With `RUN_REAL_CC=1` a missing `CC_URL` (all smoke tests), `CHROME_BIN` (the theme and embedding tests and the webview layout test) or `CC_CHECKOUT` (the embedding tests) fails instead of skipping. Runs against a scratch cc (`npm run start:isolated` in a cc checkout) with the plugin and one other backend plugin enabled, whose conductors stay alive (with cc's `tests/fake-claude.mjs`, set `FAKE_CLAUDE_SCENARIO`). It must report `0 skipped`. Never point it at a cc you use.
- `CHROME_BIN=<chromium binary> npm test` alone also runs the webview layout test (it needs no cc); it skips when `CHROME_BIN` is unset, unless `RUN_REAL_CC=1` is set, which makes it fail.
- Internals: [docs/architecture.md](docs/architecture.md); contracts: [docs/protocol.md](docs/protocol.md).
