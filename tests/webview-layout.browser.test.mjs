// Renders the real webview document (renderHtml) in headless Chromium, in a fixed-size host frame standing in for the
// editor tab, with a stub cc page as the embedded frame, and checks that nothing in either document scrolls.
//   CHROME_BIN=<chromium binary> npm test
// Needs no cc. With RUN_REAL_CC=1 a missing CHROME_BIN fails instead of skipping.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
import { launchChrome } from './support/cdp.mjs';

const { renderHtml } = createRequire(import.meta.url)('../extension/src/webviewChannel.js');

const skip = process.env.CHROME_BIN || process.env.RUN_REAL_CC === '1' ? false : 'set CHROME_BIN to run';
const SIZES = [[1400, 900], [1000, 700], [800, 300], [600, 200], [600, 150], [375, 700], [320, 568]];

// VS Code's webview host prepends its default styles; the body padding is the relevant part.
const VSCODE_DEFAULTS = '<style>html{scrollbar-color:auto}body{margin:0;padding:0 20px;font-size:13px}</style>';
const CC_STUB = '<!doctype html><html><head><style>html,body{height:100%;margin:0}#app{display:flex;flex-direction:column;height:100%}main{flex:1;min-height:0;overflow:auto}</style></head><body><div id="app"><main>cc</main><footer>composer</footer></div></body></html>';

// The part of webview.js the layout depends on: the frames get their src from data-src.
const FRAME_SRC_SCRIPT = "for (const f of document.querySelectorAll('iframe[data-src]')) f.src = f.dataset.src;";

let server;
let browser;
let origin;

before(async () => {
  if (skip) return;
  if (!process.env.CHROME_BIN) throw new Error('CHROME_BIN is not set: point it at a Chromium or chromium-headless-shell binary');
  server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const html = (body) => { res.setHeader('content-type', 'text/html'); res.end(body); };
    if (url.pathname === '/host') {
      const { w, h } = Object.fromEntries(url.searchParams);
      html(`<body style="margin:0"><iframe id="wv" src="/webview" style="display:block;border:0;width:${w}px;height:${h}px"></iframe></body>`);
    } else if (url.pathname === '/webview') {
      const doc = renderHtml({ nonce: 'n', cspSource: origin, scriptUri: `${origin}/webview.js`, ccOrigin: origin, relayUrl: `${origin}/relay`, documentUrl: `${origin}/cc` });
      html(doc.replace('<head>', `<head>${VSCODE_DEFAULTS}`));
    } else if (url.pathname === '/cc') html(CC_STUB);
    else if (url.pathname === '/webview.js') { res.setHeader('content-type', 'text/javascript'); res.end(FRAME_SRC_SCRIPT); }
    else { res.setHeader('content-type', 'text/plain'); res.end(''); }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  origin = `http://127.0.0.1:${server.address().port}`;
  browser = await launchChrome(process.env.CHROME_BIN);
});

after(async () => {
  await browser?.close();
  await new Promise((r) => (server ? server.close(r) : r()));
});

const MEASURE = `(() => {
  const wv = document.getElementById('wv').contentDocument;
  const frame = wv.getElementById('cc');
  const cc = frame.contentDocument;
  if (!cc || cc.readyState !== 'complete') return null;
  const over = (d) => ({ dy: d.documentElement.scrollHeight - d.documentElement.clientHeight, dx: d.documentElement.scrollWidth - d.documentElement.clientWidth });
  const r = frame.getBoundingClientRect();
  return { webview: over(wv), cc: over(cc), frame: { w: r.width, h: r.height } };
})()`;

// Invariant: the webview document and the embedded cc document never overflow, so no scrollbar shows and the cc frame
// keeps the tab's full width and height.
for (const [w, h] of SIZES) {
  test(`webview and cc documents do not scroll at ${w}x${h}`, { skip }, async () => {
    await browser.navigate(`${origin}/host?w=${w}&h=${h}`);
    const m = await browser.waitFor(MEASURE, 5000);
    assert.deepEqual(m.webview, { dy: 0, dx: 0 }, 'webview document overflows');
    assert.deepEqual(m.cc, { dy: 0, dx: 0 }, 'cc document overflows');
    assert.deepEqual(m.frame, { w, h }, 'cc frame does not fill the tab');
  });
}
