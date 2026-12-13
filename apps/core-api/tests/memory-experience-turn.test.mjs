import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { createMemoryExperienceUseCases, createMemoryProjectManagementUseCases, createMemoryReadTurnUseCases, createMemorySliceUseCases, createTestingUseCases } from '@team-synergy/application';
import { sql } from 'drizzle-orm';
import { withIntegrityFixture } from '../../../scripts/orphan-fixture.mjs';
import { enqueueMemoryCapture, processNextMemoryCapture, readMemoryCapture } from '../dist/memory-capture-queue.js';
import { buildServer } from '../dist/server.js';

const database = process.env.TSP_TEST_DATABASE_URL;
const conditions = { system: '结算服务', version: 'v3.2', symptom: '结算等待超时' };
const action = '检查连接池指标';
const observation = '连接等待时间恢复正常';

async function setup(db) {
  const one = (query, values) => db.$client.query(query, values).then(result => result.rows[0]);
  const project = await one("select code from projects where name='Fixture A'");
  await one("update projects set experience_recall_enabled=true where code=$1", [project.code]);
  const user = await one("select id,code from users where account='integrity.fixture'");
  const task = await one("select code from tasks where title='Fixture task'");
  const actor = { principalCode: user.code, projectCode: project.code };
  const testing = createTestingUseCases(db);
  const definition = await testing.createCase({ ...actor, input: { title: conditions.symptom, steps: [{ action, expected: observation }] } });
  assert.equal(definition.ok, true);
  const execution = await testing.createExecution({ ...actor, input: { title: '连接池验证', environment: conditions.system,
    tested_version: conditions.version, task_code: task.code, results: [{ case_code: definition.data.code,
      case_revision: definition.data.current_revision, result: 'pass', actual_result: observation }] } });
  assert.equal(execution.ok, true);
  const source = execution.data.results[0].result_code;
  return { actor, one, user, source, definition: definition.data };
}

test('hook and queue derive a private attributable clue once, including replay and withdrawal', { skip: !database }, async () =>
  withIntegrityFixture(database, 'captureexperience', async db => {
    const { actor, source, one } = await setup(db);
    const memory = createMemorySliceUseCases(db);
    const experiences = createMemoryExperienceUseCases(db);
    const insufficient = '我建议' + action + '，测试 ' + source + '。';
    await memory.capture({ ...actor, sessionId: 'hook', eventId: 'unconfirmed', sourceText: insufficient, parts: [{ kind: 'discussion', text: insufficient }] });
    assert.deepEqual(await experiences.list({ ...actor, scope: 'personal' }), []);
    const text = '实测记录 ' + source + '：' + action + ' → ' + observation;
    const event = { ...actor, sessionId: 'hook', eventId: 'queue', sourceText: text };
    const job = await enqueueMemoryCapture(db, event);
    assert.equal((await processNextMemoryCapture(db)).status, 'completed');
    assert.equal((await enqueueMemoryCapture(db, event)).captureCode, job.captureCode);
    const [clue] = await experiences.search({ ...actor, scope: 'personal', conditions });
    assert.equal(clue.state, 'clue');
    assert.equal(clue.independentCount, 1);
    assert.equal(clue.evidence[0].source, source);
    const completed = await readMemoryCapture(db, actor, job.captureCode);
    assert.deepEqual(completed.result.items, []);
    assert.equal(completed.result.experience.source, clue.source);
    const governance = createMemoryProjectManagementUseCases(db);
    await governance.setExperienceRecall(actor, false);
    const syncInput = { ...event, eventId: 'sync', parts: [{ kind: 'test_observation', text }] };
    const paused = { experience: clue.experience, source: clue.source, revision: clue.revision, recallPaused: true };
    assert.deepEqual((await memory.capture(syncInput)).experience, paused);
    assert.deepEqual((await memory.capture(syncInput)).experience, paused);
    assert.deepEqual((await readMemoryCapture(db, actor, job.captureCode)).result.experience, paused);
    const peer = await one("insert into users(account,display_name,created_at) values('experience.capture.peer','Peer',now()) returning id,code");
    const project = await one('select id from projects where code=$1', [actor.projectCode]);
    await one("insert into members(project_id,principal_id,role,display_name,created_at) values($1,$2,'member','Peer',now())", [project.id, peer.id]);
    await assert.rejects(readMemoryCapture(db, { ...actor, principalCode: peer.code }, job.captureCode), { code: 'memory_capture_not_found' });
    await governance.setExperienceRecall(actor, true);
    assert.deepEqual((await memory.capture(syncInput)).experience, completed.result.experience);
    assert.deepEqual((await readMemoryCapture(db, actor, job.captureCode)).result.experience, completed.result.experience);
    assert.deepEqual(await experiences.list({ ...actor, scope: 'project' }), []);
    assert.equal((await experiences.list({ ...actor, scope: 'personal' })).length, 1);
    await experiences.manage({ ...actor, scope: 'personal', operation: 'withdraw', experience: clue.experience,
      expectedRevision: 1, eventId: 'withdraw', reason: '本人撤回' });
    await governance.setExperienceRecall(actor, false);
    await assert.rejects(memory.capture({ ...event, eventId: 'again', parts: [{ kind: 'test_observation', text }] }), { code: 'memory_no_material' });
    assert.equal((await readMemoryCapture(db, actor, job.captureCode)).result.experience, undefined);
    assert.deepEqual(await experiences.search({ ...actor, scope: 'personal', conditions }), []);
  }));

