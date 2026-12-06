import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createFakeVscode } from './fakes/vscode.mjs';
const require = createRequire(import.meta.url);
const { createPathMap } = require('../extension/src/pathMap.js');

const HOME = '/home/dev';
function setup(mappings, { remoteName } = {}) {
  const fake = createFakeVscode();
  fake.config.pathMappings = mappings;
  fake.vscode.env.remoteName = remoteName;
  return { fake, map: createPathMap({ vscode: fake.vscode, homedir: () => HOME }), warnings: () => fake.messages.filter(([k]) => k === 'warning') };
}
const entry = (ccPath, vscodePath) => ({ ccPath, vscodePath });
const CC = '/workspaces/projects';

// Invariant: with no mapping (unset, empty, undefined) both directions return their input unchanged.
test('no setting, [] or undefined leaves both directions unchanged', () => {
  for (const m of [undefined, [], null]) {
    const { map, warnings } = setup(m);
    assert.equal(map.toWindow(`${CC}/a.ts`), `${CC}/a.ts`);
    assert.equal(map.toCc('/home/dev/cc/a.ts'), '/home/dev/cc/a.ts');
    assert.equal(warnings().length, 0);
  }
});

// Invariant: a prefix matches whole path segments only; the prefix itself maps to the other side's root of the entry.
test('matching is on whole segments and the bare prefix maps to the entry root', () => {
  const { map } = setup([entry(CC, '/home/dev/cc')]);
  assert.equal(map.toWindow(`${CC}2/x`), `${CC}2/x`);
  assert.equal(map.toWindow(CC), '/home/dev/cc');
  assert.equal(map.toCc('/home/dev/cc2/x'), '/home/dev/cc2/x');
  assert.equal(map.toCc('/home/dev/cc'), CC);
});

// Invariant: the longest matching prefix wins whatever the entry order, in both directions; equal prefixes go to the earlier entry.
test('nested entries resolve longest-first in either order and both directions; ties go to the first entry', () => {
  const outer = entry(CC, '/home/dev/cc');
  const inner = entry(`${CC}/big`, '/data/big');
  for (const list of [[outer, inner], [inner, outer]]) {
    const { map } = setup(list);
    assert.equal(map.toWindow(`${CC}/big/a.ts`), '/data/big/a.ts');
    assert.equal(map.toWindow(`${CC}/p/a.ts`), '/home/dev/cc/p/a.ts');
    assert.equal(map.toCc('/data/big/a.ts'), `${CC}/big/a.ts`);
    assert.equal(map.toCc('/home/dev/cc/p/a.ts'), `${CC}/p/a.ts`);
  }
  const { map } = setup([entry(CC, '/first'), entry(CC, '/second')]);
  assert.equal(map.toWindow(`${CC}/a`), '/first/a');
  const rev = setup([entry('/a', '/same'), entry('/b', '/same')]);
  assert.equal(rev.map.toCc('/same/x'), '/a/x');
});

// Invariant: trailing separators on either side of an entry do not change the result.
test('trailing / (and \\ on the window side) on entries behave as without', () => {
  for (const e of [entry(`${CC}/`, '/home/dev/cc/'), entry(`${CC}//`, '/home/dev/cc//'), entry(CC, 'C:\\Users\\dev\\cc\\')]) {
    const { map } = setup([e]);
    const win = map.toWindow(`${CC}/p/a.ts`);
    assert.equal(win, `${e.vscodePath.startsWith('C') ? 'C:/Users/dev/cc' : '/home/dev/cc'}/p/a.ts`);
    assert.equal(map.toCc(win), `${CC}/p/a.ts`);
  }
});

// Invariant: a leading `~` or `${userHome}` (followed by the end or a separator) expands to the home directory; `~name` and a trailing `~` do not.
test('~ and ${userHome} expand on vscodePath only, as a leading token', () => {
  for (const [vscodePath, expected] of [['~/cc', '/home/dev/cc'], ['~', '/home/dev'], ['${userHome}/cc', '/home/dev/cc']]) {
    const { map, warnings } = setup([entry(CC, vscodePath)]);
    assert.equal(map.toWindow(`${CC}/a`), `${expected}/a`);
    assert.equal(warnings().length, 0);
  }
  for (const vscodePath of ['~dev/cc', 'cc~']) {
    const { map, warnings } = setup([entry(CC, vscodePath)]);
    assert.equal(map.toWindow(`${CC}/a`), `${CC}/a`);
    assert.equal(warnings().length, 1);
  }
  const { map } = setup([entry('~/cc', '/x')]);
  assert.equal(map.toWindow('~/cc/a'), '~/cc/a');
});

