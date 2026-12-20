import './test-env.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ff = fileURLToPath(new URL('../cli/ff.mjs', import.meta.url));
const run = (...args) => spawnSync(process.execPath, [ff, ...args], { encoding: 'utf8' });

test('version prints the package version', () => {
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));
  const result = run('version');
  assert.equal(result.status, 0);
  assert.equal(result.stdout.trim(), version);
});

test('both bin launchers start the package entry point', () => {
  const { bin } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));
  const entry = bin.ff.replaceAll('/', '\\');
  const cmd = readFileSync(new URL('../bin/ff.cmd', import.meta.url), 'utf8');
  // A control character here means an escape such as \f was written into the path.
  assert.doesNotMatch(cmd, /[\u0000-\u0009\u000b\u000c\u000e-\u001f]/u);
  assert.equal(cmd, `@node "%~dp0..\\${entry}" %*\r\n`);
  const sh = readFileSync(new URL('../bin/ff', import.meta.url), 'utf8');
  assert.match(sh, new RegExp(`"\\$\\(dirname "\\$0"\\)/\\.\\./${bin.ff.replaceAll('.', '\\.')}"`, 'u'));
  if (process.platform === 'win32') {
    const result = spawnSync(fileURLToPath(new URL('../bin/ff.cmd', import.meta.url)), ['version'],
      { encoding: 'utf8', shell: true });
    assert.equal(result.status, 0, result.stderr);
  }
});

test('an unknown command explains usage', () => {
  const result = run('nope');
  assert.equal(result.status, 2);
  assert.match(result.stderr, /usage: ff/);
});
