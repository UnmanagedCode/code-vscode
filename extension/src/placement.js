'use strict';
// Where a new cc tab opens: the editor group of the most recently active cc tab, else beside the active editor. Where a file a cc
// tab opens goes: a text group other than that tab's, else beside it.

/** VS Code's scheme (Schemas.webviewPanel) for the resource an editor-title command receives on a webview panel. */
const WEBVIEW_PANEL_SCHEME = 'webview-panel';

/** The cc tabs ordered by recent activity, most recent first. A tab is anything with `view.viewColumn()`. */
function createRecency() {
  let tabs = [];
  return {
    /** The tab is now the most recently active. */
    touch(tab) { tabs = [tab, ...tabs.filter((t) => t !== tab)]; },
    /** A tab entering the set: in front when active, else behind every tab already there. */
    add(tab, { active }) { tabs = active ? [tab, ...tabs.filter((t) => t !== tab)] : [...tabs.filter((t) => t !== tab), tab]; },
    remove(tab) { tabs = tabs.filter((t) => t !== tab); },
    /** The most recently active tab satisfying `pred`, or null. */
    latest(pred = () => true) { return tabs.find(pred) ?? null; },
  };
}

/**
 * The column a new tab opens in: that of the most recently active tab satisfying `pred`, read now so a dragged tab is followed;
 * undefined when there is none (the caller then opens beside the active editor).
 */
function newTabColumn(recency, pred = () => true) {
  const tab = recency.latest((t) => t.view.viewColumn() !== undefined && pred(t));
  return tab ? tab.view.viewColumn() : undefined;
}

/**
 * The column a file opened from the cc tab in `tabColumn` goes to: that of the first visible text editor in another group, so the
 * cc tab is never covered; undefined when there is none (the caller then opens beside the cc tab, the active editor during the click).
 */
function fileColumn(tabColumn, visibleTextEditors) {
  const editor = visibleTextEditors.find((e) => e.viewColumn !== undefined && e.viewColumn !== tabColumn);
  return editor ? editor.viewColumn : undefined;
}

/**
 * Whether an editor-title command invocation came from the button on a cc tab: such calls are (resourceUri, {groupId}) and the
 * resource of a webview panel has the webview-panel scheme. The group id is VS Code-internal and names no group.
 */
function isCcTabButton(resource, context) {
  return typeof context?.groupId === 'number' && resource?.scheme === WEBVIEW_PANEL_SCHEME;
}

module.exports = { WEBVIEW_PANEL_SCHEME, createRecency, newTabColumn, fileColumn, isCcTabButton };
