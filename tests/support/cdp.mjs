// A headless Chromium driven over the DevTools protocol, for the real-browser smoke test only.
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const LAUNCH_TIMEOUT_MS = 10_000;
const NAVIGATE_TIMEOUT_MS = 15_000;

function devtoolsUrl(child) {
  return new Promise((resolve, reject) => {
    let seen = '';
    const timer = setTimeout(() => reject(new Error(`Chromium did not report a DevTools port in ${LAUNCH_TIMEOUT_MS} ms:\n${seen}`)), LAUNCH_TIMEOUT_MS);
    child.stderr.on('data', (chunk) => {
      seen += chunk;
      const m = /DevTools listening on (ws:\/\/\S+)/.exec(seen);
      if (m) { clearTimeout(timer); resolve(m[1]); }
    });
    child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`Chromium exited early (${code}):\n${seen}`)); });
  });
}

/** Launches `chromeBin` headless with a fresh profile (and `extraArgs`) and opens one blank page. close() stops only that process. */
export async function launchChrome(chromeBin, extraArgs = []) {
  const profile = await mkdtemp(join(tmpdir(), 'code-vscode-cdp-'));
  const child = spawn(chromeBin, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-sandbox', ...extraArgs, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  const exited = new Promise((resolve) => child.once('exit', resolve));
  async function close() {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
    await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); // helper processes may still be flushing
  }
  try {
    const browserWs = await devtoolsUrl(child);
    const origin = `http://127.0.0.1:${new URL(browserWs).port}`;
    const target = await (await fetch(`${origin}/json/new?about:blank`, { method: 'PUT' })).json();
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error('DevTools socket failed to open')); });
    let nextId = 1;
    const calls = new Map();
    const waiters = [];
    const listeners = new Set();
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && calls.has(msg.id)) {
        const { resolve, reject } = calls.get(msg.id);
        calls.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.message}`)); else resolve(msg.result);
      } else if (msg.method) {
        for (const fn of [...listeners]) fn(msg);
        for (const w of [...waiters]) if (w.method === msg.method) { waiters.splice(waiters.indexOf(w), 1); w.resolve(msg.params); }
      }
    };
    // `sessionId` addresses an auto-attached target (an out-of-process frame); without it the call goes to the page.
    const send = (method, params = {}, sessionId = undefined) => new Promise((resolve, reject) => {
      const id = nextId++;
      calls.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
    /** Calls `fn(message)` for every protocol event (message.method, .params, .sessionId) until the returned function is called. */
    const onEvent = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
    const event = (method, ms) => new Promise((resolve, reject) => {
      const waiter = { method, resolve: (params) => { clearTimeout(timer); resolve(params); } };
      const timer = setTimeout(() => { waiters.splice(waiters.indexOf(waiter), 1); reject(new Error(`no ${method} within ${ms} ms`)); }, ms);
      waiters.push(waiter);
    });
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    async function evaluate(expression, target = {}) {
      const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, ...(target.contextId ? { contextId: target.contextId } : {}) }, target.sessionId);
      if (r.exceptionDetails) throw new Error(`evaluate failed: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
      return r.result.value;
    }
    async function waitFor(expression, ms = 5000, target = {}) {
      const end = Date.now() + ms;
      for (;;) {
        let value;
        try { value = await evaluate(expression, target); } catch { value = undefined; } // the page may be mid-navigation
        if (value) return value;
        if (Date.now() > end) throw new Error(`timed out after ${ms} ms waiting for: ${expression}`);
        await sleep(50);
      }
    }
    async function navigate(url) {
      const loaded = event('Page.loadEventFired', NAVIGATE_TIMEOUT_MS);
      loaded.catch(() => {}); // surfaced by the await below; no unhandled rejection if send() throws first
      await send('Page.navigate', { url });
      await loaded.catch((e) => { throw new Error(`navigation to ${url} did not finish: ${e.message}`); });
    }
    // ---- frames: every JavaScript context of the page, including frames on another origin and out-of-process ones ----
    const contexts = new Map(); // `${sessionId}|${id}` -> {sessionId, contextId, frameId}
    const attached = new Map(); // sessionId -> targetInfo
    const attachHooks = [];
    const key = (sessionId, id) => `${sessionId ?? ''}|${id}`;
    onEvent((m) => {
      const { method, params, sessionId } = m;
      if (method === 'Runtime.executionContextCreated' && params.context.auxData?.isDefault) {
        contexts.set(key(sessionId, params.context.id), { sessionId, contextId: params.context.id, frameId: params.context.auxData.frameId });
      } else if (method === 'Runtime.executionContextDestroyed') {
        contexts.delete(key(sessionId, params.executionContextId));
      } else if (method === 'Runtime.executionContextsCleared') {
        for (const [k, c] of contexts) if (c.sessionId === sessionId) contexts.delete(k);
      } else if (method === 'Target.attachedToTarget') {
        attached.set(params.sessionId, params.targetInfo);
        void (async () => {
          await send('Runtime.enable', {}, params.sessionId).catch(() => {});
          await send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, params.sessionId).catch(() => {});
          for (const hook of attachHooks) await hook(params.sessionId).catch(() => {});
          await send('Runtime.runIfWaitingForDebugger', {}, params.sessionId).catch(() => {});
        })();
      } else if (method === 'Target.detachedFromTarget') {
        attached.delete(params.sessionId);
      }
    });
    /** Starts tracking frames; `hook(sessionId)` runs for each out-of-process frame target that attaches (to enable e.g. Fetch on it). */
    async function trackFrames(hook = null) {
      if (hook) attachHooks.push(hook);
      await send('Runtime.enable');
      await send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
    }
    function flattenFrames(tree) { return [tree.frame, ...(tree.childFrames ?? []).flatMap(flattenFrames)]; }
    /** The evaluation target of the frame whose URL starts with `urlPrefix`, or null while there is none. */
    async function frameTarget(urlPrefix) {
      const { frameTree } = await send('Page.getFrameTree');
      const frame = flattenFrames(frameTree).find((f) => f.url.startsWith(urlPrefix));
      if (frame) {
        const ctx = [...contexts.values()].find((c) => c.frameId === frame.id);
        if (ctx) return { sessionId: ctx.sessionId, contextId: ctx.contextId };
      }
      for (const [sessionId, info] of attached) if (info.url.startsWith(urlPrefix)) return { sessionId };
      return null;
    }
    async function frameEvaluate(urlPrefix, expression) {
      const target = await frameTarget(urlPrefix);
      if (!target) throw new Error(`no frame at ${urlPrefix}`);
      return evaluate(expression, target);
    }
    async function frameWaitFor(urlPrefix, expression, ms = 5000) {
      const end = Date.now() + ms;
      for (;;) {
        let value;
        try { value = await frameEvaluate(urlPrefix, expression); } catch { value = undefined; } // the frame may be mid-navigation
        if (value) return value;
        if (Date.now() > end) throw new Error(`timed out after ${ms} ms waiting in ${urlPrefix} for: ${expression}`);
        await sleep(50);
      }
    }
    await send('Page.enable');
    return { send, evaluate, waitFor, navigate, onEvent, trackFrames, frameEvaluate, frameWaitFor, sleep, close: async () => { ws.close(); await close(); } };
  } catch (e) {
    await close();
    throw e;
  }
}
