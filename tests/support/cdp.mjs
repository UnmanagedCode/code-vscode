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

/** Launches `chromeBin` headless with a fresh profile and opens one blank page. close() stops only that process. */
export async function launchChrome(chromeBin) {
  const profile = await mkdtemp(join(tmpdir(), 'code-vscode-cdp-'));
  const child = spawn(chromeBin, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-sandbox', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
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
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && calls.has(msg.id)) {
        const { resolve, reject } = calls.get(msg.id);
        calls.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.message}`)); else resolve(msg.result);
      } else if (msg.method) {
        for (const w of [...waiters]) if (w.method === msg.method) { waiters.splice(waiters.indexOf(w), 1); w.resolve(msg.params); }
      }
    };
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const id = nextId++;
      calls.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
    const event = (method, ms) => new Promise((resolve, reject) => {
      const waiter = { method, resolve: (params) => { clearTimeout(timer); resolve(params); } };
      const timer = setTimeout(() => { waiters.splice(waiters.indexOf(waiter), 1); reject(new Error(`no ${method} within ${ms} ms`)); }, ms);
      waiters.push(waiter);
    });
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    async function evaluate(expression) {
      const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(`evaluate failed: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
      return r.result.value;
    }
    async function waitFor(expression, ms = 5000) {
      const end = Date.now() + ms;
      for (;;) {
        let value;
        try { value = await evaluate(expression); } catch { value = undefined; } // the page may be mid-navigation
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
    await send('Page.enable');
    return { send, evaluate, waitFor, navigate, close: async () => { ws.close(); await close(); } };
  } catch (e) {
    await close();
    throw e;
  }
}
