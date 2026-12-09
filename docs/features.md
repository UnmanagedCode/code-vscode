# Features

## Side bar

- A **Code Conductor** icon in the activity bar opens a view (`codeConductor.sidebar`, a `WebviewView`) with cc's side bar page: the Conductors lens only, with live state. No theme toggle: the view takes VS Code's theme and follows it live.
- Clicking a session in it opens it in a tab (see below); Conduct in it starts a conductor and opens its tab, which keeps the pristine conductor alive.
- The session the last-active tab shows is highlighted in the view, and nothing is highlighted once no cc tab is open. It follows activation, switching tabs and in-tab navigation.
- The view keeps its state while hidden (`retainContextWhenHidden`).
- cc unreachable (relay not ready within `RELAY_READY_TIMEOUT_MS`, or a bad `serverUrl`): the view shows text with a **Connect** button, no notification. Connect retries and recovers without a window reload.
- The page's contract messages: [docs/protocol.md](docs/protocol.md) "cc embedding contract".

## The tab

- Each cc tab is an editor tab (`WebviewPanel`, view type `codeConductor.session`) showing one **session tree** (a conductor and the sessions it conducts, keyed by its root session), so it can be split or dragged like any editor. A window can have several; a tree has at most one.
- A tab follows navigation inside it (e.g. the Workers panel): the session it shows is the one cc reports. Opening any session of a tree (side bar, picker) reveals that tree's tab and navigates it to that session; a session of a tree with no tab opens a new tab on it. A tab labelled `cc: <label>` carries its root's name whichever session it shows.
- Navigating to a new top-level session inside a tab moves the tab to that tree; if the tree already has a tab, that tab is revealed and navigated and the navigating tab closes.
- Open the picker with the editor-title button (shown on file and untitled text editors, `activeEditor` is `workbench.editors.files.textFileEditor` or `workbench.editors.textResourceEditor`, and on cc tabs, `activeWebviewPanelId == 'codeConductor.session'`; hidden on diffs, notebooks, image previews and settings), **cc: Open**, or a click on the status bar item.
- The picker lists the live top-level conductors in cc's order (status as description), then open tabs whose session is not listed (a new conductor is unlisted until its first prompt), then "New conductor". Trees that have a tab are marked `· open`. Archived conductors are not listed.
  - A conductor whose tree has a tab: that tab is revealed and navigated to the conductor.
  - Any other conductor: it opens in a new tab placed by the rule below, or in the unbound tab the picker ran from.
  - Placement of every new tab (button, palette, keybinding, status bar, side-bar click): the editor group of the most recently active cc tab, read when the tab opens so a dragged tab is followed; beside the active editor when no cc tab exists. From a cc tab's own button only visible cc tabs count (VS Code does not say which group's button was clicked), and a visible unbound cc tab is rebound in place, as by its Connect button. A tree that already has a tab is revealed where it is, never moved.
  - New conductor: starts one with cc's own New conductor request and shows it in a tab. It stays unlisted until its first prompt and is removed by cc if nothing views it; the tab views it immediately.
- With no cc tab open the picker runs on a new tab; cancelling or a failed list/start closes it again.
- A tab's title is `cc: <label>`.
- Plugin links inside the embedded cc (`#plugin/<id>/…`, e.g. a code-editor file link) open the plugin view inside the tab: the tab loads cc through the extension's loopback proxy, which lets cc's own plugin frames render. cc's browser storage in a tab belongs to the proxy origin (see README known limitations).
- File links inside the embedded cc (`#open/file/`: transcript links, plugin panes, the dock) open in a VS Code text editor (in a local window `absPath` is first mapped by `codeConductor.pathMappings`): in another visible text group, else beside the cc tab, with the link's line range selected and centred; cc stays where it is and shows no picker, even with an editor plugin installed. A link into a project on a remote cc System (a System other than cc's own machine) opens only in a Remote window mapped to that System (`codeConductor.remoteSystems`), through the window's remote folder, at the path cc reports on that System; an unmapped Remote window with a remote folder hands it to cc and offers once per System to map itself ("Map this window to `<system>/<remoteId>`"). A path the window cannot open (a missing path or one that is not a regular file, a UNC path, a remote-System link in a window not mapped to that System, a path the remote side lacks, any path on the UI side of a Remote window with no remote folder) goes to cc's own handling (its plugins, or a toast). Rules: [docs/protocol.md](protocol.md) "Link opening".
- The tab, the editor-title button and the Extensions list show cc's icon, in its light- or dark-theme variant.
- A tab shows VS Code's color theme and follows it live, in every open cc tab (hidden ones too), without a reload. Dark and high contrast dark show dark; light and high contrast light show light. VS Code's theme is the only theme input there: cc's stored choice and the OS preference are ignored in the tab, and nothing is written to cc's storage, so a regular browser's cc choice is untouched. The plugin URL opened without `?theme` behaves like plain cc.
- A tab keeps its state while hidden behind another tab of its group (`retainContextWhenHidden`).
- A window reload restores every tab (serializer) and each reopens on the session it last showed, in its tree. Session and tree are kept in the panel's webview state, not in `workspaceState`. A restored tab whose tree already has a tab is closed.
- Closing a tab ends its binding. A conductor that was never prompted is reaped by cc once nothing views it for longer than `PRISTINE_REAP_GRACE_MS` (60 s).
- A tab with no session (restored without state) or whose session ended shows text plus a **Connect** button; the button runs the picker for that tab and a pick rebinds it in place. Cancelling leaves it as it was.

