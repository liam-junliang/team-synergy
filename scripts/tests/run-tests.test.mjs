import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { expandTestFiles } from '../test-file-arguments.mjs';

function fixture(t) {
  const parent = realpathSync(tmpdir());
  const directory = mkdtempSync(path.join(parent, 'tsp-test-args-'));
  t.after(() => {
    assert.equal(path.dirname(realpathSync(directory)), parent);
    rmSync(directory, { recursive: true, force: true });
  });
  const file = name => path.join(directory, name);
  for (const name of ['beta.test.mjs', 'a2a.test.mjs', 'a2a-inbox.test.mjs', 'a2a.mjs', 'a[2]a.test.mjs']) {
    writeFileSync(file(name), '');
  }
  mkdirSync(file('a2a-folder.test.mjs'));
  return file;
}

test('a test file prefix is literal, may match the whole stem and keeps sorted results in argument order', t => {
  const file = fixture(t);
  const args = ['--test', '--test-name-pattern=a2a*.test.mjs', file('beta.test.mjs')];
  assert.deepEqual(expandTestFiles([...args, file('a2a*.test.mjs'), file('a[2]*.test.mjs')]), [
    ...args, file('a2a-inbox.test.mjs'), file('a2a.test.mjs'), file('a[2]a.test.mjs'),
  ]);
});

test('plain *.test.mjs retains the sorted file suite and leaves other path arguments alone', t => {
  const file = fixture(t);
  assert.deepEqual(expandTestFiles([file('*.test.mjs'), file('*.bench.mjs')]), [
    file('a2a-inbox.test.mjs'), file('a2a.test.mjs'), file('a[2]a.test.mjs'), file('beta.test.mjs'), file('*.bench.mjs'),
  ]);
});

test('a missing prefix or directory cannot silently select all tests or drop one requested group', t => {
  const file = fixture(t);
  for (const value of ['unknown*.test.mjs', 'a2a.test*.test.mjs', 'missing/*.test.mjs']) {
    assert.throws(() => expandTestFiles([file('beta.test.mjs'), file(value)]), /No test files matched/);
  }
  assert.throws(() => expandTestFiles([file('a*a*.test.mjs')]), /Unsupported test file pattern/);
});
