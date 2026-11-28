import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const MAKEFILE = fileURLToPath(new URL('../Makefile', import.meta.url));
const MANIFEST = fileURLToPath(new URL('../extension/package.json', import.meta.url));
const { name, version } = JSON.parse(readFileSync(MANIFEST, 'utf8'));
const VSIX = `extension/${name}-${version}.vsix`;

function onPath(bin) {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    const p = join(dir, bin);
    if (dir && existsSync(p)) return p;
  }
  throw new Error(`${bin} not found on PATH`);
}
const MAKE = onPath('make');
const SED = onPath('sed');

// A fixture checkout: the real manifest under extension/, and a bin dir that is
// the whole PATH, holding sed plus the requested stubs (each logs its argv).
function fixture({ stubs = [], vsix = false }) {
  const dir = mkdtempSync(join(tmpdir(), 'makefile-test-'));
  const bin = join(dir, 'bin');
  const log = join(dir, 'calls.log');
  mkdirSync(bin);
  mkdirSync(join(dir, 'extension'));
  copyFileSync(MANIFEST, join(dir, 'extension', 'package.json'));
  writeFileSync(join(dir, 'extension', 'package-lock.json'), '{}\n');
  writeFileSync(log, '');
  symlinkSync(SED, join(bin, 'sed'));
  for (const stub of stubs) {
    const p = join(bin, stub);
    writeFileSync(p, `#!/bin/sh\necho "${stub} $*" >> '${log}'\n`);
    chmodSync(p, 0o755);
  }
  if (vsix) writeFileSync(join(dir, VSIX), '');
  const make = (...args) =>
    spawnSync(MAKE, ['-f', MAKEFILE, '-C', dir, ...args], { env: { PATH: bin, HOME: dir }, encoding: 'utf8' });
  const calls = () => readFileSync(log, 'utf8').split('\n').filter(Boolean);
  return { make, calls, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('make install without node/npm installs the existing .vsix named from the manifest', (t) => {
  const f = fixture({ stubs: ['code'], vsix: true });
  t.after(f.cleanup);
  const r = f.make('install');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(f.calls(), [`code --install-extension ${VSIX}`]);
});

test('make install without node/npm and without a .vsix fails with one line pointing at make package', (t) => {
  const f = fixture({ stubs: ['code'] });
  t.after(f.cleanup);
  const r = f.make('install');
  assert.notEqual(r.status, 0);
  const lines = r.stderr.split('\n').filter((l) => l.startsWith('make install:'));
  assert.equal(lines.length, 1, r.stderr);
  assert.ok(lines[0].includes(VSIX), lines[0]);
  assert.ok(lines[0].includes('make package'), lines[0]);
  assert.deepEqual(f.calls(), []);
});

test('make install without the code CLI says so', (t) => {
  const f = fixture({ vsix: true });
  t.after(f.cleanup);
  const r = f.make('install');
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /'code' CLI not found on PATH/);
});

test('make install with node/npm builds the .vsix before installing it', (t) => {
  const f = fixture({ stubs: ['node', 'npm', 'code'] });
  t.after(f.cleanup);
  const r = f.make('-n', 'install');
  assert.equal(r.status, 0, r.stderr);
  const build = r.stdout.indexOf('npm run package');
  const install = r.stdout.indexOf(`code --install-extension ${VSIX}`);
  assert.ok(build >= 0, r.stdout);
  assert.ok(install > build, r.stdout);
  assert.deepEqual(f.calls(), []);
});