// Invariant: a Windows host works through path shape: separators are alike, the drive letter compares case-insensitively, other drives don't match.
test('a drive-path vscodePath maps both ways, ignoring separator flavour and drive-letter case', () => {
  const { map } = setup([entry(CC, 'C:\\Users\\dev\\cc-projects')]);
  assert.equal(map.toCc('c:\\Users\\dev\\cc-projects\\p\\a.ts'), `${CC}/p/a.ts`);
  assert.equal(map.toCc('C:/Users/dev/cc-projects/p/a.ts'), `${CC}/p/a.ts`);
  assert.equal(map.toWindow(`${CC}/p/a.ts`), 'C:/Users/dev/cc-projects/p/a.ts');
  assert.equal(map.toCc('D:\\Users\\dev\\cc-projects\\p\\a.ts'), 'D:\\Users\\dev\\cc-projects\\p\\a.ts');
});

// Invariant: POSIX prefixes are compared case-sensitively in both directions (ccPath in toWindow, a POSIX vscodePath in toCc).
test('a POSIX prefix does not match a different case, either way', () => {
  const { map } = setup([entry(CC, '/home/dev/cc')]);
  assert.equal(map.toCc('/Home/dev/cc/a'), '/Home/dev/cc/a');
  assert.equal(map.toWindow('/Workspaces/projects/a'), '/Workspaces/projects/a');
});

// Invariant: a non-array setting value maps nothing, warns once, and never throws in either direction.
test('a non-array setting warns once and maps nothing', () => {
  const { map, warnings } = setup('oops');
  assert.equal(map.toWindow(`${CC}/a`), `${CC}/a`);
  assert.equal(map.toCc('/home/dev/cc/a'), '/home/dev/cc/a');
  assert.equal(map.toWindow(`${CC}/b`), `${CC}/b`);
  assert.equal(warnings().length, 1);
});

// Invariant: Remote windows ignore the setting entirely (identity, no warning), because the user setting is read there too.
test('with remoteName set both directions return their input and nothing is warned', () => {
  const { map, warnings } = setup([entry(CC, '/home/dev/cc'), 'bad'], { remoteName: 'dev-container' });
  assert.equal(map.toWindow(`${CC}/a`), `${CC}/a`);
  assert.equal(map.toCc('/home/dev/cc/a'), '/home/dev/cc/a');
  assert.equal(warnings().length, 0);
});

// Invariant: invalid entries are skipped (valid ones still apply) and reported once per distinct setting value.
test('invalid entries warn once per value, list their indexes, and leave valid entries working', () => {
  const bad = ['str', { ccPath: CC }, entry('rel', '/x'), entry('//srv/x', '/x'), entry(CC, '\\\\host\\share'), entry(CC, 'rel/x'), entry('/', '/x'), entry(CC, '/')];
  const good = entry('/good', '/win/good');
  const { fake, map, warnings } = setup([...bad, good]);
  assert.equal(map.toWindow('/good/a'), '/win/good/a');
  assert.equal(map.toWindow('/good/b'), '/win/good/b');
  assert.equal(warnings().length, 1);
  const [, text] = warnings()[0];
  for (let i = 1; i <= bad.length; i += 1) assert.match(text, new RegExp(`entry ${i}:`));
  assert.doesNotMatch(text, new RegExp(`entry ${bad.length + 1}:`));
  assert.match(text, /^cc: codeConductor\.pathMappings:/);
  fake.config.pathMappings = [...bad, good, 'more'];
  map.toWindow('/good/a');
  assert.equal(warnings().length, 2);
});

// Invariant: a settings change applies to the next call, with no reload.
test('changing the setting between calls changes the next result', () => {
  const { fake, map } = setup([entry(CC, '/one')]);
  assert.equal(map.toWindow(`${CC}/a`), '/one/a');
  fake.config.pathMappings = [entry(CC, '/two')];
  assert.equal(map.toWindow(`${CC}/a`), '/two/a');
  fake.config.pathMappings = [];
  assert.equal(map.toWindow(`${CC}/a`), `${CC}/a`);
});