test('a paused capture receipt drops a superseded native test result', { skip: !database }, async () =>
  withIntegrityFixture(database, 'pausedcaptureoriginal', async db => {
    const { actor, source, definition } = await setup(db);
    const memory = createMemorySliceUseCases(db);
    const text = '实测记录 ' + source + '：' + action + ' → ' + observation;
    const event = { ...actor, sessionId: 'hook', eventId: 'native-source', sourceText: text };
    const job = await enqueueMemoryCapture(db, event);
    assert.equal((await processNextMemoryCapture(db)).status, 'completed');
    await createMemoryProjectManagementUseCases(db).setExperienceRecall(actor, false);
    assert.equal((await readMemoryCapture(db, actor, job.captureCode)).result.experience.recallPaused, true);
    const changed = await createTestingUseCases(db).reviseCase({ code: definition.code, principalCode: actor.principalCode,
      input: { base_revision: definition.current_revision, title: '新测试条件', change_summary: '原测试条件已过期' } });
    assert.equal(changed.ok, true);
    assert.equal((await memory.replay(event)).experience, undefined);
    assert.equal((await readMemoryCapture(db, actor, job.captureCode)).result.experience, undefined);
  }));

test('the same authenticated turn can read, write twice, and reject a third mutation atomically', { skip: !database }, async () =>
  withIntegrityFixture(database, 'experiencebudget', async db => {
    const { actor, source, user, one } = await setup(db);
    const token = 'experience-turn-' + user.code;
    await one("insert into devices(principal_id,device_name,credential_hash,created_at) values($1,'test',$2,'t0')",
      [user.id, createHash('sha256').update(token).digest('hex')]);
    const prev = process.env.TSP_MEMORY_ENABLED;
    process.env.TSP_MEMORY_ENABLED = '1';
    const app = await buildServer({ db, logger: false });
    const post = async (path, payload) => {
      const response = await app.inject({ method: 'POST', url: '/projects/' + actor.projectCode + '/memory/' + path,
        headers: { authorization: 'Bearer ' + token }, payload });
      assert.equal(response.statusCode, 200, response.body);
      return response.json().data;
    };
    try {
      const scope = 'project';
      const evidence = [{ kind: 'test_result', source, quote: observation }];
      const draft = { scope, conditions, evidence, observation, recommendation: action, eventId: 'propose' };
      const goal = 'diagnosis';
      const first = await post('read-turn', { goal, action: { kind: 'brief', scope } });
      const proposed = await post('experiences/propose', { ...draft, turn: { goal, receipt: first.receipt } });
      const clue = proposed.evidence[0].data;
      assert.equal(clue.state, 'clue');
      assert.equal(proposed.remaining.writes, 1);
      assert.equal((await post('experiences/propose', { ...draft, turn: { goal, receipt: first.receipt } })).status, 'duplicate');
      const read = await post('read-turn', { goal, receipt: proposed.receipt, action: { kind: 'source', scope, source: clue.source } });
      assert.deepEqual(read.expanded, [clue.source]);
      assert.equal(read.evidence[0].kind, 'clue');
      const release = await post('read-turn', { goal: 'release', action: { kind: 'experiences', conditions, scope } });
      assert.deepEqual(release.evidence, []);
      const graph = { kind: 'wiki_graph', sourceCitation: clue.source, includeHierarchy: true };
      const diagnosticGraph = await post('read-turn', { goal, action: graph });
      assert.ok(diagnosticGraph.evidence.some(row => row.kind === 'clue' && row.source === clue.source));
      const releaseGraph = await post('read-turn', { goal: 'release', action: graph });
      assert.deepEqual(releaseGraph.evidence, [], 'a clue excluded from release evidence cannot be reintroduced as a graph seed or neighbor');
      const hierarchy = await post('read-turn', { goal: 'release', action: { ...graph,
        sourceCitation: undefined, nodeKey: 'root:project:' + actor.projectCode } });
      assert.ok(hierarchy.evidence.some(row => row.data.state === 'structure'));
      assert.ok(!JSON.stringify(hierarchy.evidence).includes(clue.experience), 'remaining edges must not point at ineligible evidence');
      const outcome = await post('experiences/outcome', { scope, experience: clue.experience, expectedRevision: clue.revision,
        eventId: 'outcome', outcome: 'support', observation, evidence, turn: { goal, receipt: read.receipt } });
      assert.equal(outcome.remaining.writes, 0);
      const rejected = await post('experiences/propose', { ...draft, eventId: 'over-budget', turn: { goal, receipt: outcome.receipt } });
      assert.equal(rejected.status, 'budget_exhausted');
      assert.equal(Number((await one('select count(*) from memory_experience_events')).count), 2);
      assert.equal(Number((await one('select count(*) from memory_experience_revisions')).count), 1);
      const current = await post('read-turn', { goal, action: { kind: 'source', scope, source: clue.source } });
      await post('experiences/manage', { scope, experience: clue.experience, expectedRevision: 1, eventId: 'drop',
        reason: '原观察待复核', operation: 'withdraw' });
      const finish = await post('read-turn', { goal, receipt: current.receipt, action: { kind: 'finish', reason: 'clarify' } });
      assert.deepEqual(finish.expanded, []);
      assert.ok(finish.gaps.some(gap => gap.includes('不再可读')));
    } finally {
      await app.close();
      if (prev === undefined) delete process.env.TSP_MEMORY_ENABLED; else process.env.TSP_MEMORY_ENABLED = prev;
    }
  }));