## Commands and setting

| Item | Behavior |
|---|---|
| `codeConductor.open` (cc: Open) | The picker above. Also the editor-title button (file and cc tabs) and the status bar click. One picker at a time. |
| `codeConductor.mapWindowToSystem` (cc: Map This Window to a cc System) | Records this window's remote authority (its first `vscode-remote` folder's) for a cc System in `codeConductor.remoteSystems`, so that System's file links open here. Run from the offer's action (for that System) or the palette (Remote windows only), which picks from the Systems of the remote links seen in this window. No remote authority (a local window, no remote folder, the workspace side): an error saying so, nothing written. No System seen yet: a message to click a cc file link on that System first. |
| `codeConductor.remoteSystems` | A list of `{system, remoteId, remoteAuthority}`: a cc System's id, its target (`null` for the provider's default) and the VS Code remote authority of a window attached to it (e.g. `attached-container+…`). A remote-System link opens only in a window whose authority an entry maps to the link's `system` and `remoteId`; exact match on all three. Written by **cc: Map This Window to a cc System**, which appends an entry and never removes one (one System may map to several windows); remove stale entries in settings.json. Invalid entries are skipped with one warning naming them. Application scope (user settings only). Read on every link, so a change applies without a reload. Default `[]`. |
| `codeConductor.pathMappings` | A list of `{ccPath, vscodePath}`: cc-side path prefixes and the same folders as this window reads them. Incoming file links map `absPath` to the window's path; chips carry the cc-side path. Longest prefix wins; whole path segments only; trailing separators ignored; a leading `~` or `${userHome}` in `vscodePath` expands to the home directory; a drive-path `vscodePath` (`C:\Users\me\cc-projects`) matches with `\` or `/` and any drive-letter case. Local windows only (see Where the extension runs). Read on every link and chip, so a change applies without a reload. Invalid entries are skipped with one warning naming them. Machine-overridable scope, so Settings Sync leaves it out by default. Default `[]`. |
| `codeConductor.serverUrl` | cc as seen from the side the extension runs on, resolved by the extension's proxy: the local machine by default, the remote with the `remote.extensionKind` opt-out (see Where the extension runs). The tab itself loads the proxy (`http://127.0.0.1:<port>`) and, on the workspace side, reaches it via `asExternalUri`. Default `http://127.0.0.1:8787`. |

- If the relay does not report ready within `RELAY_READY_TIMEOUT_MS` an error names the URL and the likely causes (cc unreachable from the proxy, plugin not enabled → 404, login gate); the tab shows a Connect page and keeps its session in its state for a reload.

## Where the extension runs

- The manifest's `extensionKind` is `["ui", "workspace"]`: installed locally, it runs on the local side, also in a Remote window; installed only on the remote, it runs there.
- The proxy runs where the extension runs and resolves `serverUrl` there. On the workspace side the webview reaches the proxy with `asExternalUri`.
- Opt-out to the workspace side: user setting `remote.extensionKind` → `{"code-conductor.code-vscode": ["workspace"]}`, with the extension also installed on the remote.
- `codeConductor.pathMappings` is ignored in every Remote window (`env.remoteName` set): a user setting is read by a Dev Container window on the same mount too, where cc's paths are already the window's and a host path would not exist.
- Remote-System links open only on the UI side, through a `vscode-remote` folder: the workspace side never opens them, because the stable VS Code API gives it no window authority to match `codeConductor.remoteSystems` against.
- Remote-SSH or Codespaces with cc on the remote: opt out, or forward port 8787 (Ports view or `ssh -L`). Steps: README "Remote windows".

