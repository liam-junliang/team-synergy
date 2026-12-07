import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openDb, closeDb } from '@team-synergy/persistence';
import { withIntegrityFixture } from '../../../scripts/orphan-fixture.mjs';
import { createMemoryReadTurnUseCases } from '../dist/index.js';

const database = process.env.TSP_TEST_DATABASE_URL;
const source = '0123456789ABCDEFGHJK';
const secondSource = '1123456789ABCDEFGHJK';
const search = (query, extra = {}) => ({ kind: 'search', scope: 'project', query, ...extra });
const discussion = (text, extra = {}) => ({ source, scope: 'project', state: 'discussed', text, ...extra });

async function fixture(db) {
  const q = (text, values = []) => db.$client.query(text, values).then(result => result.rows[0]);
  const project = await q("select id,code from projects where name='Fixture A'");
  const otherProject = await q("select id,code from projects where name='Fixture B'");
  const owner = await q("select id,code from users where account='integrity.fixture'");
  const command = { projectCode: project.code, principalCode: owner.code, binding: 'fixture:device:1', allowPersonal: true };
  const input = (action, receipt, extra = {}) => ({ goal: 'diagnosis', action, ...(receipt === undefined ? {} : { receipt }), ...extra });
  return { q, project, otherProject, command, input, cases: createMemoryReadTurnUseCases(db) };
}

test('independent PostgreSQL clients serialize consumption of one receipt and keep only bounded metadata', { skip: !database }, async () =>
  withIntegrityFixture(database, 'memoryturnrace', async (db, url) => {
    const { q, command, input, cases } = await fixture(db);
    const otherDb = await openDb({ databaseUrl: url, migrate: false });
    try {
      let reads = 0;
      const secretQuery = 'UNSAVED-HOST-QUERY';
      const secretBody = 'UNSAVED-EVIDENCE-BODY';
      const execute = async () => { reads++; return [discussion(secretBody)]; };
      const first = await cases.step({ ...command, input: input(search(secretQuery), undefined, { gap: '核对当前版本' }) }, execute);
      assert.equal(first.status, 'continue');
      assert.equal(first.remaining.calls, 7);
      assert.deepEqual(first.actions, ['search:project']);
      assert.deepEqual(first.gaps, ['核对当前版本']);
      const duplicate = await createMemoryReadTurnUseCases(otherDb).step({ ...command, input: input(search(' unsaved-host-query '), first.receipt) }, execute);
      assert.equal(duplicate.status, 'duplicate');
      assert.equal(duplicate.remaining.calls, 7);
      assert.equal(reads, 1);

      const [left, right] = await Promise.all([
        cases.step({ ...command, input: input(search('lane A'), first.receipt) }, execute),
        createMemoryReadTurnUseCases(otherDb).step({ ...command, input: input(search('lane B'), first.receipt) }, execute),
      ]);
      assert.equal(reads, 2, 'only one of the two concurrent calls can read');
      assert.equal(left.remaining.calls, 6);
      assert.equal(right.remaining.calls, 6);
      const winner = [left, right].find(result => result.receipt !== first.receipt);
      const loser = [left, right].find(result => result.receipt === first.receipt);
      assert.ok(winner && loser);
      assert.equal(loser.status, 'duplicate');
      assert.deepEqual(loser.evidence, []);
      assert.deepEqual(loser.actions, []);
      assert.ok(!loser.gaps.includes('核对当前版本'));
      assert.ok(!JSON.stringify(loser).includes(winner.receipt));
      const stored = JSON.stringify(await q('select * from memory_read_turns'));
      for (const value of [secretQuery, secretBody, command.binding, first.receipt, winner.receipt]) assert.ok(!stored.includes(value));

      const finished = await cases.step({ ...command, input: input({ kind: 'finish', reason: 'sufficient' }, winner.receipt) }, execute);
      assert.equal(finished.status, 'finished');
      assert.deepEqual(finished.evidence, []);
      assert.equal((await cases.step({ ...command, input: input(search('after finish'), finished.receipt) }, execute)).status, 'finished');
      assert.equal(reads, 2);
    } finally {
      await closeDb(otherDb);
    }
  }));

test('transport, account, project, purpose and current access all restrict receipt reuse', { skip: !database }, async () =>
  withIntegrityFixture(database, 'memoryturnscope', async db => {
    const { q, project, otherProject, command, input, cases } = await fixture(db);
    const member = await q("insert into users(account,display_name,created_at) values('turn.member','Member',now()) returning id,code");
    await q("insert into members(project_id,principal_id,role,display_name,created_at) values($1,$2,'viewer','Member',now())", [project.id, member.id]);
    const viewer = { ...command, principalCode: member.code };
    const response = await cases.step({ ...viewer, input: input(search('my project')) }, async () => [discussion('fact')]);
    const failRead = async () => assert.fail('unbound or revoked turn must never perform an evidence read');
    for (const [context, goal] of [
      [{ ...viewer, binding: 'other session' }, 'diagnosis'],
      [{ ...viewer, allowPersonal: false }, 'diagnosis'],
      [command, 'diagnosis'],
      [{ ...viewer, projectCode: otherProject.code }, 'diagnosis'],
      [viewer, 'release'],
    ]) {
      await assert.rejects(cases.step({ ...context, input: input(search('continue'), response.receipt, { goal }) }, failRead), { code: 'memory_read_turn_invalid' });
    }
    await assert.rejects(cases.step({ ...viewer, allowPersonal: false, input: input(search('preference', { scope: 'personal' })) }, failRead), { code: 'memory_read_turn_invalid' });
    const privateResponse = await cases.step({ ...viewer, input: input(search('preference', { scope: 'personal' }), response.receipt) }, async () => [
      { source: secondSource, scope: 'personal', state: 'preference', text: 'private preference' },
    ]);
    assert.equal(privateResponse.evidence[0].kind, 'preference');
    await q('delete from members where project_id=$1 and principal_id=$2', [project.id, member.id]);
    await assert.rejects(cases.step({ ...viewer, input: input(search('after revoke'), privateResponse.receipt) }, failRead), { code: 'memory_read_turn_invalid' });
  }));

