// The embedding contract against a scratch cc, through the real webview pipe (extension/media/webview.js), the real renderHtml
// document, the extension's real proxy and its real ccContract:
//   RUN_REAL_CC=1 CC_URL=http://127.0.0.1:<port> CHROME_BIN=<chromium binary> CC_CHECKOUT=<that cc's checkout> npm test
// With RUN_REAL_CC=1 a missing CC_URL, CHROME_BIN or CC_CHECKOUT fails instead of skipping. Run it against a scratch cc, never one
// you use. CC_CHECKOUT is the scratch cc's source checkout: its reference System provider (src/systems/referenceProvider.ts)
// serves the remote-System project the link test opens.
//
// The host page stands in for a `vscode-webview://` parent: a cross-origin, non-opaque page on its own loopback port. Its origin
// is not in the proxy's frame-ancestors, so the test browser (only) adds it to the proxy's responses through CDP Fetch; the
// proxy's own rules are untouched. Headless Chromium cannot be a real `vscode-webview:` parent: whether cc accepts VS Code's own
// origin is checked by hand (docs/architecture.md, "Tests").
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { createRequire } from 'node:module';
import { createRelay } from '../plugin/relayCore.mjs';
import { launchChrome } from './support/cdp.mjs';
import { THEME_MESSAGE_TYPE } from '../plugin/embedTheme.mjs';

const require = createRequire(import.meta.url);
const { createProxy } = require('../extension/src/proxy.js');
const { renderHtml } = require('../extension/src/webviewChannel.js');
const { endpoints } = require('../extension/src/endpoints.js');
const { loadSystemChoices } = require('../extension/src/systemPicker.js');
const { encode, decode, decodeLinkOpen, encodeLinkOpenResult, encodeProjectsScope, makeProjectsScope, LOCAL_SYSTEM } = require('../extension/src/ccContract.js');

const skip = process.env.RUN_REAL_CC === '1' ? false : 'set RUN_REAL_CC=1, CC_URL and CHROME_BIN to run against a scratch cc';
const cc = (process.env.CC_URL ?? '').replace(/\/+$/, '');
// How long a message cc must not answer is waited for; positive answers are waited for up to ANSWER_MS.
const ANSWER_MS = 8000;
const SILENCE_MS = 600;
// cc's LINK_HOST_TIMEOUT_MS (web/src/features/links/hostSlot.ts): how long cc waits for linkOpenResult before running its plugins.
// The no-answer case assumes it: it fails if cc's value drops below half of this or exceeds ANSWER_MS; update it from cc then.
const LINK_HOST_TIMEOUT_MS = 2000;

// Selectors this test depends on in cc's side bar page (everything else is the contract's own behaviour):
//   - the theme toggle is the one probed by real-cc-theme.smoke.test.mjs: button[aria-label="Dark theme" | "Light theme"];
//   - the Conduct action is a <button> whose text is "Conduct" followed by its caption "new conductor" (no aria-label);
//   - the lens tabs: the side bar page has no element with role="tablist" (the contract: one lens means no lens tabs).
const THEME_TOGGLE = 'button[aria-label="Dark theme"], button[aria-label="Light theme"]';
const LENS_TABS = '[role="tablist"]';
const CLICK_CONDUCT = `(() => {
  const b = [...document.querySelectorAll('button')].find((x) => /^conduct\\s*(new conductor)?$/i.test((x.textContent ?? '').trim()));
  if (!b) return false;
  b.click();
  return true;
})()`;

let proxy;
let hostServer;
let hostOrigin;
let browser;
let relayCall;
let urls;
let webviewScript;
let linkDir;
let linkFile;
// A project on a remote System of the scratch cc (the reference provider with one target), and its file's in-remote path.
let remoteSys;
// A local project of the scratch cc and its path on cc's machine.
let localProject;
// The paths of every request through the proxy, in order (the CDP Fetch log).
const fetched = [];
// The per-render secret the extension would put in the page; the test posts commands to webview.js with it.
const TOKEN = 'smoke-token';

