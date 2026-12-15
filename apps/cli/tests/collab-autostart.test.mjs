import assert from 'node:assert/strict';
import fs, { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { loginEntry, manageLoginEntry } from '../dist/collab-autostart.js';

function isolated(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'tsp-login-'));
  const home = path.join(root, 'test & worker'), profile = path.join(root, 'mock profile');
  mkdirSync(home);
  mkdirSync(profile);
  t.after(() => {
    assert.equal(path.dirname(root), path.resolve(tmpdir()));
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  return { root, home, profile, config: profile, node: process.execPath, entry: path.join(root, 'bin dir', 'tspd.js') };
}

test('login startup is opt-in, per-profile, inspectable and does not override unrelated files', async t => {
  const context = isolated(t);
  const plan = loginEntry(process.platform, context);
  assert.ok(plan.file.startsWith(context.root + path.sep));
  assert.equal((await manageLoginEntry(plan, 'status')).enabled, false);
  assert.equal(existsSync(plan.file), false);
  assert.equal((await manageLoginEntry(plan, 'enable')).enabled, true);
  const installed = readFileSync(plan.file);
  assert.ok(installed.length > 20);
  assert.equal((await manageLoginEntry(plan, 'enable')).changed, false);
  assert.deepEqual(readFileSync(plan.file), installed);
  assert.equal((await manageLoginEntry(plan, 'disable')).enabled, false);
  assert.equal(existsSync(plan.file), false);
  assert.equal((await manageLoginEntry(plan, 'disable')).changed, false);
  writeFileSync(plan.file, 'other program');
  for (const action of ['enable', 'disable']) await assert.rejects(manageLoginEntry(plan, action), { code: 'service_autostart_conflict' });
  assert.equal(readFileSync(plan.file, 'utf8'), 'other program');
});

test('a failed ownership receipt leaves no unmanageable login startup entry', async t => {
  const context = isolated(t);
  const plan = loginEntry('linux', context);
  mkdirSync(plan.receipt, { recursive: true });
  await assert.rejects(manageLoginEntry(plan, 'enable'));
  assert.equal(existsSync(plan.file), false);
});

for (const edited of [false, true]) test('a locked Windows shortcut is retried without overwriting an intervening edit = ' + edited, async t => {
  const context = isolated(t);
  // Use inert text and a private directory so every OS can exercise the file-lock race.
  const plan = { ...loginEntry('linux', context), file: path.join(context.root, 'test.lnk') };
  const rename = fs.renameSync;
  let attempts = 0;
  const mock = t.mock.method(fs, 'renameSync', (source, target) => {
    if (target === plan.file && ++attempts === 1) {
      if (edited) writeFileSync(target, 'other program');
      throw Object.assign(new Error('fixture lock'), { code: 'EBUSY' });
    }
    return rename(source, target);
  });
  syncBuiltinESMExports();
  try {
    if (edited) {
      await assert.rejects(manageLoginEntry(plan, 'enable'), { code: 'service_autostart_conflict' });
      assert.equal(readFileSync(plan.file, 'utf8'), 'other program');
      assert.equal(existsSync(plan.receipt), false);
    } else {
      assert.equal((await manageLoginEntry(plan, 'enable')).enabled, true);
      assert.equal(attempts, 2);
      assert.equal((await manageLoginEntry(plan, 'disable')).enabled, false);
    }
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
});

test('login entries carry an explicit home, escape user directories and never embed an account session', t => {
  const context = isolated(t);
  const mac = loginEntry('darwin', context);
  assert.match(mac.content, /<key>RunAtLoad<\/key><true\/>/);
  assert.match(mac.content, /test &amp; worker/);
  assert.match(mac.content, /<string>--home<\/string>/);
  const desktop = loginEntry('linux', { ...context, home: context.home + ' $a %F "b"' });
  assert.match(desktop.content, /Terminal=false/);
  assert.match(desktop.content, /%%F/);
  assert.ok(desktop.content.includes('\\\\$a'));
  const second = loginEntry('linux', { ...context, home: context.home + '2' });
  assert.notEqual(second.file, desktop.file);
  for (const content of [mac.content, desktop.content]) {
    assert.match(content, /collab/);
    assert.doesNotMatch(content, /auth\.json|device_token|TSP_AGENT|fixture-device/);
  }
  assert.throws(() => loginEntry('linux', { ...context, home: context.home + '\nExec=bad' }), { code: 'service_autostart_invalid' });
});