test('an experience mutation that runs beyond the deadline rolls back with its event', { skip: !database }, async () =>
  withIntegrityFixture(database, 'experienceexpiry', async db => {
    const { actor, source, one } = await setup(db);
    const identity = { ...actor, binding: 'test:expiry', allowPersonal: false };
    const turns = createMemoryReadTurnUseCases(db);
    const goal = 'diagnosis', scope = 'project';
    const first = await turns.step({ ...identity, input: { goal, action: { kind: 'brief', scope } } }, async () => []);
    await one("update memory_read_turns set expires_at=clock_timestamp()+interval '2 seconds'");
    let invoked = false;
    const result = await turns.write({ ...identity, input: { goal, receipt: first.receipt }, scope, operation: 'propose' }, async tx => {
      invoked = true;
      const clue = await createMemoryExperienceUseCases(tx).propose({ ...actor, scope, eventId: 'timed-out', conditions,
        observation, recommendation: action, evidence: [{ kind: 'test_result', source, quote: observation }] });
      await tx.execute(sql`select pg_sleep(2)`);
      return clue;
    });
    assert.equal(invoked, true);
    assert.equal(result.status, 'budget_exhausted');
    assert.equal(result.remaining.writes, 0);
    assert.equal(Number((await one('select count(*) from memory_experience_events')).count), 0);
    assert.equal(Number((await one('select count(*) from memory_experiences')).count), 0);
  }));