/** The extension's own endpoints(), pointed at the proxy in front of the scratch cc. */
async function realEndpoints() {
  const vscode = { ExtensionKind: { UI: 1, Workspace: 2 } };
  return endpoints({ vscode, getServerUrl: () => cc, getTheme: () => 'dark', extensionKind: vscode.ExtensionKind.UI, proxies: { for: async () => ({ url: proxy.url, admit() {} }) } });
}

function realRelay() {
  const parent = {};
  const replies = [];
  parent.postMessage = (msg) => replies.push(msg);
  const relay = createRelay({ fetch: (path, init) => fetch(proxy.url + path, init), root: '', parent });
  let n = 0;
  return async (op, args = {}) => {
    const reqId = String(++n);
    await relay.onMessage({ source: parent, origin: 'vscode-webview://smoke', data: { reqId, op, ...args } });
    return replies.find((r) => r.reqId === reqId);
  };
}

// A stub for acquireVsCodeApi: records what webview.js posts to the extension, and keeps the state it sets.
const STUB = `window.__posted = []; window.__state = null;
window.acquireVsCodeApi = () => ({ postMessage: (m) => window.__posted.push(JSON.parse(JSON.stringify(m))), setState: (s) => { window.__state = s; } });`;

before(async () => {
  if (skip) return;
  if (!process.env.CC_URL) throw new Error('CC_URL is not set: point it at a scratch cc with the code-vscode plugin enabled');
  if (!process.env.CHROME_BIN) throw new Error('CHROME_BIN is not set: point it at a Chromium or chromium-headless-shell binary');
  if (!process.env.CC_CHECKOUT) throw new Error('CC_CHECKOUT is not set: point it at the scratch cc\'s source checkout');
  proxy = await createProxy({ upstream: new URL(cc).origin, preferredPort: null });
  urls = await realEndpoints();
  relayCall = realRelay();
  webviewScript = await readFile(new URL('../extension/media/webview.js', import.meta.url), 'utf8');
  linkDir = await mkdtemp(join(tmpdir(), 'code-vscode-link-'));
  linkFile = join(linkDir, 'a.ts');
  await writeFile(linkFile, 'one\ntwo\nthree\n');
  remoteSys = await remoteSystemProject();
  localProject = await localProjectOf();
  hostServer = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const send = (type, body) => { res.setHeader('content-type', type); res.end(body); };
    if (url.pathname === '/host') {
      // The document the extension renders, with the stub script ahead of webview.js. `hash` is appended to the cc document URL;
      // `undeclared` drops its hostOpens, as a host that opens no links would.
      let documentUrl = url.searchParams.get('kind') === 'sidebar' ? urls.sidebarUrl(url.searchParams.has('scope') ? JSON.parse(url.searchParams.get('scope')) : null) : urls.documentUrl(url.searchParams.get('sid'));
      if (url.searchParams.has('undeclared')) { const u = new URL(documentUrl); u.searchParams.delete('hostOpens'); documentUrl = String(u); }
      documentUrl += url.searchParams.get('hash') ?? '';
      const doc = renderHtml({
        nonce: 'n', token: TOKEN, cspSource: hostOrigin, scriptUri: `${hostOrigin}/webview.js`, theme: 'dark',
        ccOrigin: urls.ccOrigin, relayUrl: urls.relayUrl, documentUrl,
        sessionId: url.searchParams.get('sid'), rootSessionId: url.searchParams.get('sid'),
      });
      send('text/html', doc.replace('<script nonce="n"', `<script nonce="n" src="${hostOrigin}/stub.js"></script><script nonce="n"`));
    } else if (url.pathname === '/stub.js') send('text/javascript', STUB);
    else if (url.pathname === '/webview.js') send('text/javascript', webviewScript);
    else { res.statusCode = 404; send('text/plain', ''); }
  });
  await new Promise((r) => hostServer.listen(0, '127.0.0.1', r));
  hostOrigin = `http://127.0.0.1:${hostServer.address().port}`;

  // The host page and cc are two loopback origins; Chromium's local-network-access check would block cc's WebSocket from the framed page.
  browser = await launchChrome(process.env.CHROME_BIN, ['--disable-features=LocalNetworkAccessChecks']);
  // The proxy admits only vscode-webview: / vscode-file: parents; in this browser the host page's origin is admitted too.
  const admit = async (sessionId) => browser.send('Fetch.enable', { patterns: [{ urlPattern: `${proxy.url}/*`, requestStage: 'Response' }] }, sessionId);
  // Headers are changed by fulfilling the response with its own body: a continueResponse with new headers does not change what
  // Chromium enforces for frame-ancestors.
  browser.onEvent((m) => {
    if (m.method !== 'Fetch.requestPaused') return;
    const { requestId, responseHeaders = [], responseStatusCode, request } = m.params;
    if (request?.url) fetched.push(new URL(request.url).pathname);
    const send = (method, params) => browser.send(method, { requestId, ...params }, m.sessionId);
    if (responseStatusCode === undefined) { send('Fetch.continueRequest').catch(() => {}); return; }
    const hasPolicy = responseHeaders.some((h) => /^content-security-policy$/i.test(h.name));
    const widened = responseHeaders.map((h) => (/^content-security-policy$/i.test(h.name) ? { name: h.name, value: h.value.replace(/frame-ancestors[^;]*/, `$& ${hostOrigin}`) } : h));
    const pass = () => send('Fetch.continueResponse').catch(() => {});
    if (!hasPolicy) { void pass(); return; }
    send('Fetch.getResponseBody')
      .then(({ body, base64Encoded }) => send('Fetch.fulfillRequest', { responseCode: responseStatusCode, responseHeaders: widened, body: base64Encoded ? body : Buffer.from(body).toString('base64') }))
      .catch(pass);
  });
  await admit();
  await browser.trackFrames(admit);
});

