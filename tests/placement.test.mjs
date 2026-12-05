import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { createRecency, newTabColumn, isCcTabButton, fileColumn, WEBVIEW_PANEL_SCHEME } = require('../extension/src/placement.js');

const tab = (column, visible = true) => { const t = { column, visible }; t.view = { viewColumn: () => t.column, isVisible: () => t.visible }; return t; };

test('latest returns the most recently touched tab across tabs in different columns', () => {
  const r = createRecency(); const a = tab(1); const b = tab(3); const c = tab(2);
  r.add(a, { active: true }); r.add(b, { active: true }); r.add(c, { active: true });
  r.touch(a);
  assert.equal(r.latest(), a);
  r.touch(c);
  assert.equal(r.latest(), c);
});

test('after removing the most recent tab the previously most recent one wins, not the last added', () => {
  const r = createRecency(); const a = tab(1); const b = tab(2); const c = tab(3);
  r.add(a, { active: true }); r.add(b, { active: true }); r.add(c, { active: true });
  r.touch(b); r.touch(a); // order: a, b, c
  r.remove(a);
  assert.equal(r.latest(), b);
  r.remove(b); r.remove(c);
  assert.equal(r.latest(), null);
});

test('an adopted inactive tab goes behind every touched tab', () => {
  const r = createRecency(); const a = tab(1); const b = tab(2);
  r.add(a, { active: true });
  r.add(b, { active: false });
  assert.equal(r.latest(), a);
  r.remove(a);
  assert.equal(r.latest(), b);
});

test('newTabColumn reads the tab column at call time, so a moved tab is followed', () => {
  const r = createRecency(); const a = tab(1);
  r.add(a, { active: true });
  assert.equal(newTabColumn(r), 1);
  a.column = 4;
  assert.equal(newTabColumn(r), 4);
});

test('newTabColumn skips a disposed tab and is undefined with no usable tab', () => {
  const r = createRecency();
  assert.equal(newTabColumn(r), undefined);
  const a = tab(1); const dead = tab(undefined);
  r.add(a, { active: true }); r.add(dead, { active: true });
  assert.equal(newTabColumn(r), 1);
  r.remove(a);
  assert.equal(newTabColumn(r), undefined);
});

test('a predicate narrows newTabColumn to the most recent matching tab', () => {
  const r = createRecency(); const a = tab(1, true); const b = tab(3, false);
  r.add(a, { active: true }); r.add(b, { active: true });
  assert.equal(newTabColumn(r), 3);
  assert.equal(newTabColumn(r, (t) => t.view.isVisible()), 1);
});

test('isCcTabButton needs the webview-panel scheme and a numeric groupId', () => {
  const panel = { scheme: WEBVIEW_PANEL_SCHEME };
  assert.equal(isCcTabButton(panel, { groupId: 7 }), true);
  assert.equal(isCcTabButton({ scheme: 'file' }, { groupId: 7 }), false);
  assert.equal(isCcTabButton(undefined, undefined), false);
  assert.equal(isCcTabButton(panel, undefined), false);
  assert.equal(isCcTabButton(panel, {}), false);
});

const ed = (viewColumn) => ({ viewColumn });

// Invariant: a file a cc tab opens never covers that tab: it goes to a text group other than the tab's, the first one visible.
test('fileColumn picks the first visible text editor\'s group that is not the cc tab\'s', () => {
  assert.equal(fileColumn(2, [ed(2), ed(3), ed(1)]), 3);
  assert.equal(fileColumn(1, [ed(1), ed(1), ed(4)]), 4);
});

// Invariant: with no text group besides the tab's, the file opens beside the cc tab, never in it.
test('fileColumn is undefined (beside the tab) with no text editor, only editors in the tab\'s group, or only editors outside any group', () => {
  assert.equal(fileColumn(2, []), undefined);
  assert.equal(fileColumn(2, [ed(2)]), undefined);
  assert.equal(fileColumn(2, [ed(undefined)]), undefined);
  assert.equal(fileColumn(undefined, [ed(undefined)]), undefined);
});