test('read budgets return usable deferred locators and distinguish material pages and content versions', { skip: !database }, async () =>
  withIntegrityFixture(database, 'memoryturnpages', async db => {
    const { command, input, cases } = await fixture(db);
    const goal = 'release';
    const long = 'long evidence '.repeat(200);
    const first = await cases.step({ ...command, input: input(search('status', { budgetChars: 800 }), undefined, { goal }) }, async () => [
      discussion(long), discussion('short observation', { source: secondSource, state: 'confirmed' }),
    ]);
    assert.deepEqual(first.evidence.map(row => row.kind), ['deferred', 'confirmed']);
    assert.deepEqual(first.evidence[0].data.lookup, { kind: 'source', scope: 'project', source });
    assert.match(first.evidence[1].data.usage, /发布记录/u);
    assert.ok(!JSON.stringify(first).includes(long));
    const charged = first.evidence.reduce((sum, row) => sum + JSON.stringify(row).length, 0);
    assert.ok(charged <= 800);
    assert.equal(first.remaining.chars, 8000 - charged);

    const page = (receipt, offset, text, revision) => cases.step({ ...command,
      input: input({ kind: 'material', source, offset, limit: 20 }, receipt, { goal }),
    }, async () => [{ source, sourceKind: 'project_material', state: 'documented', text, version: { revision } }]);
    const one = await page(first.receipt, 0, 'same page', 1);
    assert.deepEqual(one.expanded, [source]);
    assert.equal(one.evidence[0].kind, 'documented');
    const two = await page(one.receipt, 20, 'same page', 1);
    assert.equal(two.evidence[0].data.text, 'same page');
    const repeated = await page(two.receipt, 20, 'same page', 1);
    assert.equal(repeated.status, 'duplicate');
    assert.equal(repeated.remaining.chars, two.remaining.chars);
    const changed = await page(repeated.receipt, 20, 'same page', 2);
    assert.equal(changed.evidence[0].data.version.revision, 2);

    const clarified = await cases.step({ ...command, input: input({ kind: 'finish', reason: 'clarify' }, changed.receipt, { goal, gap: '缺少发布批次' }) }, async () => assert.fail());
    assert.equal(clarified.status, 'clarify');
    assert.ok(clarified.gaps.includes('缺少发布批次'));
    assert.deepEqual(clarified.evidence, []);

    const lower = await cases.step({ ...command, input: input(search(source.toLowerCase())) }, async () => []);
    const exact = await cases.step({ ...command, input: input(search(source), lower.receipt) }, async () => [discussion('exact code match')]);
    assert.equal(exact.evidence[0].source, source);
  }));

test('action exhaustion and fixed expiry stop execution and old rows are cleaned', { skip: !database }, async () =>
  withIntegrityFixture(database, 'memoryturnexpiry', async db => {
    const { q, command, input, cases } = await fixture(db);
    let receipt;
    for (let i = 0; i < 8; i++) {
      const result = await cases.step({ ...command, input: input(search(`one query ${i}`), receipt) }, async () => []);
      receipt = result.receipt;
      assert.equal(result.remaining.calls, 7 - i);
      assert.equal(result.status, i === 7 ? 'budget_exhausted' : 'continue');
      assert.ok(result.gaps.length > 0);
    }
    const failRead = async () => assert.fail('terminal turn must not execute');
    assert.equal((await cases.step({ ...command, input: input(search('ninth'), receipt) }, failRead)).status, 'budget_exhausted');
    const next = await cases.step({ ...command, input: input(search('new turn')) }, async () => []);
    await q("update memory_read_turns set expires_at=now()-interval '1 second'");
    const expired = await cases.step({ ...command, input: input(search('expired'), next.receipt) }, failRead);
    assert.deepEqual([expired.status, expired.remaining.calls, expired.remaining.chars], ['budget_exhausted', 0, 0]);
    await q("update memory_read_turns set expires_at=now()-interval '11 minutes'");
    await cases.step({ ...command, input: input(search('another turn')) }, async () => []);
    assert.equal((await q('select count(*)::int as n from memory_read_turns')).n, 1);
    await assert.rejects(cases.step({ ...command, input: input(search('deleted receipt'), next.receipt) }, failRead), { code: 'memory_read_turn_invalid' });
  }));
