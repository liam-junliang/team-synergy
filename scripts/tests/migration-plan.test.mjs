import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repository = fileURLToPath(new URL('../../', import.meta.url));
const planner = path.join(repository, 'deploy/containers/plan-migrations.py');
const packaged = path.join(repository, 'packages/persistence/drizzle');
const python = process.platform === 'win32' ? 'python' : 'python3';
const journalPath = dir => path.join(dir, 'meta/_journal.json');
const readJournal = dir => JSON.parse(readFileSync(journalPath(dir), 'utf8'));
const saveJournal = (dir, journal) => writeFileSync(journalPath(dir), JSON.stringify(journal));
const ledgerEntry = (dir, { tag, when }) => ({
  tag, when, hash: createHash('sha256').update(readFileSync(path.join(dir, tag + '.sql'))).digest('hex'),
});
const ledgerRows = dir => readJournal(dir).entries.map(entry => ledgerEntry(dir, entry))
  .map(({ hash, when }) => hash + '|' + when);

function prepare(t) {
  const parent = realpathSync(tmpdir());
  const directory = mkdtempSync(path.join(parent, 'tsp-migration-plan-'));
  assert.equal(path.dirname(realpathSync(directory)), parent);
  t.after(() => rmSync(directory, { recursive: true, force: true }));

  const previous = path.join(directory, 'previous');
  const candidate = path.join(directory, 'candidate');
  const database = path.join(directory, 'ledger.txt');
  cpSync(packaged, previous, { recursive: true });
  cpSync(packaged, candidate, { recursive: true });
  const journal = readJournal(previous);
  const newest = journal.entries.pop();
  saveJournal(previous, journal);
  unlinkSync(path.join(previous, newest.tag + '.sql'));
  const newestCheck = path.join(previous, 'meta', 'deployment-checks', newest.tag + '.sql');
  if (existsSync(newestCheck)) unlinkSync(newestCheck);
  const writeLedger = rows => writeFileSync(database, rows.join('\n') + '\n');
  writeLedger(ledgerRows(previous));
  return { previous, candidate, database, newest, writeLedger };
}

function invoke({ previous, candidate, database, exceptions }) {
  const args = ['-I', planner, previous, candidate, database];
  if (exceptions) args.push('--ledger-exceptions', exceptions);
  const result = spawnSync(python, args, { encoding: 'utf8' });
  assert.ifError(result.error);
  return result;
}

function rejects(input, message) {
  const result = invoke(input);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, message);
}

test('migration plan reports the missing repository migration as an ordered suffix', t => {
  const input = prepare(t);
  const result = invoke(input);
  assert.equal(result.status, 0, result.stderr);
  const plan = JSON.parse(result.stdout);
  assert.equal(plan.appliedCount, readJournal(input.previous).entries.length);
  assert.deepEqual(plan.candidate.slice(0, plan.appliedCount), plan.previous);
  assert.deepEqual(plan.pending, [ledgerEntry(input.candidate, input.newest)]);
});

test('migration plan supports a verified retry and an unchanged release', t => {
  const input = prepare(t);
  input.writeLedger(ledgerRows(input.candidate));
  for (const previous of [input.previous, input.candidate]) {
    const result = invoke({ ...input, previous });
    assert.equal(result.status, 0, result.stderr);
    const plan = JSON.parse(result.stdout);
    assert.equal(plan.appliedCount, plan.candidate.length);
    assert.deepEqual(plan.pending, []);
  }
});

test('migration plan returns multiple additions in journal order and trims the applied prefix', t => {
  const input = prepare(t);
  const journal = readJournal(input.candidate);
  const followup = {
    ...input.newest, idx: journal.entries.length, when: input.newest.when + 1, tag: 'next_migration_fixture',
  };
  journal.entries.push(followup);
  writeFileSync(path.join(input.candidate, followup.tag + '.sql'), 'SELECT 2;\n');
  saveJournal(input.candidate, journal);

  const result = invoke(input);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).pending,
    [input.newest, followup].map(entry => ledgerEntry(input.candidate, entry)));

  input.writeLedger(ledgerRows(input.candidate).slice(0, -1));
  const resumed = invoke(input);
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.deepEqual(JSON.parse(resumed.stdout).pending, [ledgerEntry(input.candidate, followup)]);
});

test('migration plan rejects mismatched, behind, ahead and malformed database ledgers', t => {
  const input = prepare(t);
  const rows = ledgerRows(input.previous);
  input.writeLedger(['0'.repeat(64) + rows[0].slice(64), ...rows.slice(1)]);
  rejects(input, /ledger row 1 disagrees/);
  input.writeLedger(rows.slice(0, -1));
  rejects(input, /ledger is behind/);
  input.writeLedger([...ledgerRows(input.candidate), rows[0]]);
  rejects(input, /ledger is ahead/);
  input.writeLedger([...rows, 'unexpected footer']);
  rejects(input, /Invalid database ledger row/);
});