after(async () => {
  await browser?.close();
  await new Promise((r) => (hostServer ? hostServer.close(r) : r()));
  await proxy?.close();
  if (linkDir) await rm(linkDir, { recursive: true, force: true });
  if (localProject) await ccApi('DELETE', `/api/projects/${localProject.name}`, {}).catch(() => {});
  if (remoteSys) {
    await ccApi('DELETE', `/api/projects/${remoteSys.project}`, {});
    await ccApi('DELETE', `/api/settings/systems/${remoteSys.system}`);
    await rm(remoteSys.root, { recursive: true, force: true });
  }
});

/** A cc REST call against the scratch cc; throws with cc's answer unless it is 2xx. */
async function ccApi(method, path, body) {
  const res = await fetch(cc + path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
  return res.json();
}

/**
 * Registers a System on the scratch cc served by its reference provider with one target `box` (fenced to a temp root), creates a
 * project on that target and writes `a.ts` into it. Names are unique per run so a rerun against the same scratch cc never collides.
 */
async function remoteSystemProject() {
  const suffix = `${process.pid}-${Date.now().toString(36)}`;
  const root = await mkdtemp(join(tmpdir(), 'code-vscode-system-'));
  const system = `smoke-remote-${suffix}`;
  const remoteId = 'box';
  const provider = join(process.env.CC_CHECKOUT, 'src/systems/referenceProvider.ts');
  await ccApi('POST', '/api/settings/systems', { id: system, label: 'code-vscode smoke', launch: [process.execPath, provider, '--remote', `${remoteId}=${root}`] });
  const project = `smoke-remote-${suffix}`;
  const systemPath = posix.join(root, 'proj');
  await ccApi('POST', '/api/projects', { name: project, system, remoteId, systemPath });
  await writeFile(join(systemPath, 'a.ts'), 'one\ntwo\nthree\n');
  return { root, system, remoteId, project, absPath: posix.join(systemPath, 'a.ts') };
}

/** Creates a local project on the scratch cc (`smoke-local-*`); its path is the one cc reports. */
async function localProjectOf() {
  const name = `smoke-local-${process.pid}-${Date.now().toString(36)}`;
  const made = await ccApi('POST', '/api/projects', { name });
  const path = made?.path ?? (await ccApi('GET', '/api/projects')).find?.((p) => p.name === name)?.path;
  if (!path) throw new Error(`cc did not report a path for the local project ${name}`);
  return { name, path };
}

const posted = () => browser.evaluate('window.__posted');
const clearPosted = () => browser.evaluate('window.__posted.length = 0');
const ccMessages = async () => (await posted()).filter((m) => m.type === 'ccMessage').map((m) => m.data);
const toCc = (data) => browser.evaluate(`window.postMessage(${JSON.stringify({ type: 'toCc', data, token: TOKEN })}, '*')`);
const FRAME = () => `${urls.ccOrigin}/plugins/code-vscode/`;

async function open(search) {
  await browser.navigate(`${hostOrigin}/host?${search}`);
  await browser.waitFor(`window.__posted.some((m) => m.type === 'ccLoad')`, ANSWER_MS);
}
async function conductor() {
  const made = await relayCall('newConductor');
  assert.equal(made.ok, true, JSON.stringify(made));
  return made.value.sessionId;
}
/** Waits up to `ms` for a cc message that decodes as one of `types`; null when none came. */
async function awaitDecoded(types, ms) {
  const end = Date.now() + ms;
  for (;;) {
    const found = (await ccMessages()).map((d) => decode(d, types)).find(Boolean);
    if (found) return found;
    if (Date.now() > end) return null;
    await browser.sleep(50);
  }
}

test('CC_URL and CHROME_BIN name a scratch cc and a browser', { skip }, () => {
  assert.ok(process.env.CC_URL && process.env.CHROME_BIN);
});

// Invariant: a cross-origin parent receives cc's messages through the pipe, and our spellings match cc's.
test('the focus page reports its session as sessionShown with itself as root', { skip }, async () => {
  const sid = await conductor();
  await open(`kind=focus&sid=${encodeURIComponent(sid)}`);
  const shown = await awaitDecoded(['sessionShown'], ANSWER_MS);
  assert.deepEqual(shown, { type: 'sessionShown', sessionId: sid, rootSessionId: sid });
});

// Invariants: showSession is answered (so navigate can rely on the report) and an unknown session is not (so nothing waits on one).
test('showSession for the shown session is reported again; for an unknown well-formed id nothing is', { skip }, async () => {
  const sid = await conductor();
  await open(`kind=focus&sid=${encodeURIComponent(sid)}`);
  assert.ok(await awaitDecoded(['sessionShown'], ANSWER_MS));
  await clearPosted();
  await toCc(encode('showSession', { sessionId: sid }));
  assert.deepEqual(await awaitDecoded(['sessionShown'], ANSWER_MS), { type: 'sessionShown', sessionId: sid, rootSessionId: sid });
  await clearPosted();
  await toCc(encode('showSession', { sessionId: 'no-such-session-0000' }));
  assert.equal(await awaitDecoded(['sessionShown'], SILENCE_MS), null);
});

// Invariant: message trust on cc's side: another version, or another origin, is not acted on.
test('cc does not act on a showSession of another version or from another origin', { skip }, async () => {
  const sid = await conductor();
  await open(`kind=focus&sid=${encodeURIComponent(sid)}`);
  assert.ok(await awaitDecoded(['sessionShown'], ANSWER_MS));
  // positive control: the same message with the right version and origin is answered
  await clearPosted();
  await toCc(encode('showSession', { sessionId: sid }));
  assert.ok(await awaitDecoded(['sessionShown'], ANSWER_MS));
  await clearPosted();
  await toCc({ ...encode('showSession', { sessionId: sid }), cc: 2 });
  assert.equal(await awaitDecoded(['sessionShown'], SILENCE_MS), null, 'wrong version');
  await browser.frameEvaluate(FRAME(), `dispatchEvent(new MessageEvent('message', { data: ${JSON.stringify(encode('showSession', { sessionId: sid }))}, origin: 'https://evil.example', source: window.parent }))`);
  assert.equal(await awaitDecoded(['sessionShown'], SILENCE_MS), null, 'wrong origin');
});

// Invariants B1/B5: the side bar page shows only what the host asks for, follows the host's theme, and hands over a Conduct.
test('the side bar page has no theme toggle and no lens tabs, takes the shim\'s theme, and Conduct posts an openSession', { skip }, async () => {
  await open('kind=sidebar');
  await browser.frameWaitFor(FRAME(), `document.getElementById('root')?.childElementCount > 0`, ANSWER_MS);
  assert.equal(await browser.frameEvaluate(FRAME(), `document.querySelector(${JSON.stringify(THEME_TOGGLE)}) === null`), true, 'theme toggle shown');
  assert.equal(await browser.frameEvaluate(FRAME(), `document.querySelector(${JSON.stringify(LENS_TABS)}) === null`), true, 'lens tabs shown');
  assert.equal(await browser.frameEvaluate(FRAME(), `document.documentElement.classList.contains('dark')`), true, 'dark theme from the shim');
  // The shim accepts a theme only from a `vscode-webview://` parent, which this http host is not: as in the theme smoke test,
  // the message is synthesised inside the cc frame.
  await browser.frameEvaluate(FRAME(), `dispatchEvent(new MessageEvent('message', { data: { type: ${JSON.stringify(THEME_MESSAGE_TYPE)}, theme: 'light' }, origin: 'vscode-webview://smoke', source: window.parent }))`);
  await browser.frameWaitFor(FRAME(), `!document.documentElement.classList.contains('dark')`, 3000);

  await clearPosted();
  await browser.frameWaitFor(FRAME(), CLICK_CONDUCT, ANSWER_MS).catch(() => { throw new Error("cc's Conduct button not found in the side bar page; update CLICK_CONDUCT"); });
  const opened = await awaitDecoded(['openSession'], ANSWER_MS);
  assert.ok(opened, 'no openSession after Conduct');
  assert.equal(opened.sessionId, opened.rootSessionId, 'a new conductor is its own root');
});

// The cc paths of the link dispatch requested so far.
const linkCalls = () => fetched.filter((p) => p.startsWith('/api/links/'));
/** Opens a tab's focus page at an `#open/file/` boot hash for the temp file, line 2; `extra` adds host query params. */
async function openAtLink(extra = '', hash = `#open/file/?path=${encodeURIComponent(linkFile)}&line=2`) {
  const sid = await conductor();
  fetched.length = 0;
  await open(`kind=focus&sid=${encodeURIComponent(sid)}&hash=${encodeURIComponent(hash)}${extra}`);
}
/** Waits up to `ms` for cc's linkOpen through the pipe; null when none came. */
async function awaitLinkOpen(ms) {
  const end = Date.now() + ms;
  for (;;) {
    const found = (await ccMessages()).map(decodeLinkOpen).find(Boolean);
    if (found) return found;
    if (Date.now() > end) return null;
    await browser.sleep(50);
  }
}
/** Waits up to `ms` for cc's plugin query; the milliseconds it took, or null when none came. */
async function awaitQuery(ms) {
  const start = Date.now();
  for (;;) {
    if (linkCalls().includes('/api/links/query')) return Date.now() - start;
    if (Date.now() - start > ms) return null;
    await browser.sleep(25);
  }
}

// Invariants: cc asks the declaring tab first, with a target our strict decoder accepts (its own machine spelled LOCAL_SYSTEM);
// our handled answer ends cc's dispatch, so no plugin is queried even after cc's deadline.
test('a tab declaring hostOpens gets linkOpen for an #open/file/ link, and handled stops cc\'s plugin query', { skip }, async () => {
  await openAtLink();
  const link = await awaitLinkOpen(ANSWER_MS);
  assert.ok(link, 'no linkOpen reached the host');
  assert.deepEqual({ absPath: link.target.absPath, system: link.target.system, remoteId: link.target.remoteId, line: link.target.line }, { absPath: linkFile, system: LOCAL_SYSTEM, remoteId: null, line: 2 });
  await toCc(encodeLinkOpenResult(link.reqId, 'handled'));
  await browser.sleep(LINK_HOST_TIMEOUT_MS + 1000);
  assert.deepEqual(linkCalls(), ['/api/links/resolve']);
});

// Invariant: our declined answer sends the link to cc's plugins at once, well before cc's deadline.
test('declined sends the link to cc\'s plugin query without waiting for the deadline', { skip }, async () => {
  await openAtLink();
  const link = await awaitLinkOpen(ANSWER_MS);
  assert.ok(link, 'no linkOpen reached the host');
  await toCc(encodeLinkOpenResult(link.reqId, 'declined'));
  const took = await awaitQuery(ANSWER_MS);
  assert.notEqual(took, null, 'no plugin query after declined');
  assert.ok(took < LINK_HOST_TIMEOUT_MS, `query took ${took} ms after declined`);
});

// Invariant: a host that never answers costs only cc's deadline: the plugins then run.
test('no answer: cc queries its plugins once its deadline passes', { skip }, async () => {
  await openAtLink();
  const link = await awaitLinkOpen(ANSWER_MS);
  assert.ok(link, 'no linkOpen reached the host');
  assert.equal(await awaitQuery(LINK_HOST_TIMEOUT_MS / 2), null, 'queried before the deadline');
  assert.notEqual(await awaitQuery(ANSWER_MS), null, 'no plugin query after the deadline');
});

// Invariant: hostOpens is what opts in: without it cc sends no linkOpen, makes no resolve call and goes straight to its plugins.
test('a focus page without hostOpens sends no linkOpen and queries cc\'s plugins directly', { skip }, async () => {
  await openAtLink('&undeclared=1');
  assert.notEqual(await awaitQuery(ANSWER_MS), null, 'no plugin query');
  assert.equal(await awaitLinkOpen(SILENCE_MS), null);
  assert.deepEqual(linkCalls(), ['/api/links/query']);
});

// Invariant: cc's half of a remote-System link sends exactly what the host's mapping keys on: the System's id and target, and the
// file's path on that target; the real decoder keeps all three.
test('a link into a project on a remote System reaches the host with its System, remote and in-remote absPath', { skip }, async () => {
  await openAtLink('', `#open/file/?project=${encodeURIComponent(remoteSys.project)}&path=a.ts&line=2`);
  const link = await awaitLinkOpen(ANSWER_MS);
  assert.ok(link, 'no linkOpen reached the host');
  assert.deepEqual({ system: link.target.system, remoteId: link.target.remoteId, absPath: link.target.absPath, line: link.target.line },
    { system: remoteSys.system, remoteId: remoteSys.remoteId, absPath: remoteSys.absPath, line: 2 });
  await toCc(encodeLinkOpenResult(link.reqId, 'declined'));
});

// The Projects lens, as cc renders it: a lens tab whose text is "Projects" (Radix tabs activate on mousedown, so a bare click does
// nothing), and one row per project.
const PROJECTS_TAB = `(() => {
  const t = [...document.querySelectorAll('[role="tablist"] [role="tab"]')].find((x) => /projects/i.test(x.textContent ?? ''));
  if (!t) return false;
  for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) t.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0 }));
  return t.getAttribute('aria-selected') === 'true';
})()`;
const rowSelector = (name) => `[data-project-row="${name}"]`;
const rowPresent = (name) => browser.frameEvaluate(FRAME(), `document.querySelector(${JSON.stringify(rowSelector(name))}) !== null`);
const remoteScope = () => makeProjectsScope({ system: remoteSys.system, remoteId: remoteSys.remoteId }, [posix.dirname(remoteSys.absPath)]);

// B3: the picker's data comes from cc through the real relay: its Systems, and a remote System's listed targets.
test('the relay lists cc\'s Systems and a remote System\'s listed targets', { skip }, async () => {
  const systems = await relayCall('listSystems');
  assert.equal(systems.ok, true, JSON.stringify(systems));
  const ids = systems.value.map((r) => r.id);
  assert.ok(ids.includes(LOCAL_SYSTEM) && ids.includes(remoteSys.system), JSON.stringify(ids));
  const remotes = await relayCall('listRemotes', { system: remoteSys.system });
  assert.equal(remotes.ok, true, JSON.stringify(remotes));
  assert.equal(remotes.value.state, 'listed');
  assert.deepEqual(remotes.value.remoteIds, [remoteSys.remoteId]);
  const local = await relayCall('listRemotes', { system: LOCAL_SYSTEM });
  assert.equal(local.value.state, 'not-enumerable');
  const { choices, problem } = await loadSystemChoices(async (msg) => { const { op, ...args } = msg; return relayCall(op, args); });
  assert.equal(problem, null);
  assert.ok(choices.some((c) => c.system === remoteSys.system && c.remoteId === remoteSys.remoteId));
  assert.ok(choices.some((c) => c.system === LOCAL_SYSTEM && c.remoteId === null));
});

// B6: a page loaded with a projectsScope shows the lenses and lists only the scoped System's projects inside its paths.
test('a side bar page loaded with a projectsScope shows both lenses and lists only the scoped System\'s projects inside its paths', { skip }, async () => {
  await open(`kind=sidebar&scope=${encodeURIComponent(JSON.stringify(remoteScope()))}`);
  await browser.frameWaitFor(FRAME(), `document.getElementById('root')?.childElementCount > 0`, ANSWER_MS);
  await browser.frameWaitFor(FRAME(), PROJECTS_TAB, ANSWER_MS).catch(() => { throw new Error('the Projects lens tab is missing from the scoped side bar page'); });
  await browser.frameWaitFor(FRAME(), `document.querySelector(${JSON.stringify(rowSelector(remoteSys.project))}) !== null`, ANSWER_MS);
  assert.equal(await rowPresent(localProject.name), false, 'a project outside the scope is listed');
});

// B7: the host re-scopes the lens in place; null removes the scope.
test('a projectsScope message re-scopes the Projects lens in place, and null lists every project', { skip }, async () => {
  await open(`kind=sidebar&scope=${encodeURIComponent(JSON.stringify(remoteScope()))}`);
  await browser.frameWaitFor(FRAME(), PROJECTS_TAB, ANSWER_MS);
  await browser.frameWaitFor(FRAME(), `document.querySelector(${JSON.stringify(rowSelector(remoteSys.project))}) !== null`, ANSWER_MS);
  await clearPosted();
  await toCc(encodeProjectsScope(makeProjectsScope({ system: LOCAL_SYSTEM, remoteId: null }, [localProject.path])));
  await browser.frameWaitFor(FRAME(), `document.querySelector(${JSON.stringify(rowSelector(localProject.name))}) !== null`, ANSWER_MS);
  await browser.frameWaitFor(FRAME(), `document.querySelector(${JSON.stringify(rowSelector(remoteSys.project))}) === null`, ANSWER_MS);
  await toCc(encodeProjectsScope(null));
  await browser.frameWaitFor(FRAME(), `document.querySelector(${JSON.stringify(rowSelector(localProject.name))}) !== null && document.querySelector(${JSON.stringify(rowSelector(remoteSys.project))}) !== null`, ANSWER_MS);
  assert.equal((await posted()).filter((m) => m.type === 'ccLoad').length, 0, 'the page reloaded');
});
