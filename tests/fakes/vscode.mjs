// A fresh fake `vscode` per call: panels, webview views, commands, quick picks, status bar, editor events, config, a scripted file
// system and text documents. Panels answer the webview protocol like webview.js does: html with a relay frame reports relayReady;
// relayRequest posts get relayResult.

function emitter() {
  const listeners = new Set();
  return { on: (fn) => { listeners.add(fn); return { dispose: () => listeners.delete(fn) }; }, fire: (...a) => [...listeners].forEach((fn) => fn(...a)), size: () => listeners.size };
}

const defaultConductors = [];

/** A URI like vscode.Uri: scheme, authority, path; `with` replaces parts; toString is the identity the fake file system keys on. */
export function fakeUri({ scheme = 'file', authority = '', path = '/' } = {}) {
  return { scheme, authority, path, fsPath: path, with: (parts) => fakeUri({ scheme, authority, path, ...parts }), toString: () => `${scheme}://${authority}${path}` };
}

class Position { constructor(line, character) { this.line = line; this.character = character; } }
class Range {
  constructor(startLine, startCharacter, endLine, endCharacter) { this.start = new Position(startLine, startCharacter); this.end = new Position(endLine, endCharacter); }
}

export function createFakeVscode({ serverUrl = 'http://127.0.0.1:8787', conductors = defaultConductors, relay = null } = {}) {
  const panels = [];
  const commands = new Map();
  const serializers = new Map();
  const viewProviders = new Map();
  const messages = [];
  const quickPicks = [];
  const pickScript = [];
  // Information messages with action items: {message, items}; `infoScript` entries (a value, or a function of the items) are
  // what each such message resolves to, in order (undefined: dismissed).
  const notifications = [];
  const infoScript = [];
  // Every getConfiguration().update: [key, value, target].
  const configUpdates = [];
  const statusBars = [];
  const relayLog = [];
  const externalCalls = [];
  const selection = emitter();
  const activeEditor = emitter();
  const colorTheme = emitter();
  const configChange = emitter();
  const foldersChange = emitter();
  // Every commands.executeCommand: [id, ...args].
  const executed = [];
  const config = { serverUrl };
  const state = { conductors, relay };
  // The file system: uri.toString() → {type, text}; `stat(uri)` (when set) replaces the lookup, e.g. to answer late or fail.
  // openTextDocument rejects a text with a NUL in its first 512 characters, as VS Code rejects a binary file.
  const files = new Map();
  const fsScript = { stat: null, openFails: null };
  const shown = [];
  const FileType = { File: 1, Directory: 2, SymbolicLink: 64 };

  function textDocument(uri, text) {
    const lines = text.split('\n');
    return { uri, lineCount: lines.length, lineAt: (n) => ({ range: new Range(n, 0, n, lines[n].length) }), getText: () => text };
  }

  function answer(msg) {
    if (state.relay) { const r = state.relay(msg); if (r) return r; }
    if (msg.op === 'listConductors') return { ok: true, value: state.conductors };
    if (msg.op === 'newConductor') return { ok: true, value: { sessionId: 'new-sid' } };
    return { ok: true };
  }

  // A webview like VS Code's: html with a relay frame reports relayReady (when `auto`), relayRequest posts get relayResult.
  function makeWebview(auto) {
    const posted = [];
    let html = '';
    const webview = {
      options: null, cspSource: 'csp:', posted, handler: null,
      get html() { return html; },
      set html(v) {
        html = v;
        if (auto && v.includes('id="relay"')) queueMicrotask(() => webview.handler?.({ type: 'relayReady' }));
      },
      asWebviewUri: (u) => u,
      postMessage(m) {
        posted.push(m);
        if (m.type === 'relayRequest') relayLog.push(m.msg);
        if (auto && m.type === 'relayRequest') {
          const result = answer(m.msg);
          queueMicrotask(() => webview.handler?.({ type: 'relayResult', msg: { type: 'result', reqId: m.msg.reqId, ...result } }));
        }
        return Promise.resolve(true);
      },
      onDidReceiveMessage: (fn) => { webview.handler = fn; },
      /** what the page's cc frame (through webview.js) would post: a contract message, or its load event */
      ccMessage: (data) => webview.handler?.({ type: 'ccMessage', data }),
      ccLoad: () => webview.handler?.({ type: 'ccLoad' }),
      /** the contract messages the extension sent to the cc frame */
      toCc: () => posted.filter((m) => m.type === 'toCc').map((m) => m.data),
    };
    return webview;
  }

  function makePanel({ visible = true, active = true, auto = true, viewColumn = 2 } = {}) {
    const disposers = [];
    const stateListeners = [];
    const p = {
      title: '', iconPath: null, visible, active, viewColumn, disposed: false, revealed: 0, revealArgs: [],
      webview: makeWebview(auto),
      onDidDispose: (fn) => { disposers.push(fn); },
      onDidChangeViewState: (fn) => { stateListeners.push(fn); },
      reveal(...args) { p.revealed += 1; p.revealArgs = args; },
      dispose() { if (p.disposed) return; p.disposed = true; disposers.forEach((fn) => fn()); },
      setVisible(v) { p.visible = v; stateListeners.forEach((fn) => fn({ webviewPanel: p })); },
      setActive(v) { p.active = v; stateListeners.forEach((fn) => fn({ webviewPanel: p })); },
    };
    return p;
  }

  /** A WebviewView (the side bar's), as VS Code hands it to a provider's resolveWebviewView. */
  function makeWebviewView({ auto = true } = {}) {
    const disposers = [];
    const v = {
      webview: makeWebview(auto), visible: true, disposed: false,
      onDidDispose: (fn) => { disposers.push(fn); },
      onDidChangeVisibility: () => ({ dispose() {} }),
      dispose() { if (v.disposed) return; v.disposed = true; disposers.forEach((fn) => fn()); },
    };
    return v;
  }

  const vscode = {
    ViewColumn: { Beside: -2 },
    ExtensionKind: { UI: 1, Workspace: 2 },
    ColorThemeKind: { Light: 1, Dark: 2, HighContrast: 3, HighContrastLight: 4 },
    FileType,
    TextEditorRevealType: { Default: 0, InCenter: 1, InCenterIfOutsideViewport: 2, AtTop: 3 },
    Position,
    Range,
    Uri: { parse: (s) => s, joinPath: (...a) => a.join('/'), file: (path) => fakeUri({ path }) },
    window: {
      createWebviewPanel: (type, title, show, options) => { const p = makePanel(typeof show.viewColumn === 'number' && show.viewColumn > 0 ? { viewColumn: show.viewColumn } : {}); p.created = { type, title, show, options }; panels.push(p); return p; },
      registerWebviewViewProvider: (id, provider, options) => { viewProviders.set(id, { provider, options }); return { dispose() {} }; },
      registerWebviewPanelSerializer: (type, s) => { serializers.set(type, s); return { dispose() {} }; },
      createStatusBarItem: () => { const b = { text: '', command: null, shown: false, show() { b.shown = true; }, dispose() {} }; statusBars.push(b); return b; },
      showQuickPick: async (items, options) => {
        quickPicks.push({ items, options });
        const s = pickScript.shift();
        return typeof s === 'function' ? s(items) : s;
      },
      /** Recorded in `shown`; resolves to an editor whose revealRange calls are recorded on the same entry. */
      showTextDocument: async (document, options) => {
        const entry = { uri: document.uri.toString(), options, revealed: [] };
        shown.push(entry);
        return { document, revealRange: (range, type) => entry.revealed.push({ range, type }) };
      },
      showErrorMessage: (m) => messages.push(['error', m]),
      showWarningMessage: (m) => messages.push(['warning', m]),
      showInformationMessage: async (m, ...items) => {
        messages.push(['info', m]);
        if (!items.length) return undefined;
        notifications.push({ message: m, items });
        const s = infoScript.shift();
        return typeof s === 'function' ? s(items) : s;
      },
      onDidChangeTextEditorSelection: selection.on,
      onDidChangeActiveTextEditor: activeEditor.on,
      activeColorTheme: { kind: 2 },
      onDidChangeActiveColorTheme: colorTheme.on,
      activeTextEditor: undefined,
      visibleTextEditors: [],
    },
    commands: {
      registerCommand: (id, fn) => { commands.set(id, fn); return { dispose() {} }; },
      // Records the call and runs a registered command. `<viewId>.focus` of a registered view provider resolves the view, as VS Code does.
      executeCommand: async (id, ...args) => {
        executed.push([id, ...args]);
        if (commands.has(id)) return commands.get(id)(...args);
        const m = /^(.*)\.focus$/.exec(id);
        const entry = m && viewProviders.get(m[1]);
        if (entry && !entry.view) { entry.view = makeWebviewView(); entry.provider.resolveWebviewView(entry.view); }
        return undefined;
      },
    },
    ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
    workspace: {
      getConfiguration: () => ({
        get: (k) => config[k],
        update: async (k, v, target) => {
          configUpdates.push([k, v, target]);
          config[k] = v;
          configChange.fire({ affectsConfiguration: (s) => s === 'codeConductor' || s === `codeConductor.${k}` });
        },
      }),
      onDidChangeConfiguration: configChange.on,
      onDidChangeWorkspaceFolders: foldersChange.on,
      workspaceFolders: undefined,
      fs: {
        stat: async (uri) => {
          if (fsScript.stat) return fsScript.stat(uri);
          const f = files.get(uri.toString());
          if (!f) throw new Error(`FileNotFound: ${uri}`);
          return { type: f.type };
        },
      },
      openTextDocument: async (uri) => {
        if (fsScript.openFails) throw new Error(fsScript.openFails);
        const f = files.get(uri.toString());
        if (!f || f.type !== FileType.File) throw new Error(`cannot open ${uri}`);
        if (f.text.slice(0, 512).includes('\0')) throw new Error(`cannot open ${uri}. Detail: File seems to be binary and cannot be opened as text`);
        return textDocument(uri, f.text);
      },
    },
    // remoteName: undefined in a local window; set it to the remote's kind (e.g. 'ssh-remote') for a Remote window.
    env: { remoteName: undefined, asExternalUri: async (u) => { externalCalls.push(u); return { toString: () => u }; } },
  };

  return {
    vscode, panels, commands, serializers, viewProviders, makeWebviewView, messages, quickPicks, pickScript, statusBars, relayLog, externalCalls, config, state, makePanel,
    notifications, infoScript, configUpdates, executed,
    /** how many onDidChangeConfiguration / onDidChangeWorkspaceFolders subscriptions are live */
    configListeners: () => configChange.size(),
    folderListeners: () => foldersChange.size(),
    /** Fires a configuration change affecting `codeConductor.<key>` (and `codeConductor`) only. */
    fireConfig: (key) => configChange.fire({ affectsConfiguration: (s) => s === 'codeConductor' || s === `codeConductor.${key}` }),
    /** Replaces the workspace folders and fires onDidChangeWorkspaceFolders. */
    setFolders: (folders) => { vscode.workspace.workspaceFolders = folders; foldersChange.fire({ added: [], removed: [] }); },
    files, fsScript, shown,
    /** Adds a text file (or, with `type`, another entry) at `uri` (a fakeUri or a local path). */
    addFile: (uri, text = '', type = FileType.File) => files.set((typeof uri === 'string' ? fakeUri({ path: uri }) : uri).toString(), { type, text }),
    /** how many onDidChangeActiveColorTheme subscriptions are live */
    colorThemeListeners: () => colorTheme.size(),
    fireSelection: (editor) => selection.fire({ textEditor: editor }),
    /** Sets the active color theme kind and fires onDidChangeActiveColorTheme. */
    fireColorTheme: (kind) => { vscode.window.activeColorTheme = { kind }; colorTheme.fire({ kind }); },
    fireActiveEditor: (editor) => activeEditor.fire(editor),
    /** relay requests of one op, in order */
    requests: (op) => relayLog.filter((m) => m.op === op),
  };
}

export const settle = async () => { for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r)); };