test('migration plan accepts an explicitly attested ledger hash only at its exact historical entry', t => {
  const input = prepare(t);
  const previousEntry = ledgerEntry(input.previous, readJournal(input.previous).entries[0]);
  const attested = { ...previousEntry, ledgerHash: '0'.repeat(64) };
  const rows = ledgerRows(input.previous);
  input.writeLedger([attested.ledgerHash + '|' + attested.when, ...rows.slice(1)]);
  rejects(input, /ledger row 1 disagrees/);

  const exceptions = path.join(path.dirname(input.database), 'ledger-exceptions.json');
  writeFileSync(exceptions, JSON.stringify([attested]));
  const trusted = { ...input, exceptions };
  const result = invoke(trusted);
  assert.equal(result.status, 0, result.stderr);
  const plan = JSON.parse(result.stdout);
  assert.deepEqual(plan.previous[0], attested);
  assert.deepEqual(plan.candidate[0], attested);
  assert.deepEqual(plan.pending, [ledgerEntry(input.candidate, input.newest)]);

  input.writeLedger([attested.ledgerHash + '|' + attested.when, ...rows.slice(1, -1), rows[0]]);
  rejects(trusted, /ledger row \d+ disagrees/);
});

test('migration plan rejects extra fields, stale attestations, duplicates and exceptions for new migrations', t => {
  const input = prepare(t);
  const previousEntry = ledgerEntry(input.previous, readJournal(input.previous).entries[0]);
  const attested = { ...previousEntry, ledgerHash: '0'.repeat(64) };
  const exceptions = path.join(path.dirname(input.database), 'ledger-exceptions.json');
  const trusted = { ...input, exceptions };
  for (const [contents, expected] of [
    [[{ ...attested, extra: true }], /Invalid ledger exception fields/],
    [[{ ...attested, hash: '1'.repeat(64) }], /does not match the packaged migration/],
    [[{ ...attested, when: attested.when + 1 }], /does not match the packaged migration/],
    [[{ ...attested, ledgerHash: attested.hash }], /does not match the packaged migration/],
    [[attested, attested], /unique migration in the running history/],
    [[{ ...ledgerEntry(input.candidate, input.newest), ledgerHash: attested.ledgerHash }], /running history/],
  ]) {
    writeFileSync(exceptions, JSON.stringify(contents));
    rejects(trusted, expected);
  }
});

test('migration plan rejects changes to historical SQL and journal metadata', t => {
  const input = prepare(t);
  const journal = readJournal(input.candidate);
  const historical = journal.entries[0];
  const oldSql = path.join(input.candidate, historical.tag + '.sql');
  const original = readFileSync(oldSql);
  writeFileSync(oldSql, Buffer.concat([original, Buffer.from('\n-- history drift\n')]));
  rejects(input, /Candidate changed or removed/);
  writeFileSync(oldSql, original);
  historical.breakpoints = !historical.breakpoints;
  saveJournal(input.candidate, journal);
  rejects(input, /Candidate changed or removed/);
});

test('migration plan rejects orphan SQL files, malformed journal indexes and timestamp or tag order', t => {
  const input = prepare(t);
  const orphan = path.join(input.candidate, 'extra.sql');
  writeFileSync(orphan, 'SELECT 1;\n');
  rejects(input, /Packaged SQL files do not match/);
  unlinkSync(orphan);
  for (const [changes, expected] of [
    [{ tag: readJournal(input.previous).entries.at(-1).tag }, /duplicate migration tag/],
    [{ when: readJournal(input.previous).entries.at(-1).when }, /unordered migration timestamp/],
    [{ idx: 0 }, /Invalid journal index/],
    [{ tag: '../outside' }, /Invalid or duplicate migration tag/],
  ]) {
    const journal = readJournal(input.previous);
    journal.entries.push({ ...input.newest, ...changes });
    saveJournal(input.candidate, journal);
    rejects(input, expected);
  }
});

test('migration plan rejects a SQL symlink even when it has the expected bytes', {
  skip: process.platform === 'win32' && 'Windows symlink creation requires elevated privileges or Developer Mode',
}, t => {
  const input = prepare(t);
  const first = readJournal(input.previous).entries[0].tag + '.sql';
  const candidateFile = path.join(input.candidate, first);
  unlinkSync(candidateFile);
  symlinkSync(path.join(input.previous, first), candidateFile, 'file');
  rejects(input, /Expected a real migration SQL file/);
});
