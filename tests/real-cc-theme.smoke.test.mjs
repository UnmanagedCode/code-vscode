// Runs the theme shim in a real headless Chromium against a scratch cc with this plugin enabled:
//   RUN_REAL_CC=1 CC_URL=http://127.0.0.1:<port> CHROME_BIN=<chromium binary> npm test
// It fails (rather than skips) when RUN_REAL_CC=1 and CHROME_BIN is unset: the shim depends on cc internals
// (see README "Known limitations"), and this is what notices when they change.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { launchChrome } from './support/cdp.mjs';
import { THEME_STORAGE_KEY, THEME_MESSAGE_TYPE } from '../plugin/embedTheme.mjs';

const enabled = process.env.RUN_REAL_CC === '1' && !!process.env.CC_URL;
const skip = enabled ? false : 'set RUN_REAL_CC=1 and CC_URL to run against a scratch cc';
const cc = (process.env.CC_URL ?? '').replace(/\/+$/, '');
const opposite = (t) => (t === 'dark' ? 'light' : 'dark');
const json = JSON.stringify;

let browser;
after(async () => { await browser?.close(); });

async function chrome() {
  if (!process.env.CHROME_BIN) throw new Error('CHROME_BIN is not set: point it at a Chromium or chromium-headless-shell binary');
  browser ??= await launchChrome(process.env.CHROME_BIN);
  return browser;
}

test('cc still stores its theme choice under THEME_STORAGE_KEY', { skip }, async () => {
  const page = await chrome();
  await page.send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });
  await page.navigate(`${cc}/`);
  await page.evaluate('localStorage.clear()');
  await page.navigate(`${cc}/`);
  const clicked = await page.waitFor(
    `(() => { const b = document.querySelector('button[aria-label="Dark theme"], button[aria-label="Light theme"]'); if (!b) return false; b.click(); return true; })()`,
    10_000,
  ).catch(() => { throw new Error("cc's theme toggle not found; update the probe"); });
  assert.equal(clicked, true);
  const keys = await page.waitFor(
    `(() => { const out = Object.keys(localStorage).filter((k) => ['dark', 'light'].includes(localStorage.getItem(k))); return out.length ? out : false; })()`,
    5000,
  );
  assert.deepEqual(keys, [THEME_STORAGE_KEY]);
});

for (const theme of ['dark', 'light']) {
  test(`embedded cc follows ?theme=${theme} against a stored ${opposite(theme)} choice and an OS ${opposite(theme)} preference`, { skip }, async () => {
    const page = await chrome();
    const key = json(THEME_STORAGE_KEY);
    await page.navigate(`${cc}/`);
    await page.evaluate(`localStorage.setItem(${key}, ${json(opposite(theme))})`);
    await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: opposite(theme) }] });
    const { identifier } = await page.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `window.__themeLog = [];
        new MutationObserver(() => window.__themeLog.push(document.documentElement.classList.contains('dark')))
          .observe(document, { subtree: true, attributes: true, attributeFilter: ['class'] });`,
    });
    try {
      await page.navigate(`${cc}/plugins/code-vscode/?theme=${theme}`);
      await page.waitFor(`document.getElementById('root')?.childElementCount > 0`, 15_000);
      await page.evaluate('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))');

      const isDark = () => page.evaluate(`document.documentElement.classList.contains('dark')`);
      assert.equal(await isDark(), theme === 'dark', 'first paint follows the URL theme');
      const log = await page.evaluate('window.__themeLog');
      assert.ok(log.every((v) => v === (theme === 'dark')), `the html class never flipped to another theme while loading: ${json(log)}`);
      assert.equal(await page.evaluate(`localStorage[${key}]`), opposite(theme), 'the stored choice is not written (read as a property: getItem is the hidden path)');

      const post = (t, origin) => page.evaluate(
        `dispatchEvent(new MessageEvent('message', { data: { type: ${json(THEME_MESSAGE_TYPE)}, theme: ${json(t)} }, origin: ${json(origin)}, source: window }))`,
      );
      await post(opposite(theme), 'https://evil.example');
      await page.evaluate('new Promise((r) => setTimeout(r, 200))');
      assert.equal(await isDark(), theme === 'dark', 'a message from a foreign origin changes nothing');

      await post(opposite(theme), 'vscode-webview://smoke');
      await page.waitFor(`document.documentElement.classList.contains('dark') === ${opposite(theme) === 'dark'}`, 2000);
      assert.equal(await isDark(), opposite(theme) === 'dark', 'the live switch reaches cc');
    } finally {
      await page.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
      await page.send('Emulation.setEmulatedMedia', { features: [] });
    }
  });
}