## Status bar

One item, showing the last-active cc tab (the last one focused; the most recently focused remaining one when it closes; a revived tab never focused counts). Click opens the picker.

| State | Text |
|---|---|
| no cc tab | `cc: no tab open` |
| connected | `cc: <label>` |
| connecting | `cc: connecting` |
| no session in the tab | `cc: no conductor` |
| view-only | `cc: view-only (no chip)` — cc runs `--ui view`, or `--ui interact` for another session |
| session ended | `cc: session ended` — a chip write got `SESSION_NOT_LIVE`; the tab's syncing stops until it is rebound |
| error | `cc: <code>` — e.g. `REQUEST_FAILED`, `RELAY_TIMEOUT` |

A notification (prefixed with the tab's label) appears once per state change, never once per write.

## Chip

One chip per session, always replaced. The tracked editor is the last text editor whose state shapes to a chip. A state that shapes to nothing changes nothing.

| Editor state | Chip |
|---|---|
| Non-empty selection, any document scheme | Selection chip. Title `<basename>:<line>` for one line, `<basename>:<start>-<end> (<n> lines)` otherwise; lines are 1-based; a selection ending at column 0 of a later line excludes that line; a long name is truncated with `…`. Data: `path:` (the file path for `file` documents, mapped to the cc-side path by `codeConductor.pathMappings` in a local window; the URI's path for `vscode-remote` documents, the URI otherwise), `lines:`, `language:`, a blank line, then the selected text. Text past the chip data limit is cut with `… (truncated, <n> chars omitted)`; `path` (over 4096 characters) and `language` (over 256) are shortened with `…`, so the data never exceeds the limit. |
| Empty selection, `file` or `vscode-remote` scheme, open document | File chip. Title `<basename>`. Data: `path:` (mapped by `codeConductor.pathMappings` in a local window, as for a selection chip; the per-tab dedupe key is that path), `language:`, a blank line and one line saying the file is open and its contents are not included. The path only: the conductor reads the saved file itself. |
| Empty selection, any other scheme (untitled, output, notebook cells, the original side of a diff) or a closed document | Nothing written; the chip stays. |
| No active text editor (the cc tab, a terminal, another webview) | Nothing written; the chip stays. |

- Debounce: 250 ms trailing (`SELECTION_DEBOUNCE_MS`). The flush shapes the editor that raised the event, so a selection made just before clicking into the cc tab is still written.
- Fan-out: a produced chip is written to every cc tab that is **visible at that moment** (`WebviewPanel.visible`: shown in its group, group visible) **and shows a top-level session**; it goes to the tree's root, the top-level session itself. A hidden tab, or one showing a session a conductor conducts, gets nothing then. Navigating back to the top-level session is a catch-up (below, not forced), so a × is not undone. **Catch-up:** when a tab goes hidden → visible it gets the last produced chip only if the editor that produced it (that editor, not another editor on the same document) is still in `visibleTextEditors`, is not in the tab's own editor group, and the tab has not already received that chip. Consequence: a cc tab in the same editor group as the file being edited is never caught up from it; put it in another group.
- ×: per tab. A file chip is skipped for a tab when the last queued write to it was a file chip for the same path, so clearing it in that tab's composer sticks through cursor moves and typing in that file; other tabs are unaffected. A selection chip, a collapse back to the file chip, or switching to another file writes again. Selection chips are never deduped: re-selecting the same text sets it again. A switch never brings back a chip the tab already received, including one cleared with ×; a catch-up file chip still obeys the per-tab file dedupe. A failed write does not count as written or received, so the next switch retries it.
- Connecting a tab (picker bind, restore) and its relay becoming ready write the current state unconditionally, but only when the tab is visible then and shows a top-level session.
- **Known limitation:** a conducted session whose lineage cc can no longer resolve reports itself as its own root, so it counts as top-level and gets chips.
- Notebooks give selection chips only (the cell's URI as `path:`).
- At most one write is in flight; newer states replace the pending one.
