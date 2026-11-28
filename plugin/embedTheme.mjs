// The theme shim injected into cc's embedded document: VS Code's theme is the only theme input there.

/** cc's own theme choice key (web/src/app/theme.ts); the shim hides it from reads in the embed document. */
export const THEME_STORAGE_KEY = 'code-conductor:theme';

/** The message type the webview posts to the cc frame when VS Code's theme changes. */
export const THEME_MESSAGE_TYPE = 'code-vscode:theme';

/**
 * Runs inside cc's page, before cc's own scripts. With `?theme=dark|light` in the URL it makes
 * `matchMedia('(prefers-color-scheme: dark)')` report that theme, hides the stored choice from
 * `localStorage.getItem` (nothing is ever written), and flips the emulated query on a theme message
 * from the parent webview. Self-contained: it is shipped as source text (see `themeScript`).
 */
export function installThemeShim(win, storageKey, messageType) {
  var initial = new URLSearchParams(win.location.search).get('theme');
  if (initial !== 'dark' && initial !== 'light') return;
  var theme = initial;

  var query = new win.EventTarget();
  Object.defineProperty(query, 'matches', { get: function () { return theme === 'dark'; } });
  query.media = '(prefers-color-scheme: dark)';
  query.onchange = null;
  query.addListener = function (fn) { query.addEventListener('change', fn); };
  query.removeListener = function (fn) { query.removeEventListener('change', fn); };

  var originalMatchMedia = win.matchMedia;
  win.matchMedia = function (q) {
    if (/^\(\s*prefers-color-scheme\s*:\s*dark\s*\)$/i.test(String(q))) return query;
    return originalMatchMedia.apply(win, arguments);
  };

  // The prototype, not the instance: Storage's named-property setter turns an assignment on the instance into setItem.
  var proto = win.Storage.prototype;
  var originalGetItem = proto.getItem;
  proto.getItem = function (key) {
    var own = false;
    try { own = this === win.localStorage; } catch (e) { /* storage blocked: fall through to the original */ }
    if (own && key === storageKey) return null;
    return originalGetItem.apply(this, arguments);
  };

  win.document.documentElement.classList.toggle('dark', theme === 'dark');

  win.addEventListener('message', function (ev) {
    var data = ev.data;
    if (ev.source !== win.parent || !/^vscode-webview:\/\//.test(ev.origin)) return;
    if (!data || data.type !== messageType) return;
    if ((data.theme !== 'dark' && data.theme !== 'light') || data.theme === theme) return;
    theme = data.theme;
    var Ctor = win.MediaQueryListEvent || win.Event;
    var event = new Ctor('change', { matches: theme === 'dark', media: query.media });
    query.dispatchEvent(event);
    if (typeof query.onchange === 'function') query.onchange(event);
  });
}

/** The shim as an inline script body. */
export function themeScript() {
  return `(${installThemeShim})(window, ${JSON.stringify(THEME_STORAGE_KEY)}, ${JSON.stringify(THEME_MESSAGE_TYPE)});`;
}
