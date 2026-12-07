import assert from 'node:assert/strict';
import { test } from 'node:test';
import { closeDb, openDb } from '@team-synergy/persistence';
import { withIntegrityFixture } from '../../../scripts/orphan-fixture.mjs';
import { createMemoryExperienceUseCases, createMemorySliceUseCases, createProjectDocumentUseCases, createTestingUseCases } from '../dist/index.js';

const database = process.env.TSP_TEST_DATABASE_URL;
const conditions = { system: 'Checkout API', version: 'build-42', symptom: 'Retry times out' };
const recommendation = 'Increase the callback timeout';
const observation = `${conditions.system}: ${conditions.symptom}. ${recommendation}.`;

function unwrap(result) {
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.data;
}

async function fixture(db) {
  const q = async (text, values = []) => (await db.$client.query(text, values)).rows[0];
  const project = await q("select id,code from projects where name='Fixture A'");
  const otherProject = await q("select id,code from projects where name='Fixture B'");
  const owner = await q("select id,code from users where account='integrity.fixture'");
  const firstTask = await q("select code,feature_id from tasks where title='Fixture task'");
  const ownerActor = { principalCode: owner.code, projectCode: project.code };
  const testing = createTestingUseCases(db);
  async function makeTask(title) {
    return (await q("insert into tasks(feature_id,title,profile,acceptance,base_snapshot,created_at) values($1,$2,'builder','[]',0,now()) returning code",
      [firstTask.feature_id, title])).code;
  }
  async function source({ task = firstTask.code, result = 'pass', version = conditions.version, actual = observation, age } = {}) {
    const definition = unwrap(await testing.createCase({ ...ownerActor,
      input: { title: observation, steps: [{ action: recommendation, expected: conditions.symptom }] } }));
    const run = unwrap(await testing.createExecution({ ...ownerActor, input: { title: observation, environment: conditions.system,
      tested_version: version, task_code: task, results: [{ case_code: definition.code, case_revision: definition.current_revision,
        result, actual_result: actual }] } }));
    if (age) await q('update test_executions set created_at=$2 where code=$1', [run.code, new Date(Date.now() - age).toISOString()]);
    return { definition, evidence: { kind: 'test_result', source: run.results[0].result_code, quote: actual } };
  }
  async function supersede(definition) {
    return unwrap(await testing.reviseCase({ code: definition.code, principalCode: owner.code,
      input: { base_revision: definition.current_revision, change_summary: 'Replaced procedure', title: 'Current case' } }));
  }
  const memory = createMemoryExperienceUseCases(db);
  const target = (row, extra = {}) => ({ ...ownerActor, scope: 'project', experience: row.experience, ...extra });
  const draft = (evidence, extra = {}) => ({ ...ownerActor, scope: 'project', eventId: 'first', conditions, recommendation,
    observation, evidence: [evidence], ...extra });
  const record = (row, evidence, extra = {}) => ({ ...target(row), eventId: 'record', expectedRevision: row.revision,
    outcome: 'support', observation, evidence: [evidence], ...extra });
  return { q, ownerActor, otherProject, project, firstTask, makeTask, source, supersede, memory, target, draft, record };
}

test('only independent matching project results advance a clue and a concurrent outcome cannot advance twice', { skip: !database }, async () =>
  withIntegrityFixture(database, 'experiencerace', async (db, url) => {
    const f = await fixture(db);
    const invalid = await f.source({ version: 'unrelated-build' });
    await assert.rejects(f.memory.propose(f.draft(invalid.evidence)), { code: 'memory_experience_evidence_invalid' });
    const first = await f.source();
    await assert.rejects(f.memory.propose(f.draft(first.evidence, { conditions: { ...conditions, system: 'heckout' } })),
      { code: 'memory_experience_evidence_invalid' });
    const unlinked = await f.source({ task: null });
    const clue = await f.memory.propose(f.draft(first.evidence));
    assert.equal(clue.state, 'clue');
    assert.equal(clue.independentCount, 1);
    assert.deepEqual(await f.memory.propose(f.draft(first.evidence)), clue);
    await assert.rejects(f.memory.propose(f.draft(first.evidence, { observation: 'different payload' })), { code: 'memory_experience_event_conflict' });
    await assert.rejects(f.memory.propose(f.draft(first.evidence, { eventId: 'fabricated', recommendation: 'Fabricated explanation',
      observation: 'A detail absent from the original evidence' })), { code: 'memory_experience_evidence_invalid' });
    const retriedTask = await f.source();
    const stillClue = await f.memory.record(f.record(clue, retriedTask.evidence, { evidence: [retriedTask.evidence, unlinked.evidence] }));
    assert.equal(stillClue.state, 'clue');
    assert.equal(stillClue.independentCount, 1);
    const second = await f.source({ task: await f.makeTask('Independent reproduction') });
    const parallel = await openDb({ databaseUrl: url, migrate: false });
    try {
      const calls = await Promise.allSettled([
        f.memory.record(f.record(stillClue, second.evidence, { eventId: 'promote-a' })),
        createMemoryExperienceUseCases(parallel).record(f.record(stillClue, second.evidence, { eventId: 'promote-b' })),
      ]);
      const accepted = calls.filter(result => result.status === 'fulfilled');
      assert.equal(accepted.length, 1);
      assert.equal(calls.find(result => result.status === 'rejected').reason.code, 'memory_experience_revision_conflict');
      const verified = accepted[0].value;
      assert.equal(verified.state, 'verified');
      assert.equal(verified.independentCount, 2);
      assert.equal((await f.memory.read(f.target(verified, { experience: verified.source }))).experience, verified.experience);
      assert.equal(await f.memory.read(f.target(clue, { experience: clue.source })), null);
      assert.equal((await f.memory.search({ ...f.ownerActor, conditions: { ...conditions, system: '   CHECKOUT   API  ' }, scope: 'project' })).length, 1);
      assert.deepEqual(await f.memory.search({ ...f.ownerActor, conditions: { ...conditions, version: 'build-43' }, scope: 'project' }), []);
      assert.deepEqual(await f.memory.search({ ...f.ownerActor, projectCode: f.otherProject.code, conditions, scope: 'project' }), []);
    } finally { await closeDb(parallel); }
  }));

test('read revalidates current evidence without writing and reconciliation can persist the safe head', { skip: !database }, async () =>
  withIntegrityFixture(database, 'experienceliveness', async db => {
    const f = await fixture(db);
    const one = await f.source();
    const two = await f.source({ task: await f.makeTask('Independent confirmation'), actual: `${observation} Retain no old result.` });
    const author = await f.q("insert into users(account,display_name,created_at) values('experience.author','Author',now()) returning id,code");
    await f.q("insert into members(project_id,principal_id,role,display_name,created_at) values($1,$2,'member','Author',now())", [f.project.id, author.id]);
    const clue = await f.memory.propose(f.draft(one.evidence, { principalCode: author.code }));
    const verified = await f.memory.record(f.record(clue, two.evidence));
    assert.equal(verified.state, 'verified');
    assert.deepEqual((await f.memory.readCitations({ ...f.ownerActor, sources: [clue.source, verified.source] })).map(row => row.source), [verified.source]);
    await f.supersede(two.definition);
    const safe = await f.memory.read(f.target(verified));
    assert.equal(safe.state, 'clue');
    assert.equal(safe.observation, '');
    assert.deepEqual(safe.evidence.map(item => item.source), [one.evidence.source]);
    assert.equal(await f.memory.read(f.target(verified, { experience: verified.source })), null);
    assert.deepEqual(await f.memory.readCitations({ ...f.ownerActor, sources: [verified.source] }), []);
    assert.equal((await f.q('select count(*)::int as n from memory_experience_revisions')).n, 2);
    await f.q('delete from members where project_id=$1 and principal_id=$2', [f.project.id, author.id]);
    await assert.rejects(f.memory.read(f.target(verified, { principalCode: author.code })), { code: 'project_forbidden' });
    await f.q("update memory_experiences set reconcile_after=now()-interval '1 second' where code=$1", [verified.experience]);
    assert.deepEqual(await f.memory.reconcileNext(), { experience: verified.experience, revision: 3, changed: true });
    const reconciled = await f.memory.read(f.target(verified));
    assert.equal(reconciled.state, 'clue');
    assert.equal(reconciled.revision, 3);
    assert.notEqual(reconciled.source, verified.source);
    const history = await f.memory.history(f.target(verified));
    assert.deepEqual(history.map(row => row.revision), [3, 2, 1]);
    assert.ok(!JSON.stringify(history).includes(two.evidence.source));
    await f.supersede(one.definition);
    assert.equal(await f.memory.read(f.target(verified)), null);
    assert.deepEqual(await f.memory.search({ ...f.ownerActor, conditions, scope: 'project' }), []);
  }));

test('expiry needs fresh independent evidence, counterexamples block reuse and governance is scoped', { skip: !database }, async () =>
  withIntegrityFixture(database, 'experiencegovernance', async db => {
    const f = await fixture(db);
    const first = await f.source();
    const second = await f.source({ task: await f.makeTask('Second confirmation') });
    const clue = await f.memory.propose(f.draft(first.evidence));
    const verified = await f.memory.record(f.record(clue, second.evidence));
    await f.q("update memory_experience_revisions set review_at=now()-interval '1 day' where code=$1", [verified.source]);
    assert.equal((await f.memory.read(f.target(verified))).state, 'needs_review');
    const retry = await f.source();
    const expired = await f.memory.record(f.record(verified, retry.evidence, { eventId: 'same-task-after-expiry' }));
    assert.equal(expired.state, 'needs_review');
    const third = await f.source({ task: await f.makeTask('Fresh independent outcome') });
    const renewed = await f.memory.record(f.record(expired, third.evidence, { eventId: 'renew' }));
    assert.equal(renewed.state, 'verified');
    const failure = await f.source({ task: await f.makeTask('Counterexample'), result: 'fail' });
    const challenged = await f.memory.record(f.record(renewed, failure.evidence, { eventId: 'challenge', outcome: 'contradict' }));
    assert.equal(challenged.state, 'needs_review');
    const viewer = await f.q("insert into users(account,display_name,created_at) values('experience.viewer','Viewer',now()) returning id,code");
    await f.q("insert into members(project_id,principal_id,role,display_name,created_at) values($1,$2,'viewer','Viewer',now())", [f.project.id, viewer.id]);
    const peer = { principalCode: viewer.code, projectCode: f.project.code };
    assert.equal((await f.memory.read(f.target(challenged, peer))).canManage, false);
    await assert.rejects(f.memory.history(f.target(challenged, peer)), { code: 'project_forbidden' });
    const withdraw = { ...f.target(challenged), operation: 'withdraw', reason: 'Outside the approved scope', eventId: 'withdraw', expectedRevision: challenged.revision };
    await assert.rejects(f.memory.manage({ ...withdraw, ...peer }), { code: 'project_forbidden' });
    const withdrawn = await f.memory.manage(withdraw);
    assert.equal(withdrawn.state, 'withdrawn');
    assert.equal(await f.memory.read(f.target(withdrawn)), null);
    assert.equal((await f.memory.list({ ...f.ownerActor, scope: 'project' }))[0].state, 'withdrawn');
    assert.deepEqual(await f.memory.list({ ...peer, scope: 'project' }), []);
    await assert.rejects(f.memory.propose(f.draft(first.evidence, { eventId: 'recapture' })), { code: 'memory_experience_unavailable' });
    await assert.rejects(f.memory.propose(f.draft(first.evidence, { eventId: 'rephrased', recommendation: 'Increase the timeout' })), { code: 'memory_experience_unavailable' });
    const restored = await f.memory.manage({ ...withdraw, operation: 'restore', eventId: 'restore', expectedRevision: withdrawn.revision });
    assert.equal(restored.experience, withdrawn.experience);
    assert.equal(restored.state, 'needs_review');
    const own = await f.memory.propose(f.draft(first.evidence, { scope: 'personal', eventId: 'personal' }));
    assert.equal(await f.memory.read(f.target(own, { ...peer, scope: 'personal' })), null);
    assert.deepEqual(await f.memory.list({ ...peer, scope: 'personal' }), []);
    assert.deepEqual(await f.memory.readCitations({ ...peer, sources: [own.source] }), []);
    assert.deepEqual(await f.memory.readCitations({ ...f.ownerActor, scope: 'project', sources: [own.source] }), []);
    await f.q("update memory_experience_revisions set review_at=now()-interval '1 day' where code=$1", [own.source]);
    assert.equal((await f.memory.read(f.target(own, { scope: 'personal' }))).state, 'needs_review');
    const sameRoot = await f.memory.record(f.record(own, retry.evidence, { scope: 'personal', eventId: 'personal-retry' }));
    assert.equal(sameRoot.state, 'needs_review');
    const independent = await f.memory.record(f.record(sameRoot, second.evidence, { scope: 'personal', eventId: 'personal-renew' }));
    assert.equal(independent.state, 'verified');
  }));

test('project proposals and human edits must be supported by shared originals in the same project', { skip: !database }, async () =>
  withIntegrityFixture(database, 'experiencegrounding', async db => {
    const f = await fixture(db);
    const slices = createMemorySliceUseCases(db);
    const docs = createProjectDocumentUseCases(db);
    async function captured(eventId, quote, kind = 'discussion') {
      const result = await slices.capture({ ...f.ownerActor, sessionId: 'experience-grounding', eventId,
        sourceText: quote, parts: [{ kind, text: quote }] });
      return { kind: 'memory', source: result.items[0].source, quote };
    }
    const publishedObservation = `${conditions.system} ${conditions.version}: ${conditions.symptom}.`;
    const neutral = await captured('public-note', publishedObservation);
    const privateNote = await captured('private-note', `${publishedObservation} ${recommendation}. PRIVATE-QUEUE-NOTE`, 'preference');
    const secret = 'PRIVATE-QUEUE-NOTE';
    const denied = { code: 'memory_experience_evidence_invalid' };
    await assert.rejects(f.memory.propose(f.draft(neutral, { eventId: 'unrelated-shared',
      observation: publishedObservation, recommendation: secret })), denied);
    await assert.rejects(f.memory.propose(f.draft(privateNote, { eventId: 'private-source', observation: publishedObservation })), denied);
    const separate = await captured('separate-note', `${recommendation}. Check the outbound network.`);
    await assert.rejects(f.memory.propose(f.draft(neutral, { eventId: 'split-support',
      observation: publishedObservation, evidence: [neutral, separate] })), denied);
    assert.deepEqual(await f.memory.list({ ...f.ownerActor, scope: 'project' }), []);

    const alternative = 'Compare cold start traces';
    const doc = unwrap(await docs.createDocument({ ...f.ownerActor, kind: 'doc', title: 'Native checkout investigation',
      content: 'Background details.\n'.repeat(300) + `${publishedObservation}\n${recommendation}.\n${alternative}.` }));
    const loaded = unwrap(await docs.getDocument(doc.document_code, f.ownerActor.principalCode));
    const original = { kind: 'memory', source: loaded.revisions[0].revision_code, quote: publishedObservation };
    await assert.rejects(f.memory.propose(f.draft(original, { eventId: 'unpublished-condition',
      conditions: { ...conditions, version: secret }, observation: publishedObservation })), denied);
    const clue = await f.memory.propose(f.draft(original, { eventId: 'anchored-project', observation: publishedObservation }));
    assert.equal(clue.state, 'clue');
    assert.equal(clue.independentCount, 0);
    assert.deepEqual((await f.memory.search({ ...f.ownerActor, scope: 'project', conditions })).map(row => row.experience), [clue.experience]);
    const correction = { ...f.target(clue), operation: 'correct', reason: 'Align with the shared document', expectedRevision: clue.revision };
    await assert.rejects(f.memory.manage({ ...correction, eventId: 'private-recommendation', recommendation: secret }), denied);
    await assert.rejects(f.memory.manage({ ...correction, eventId: 'private-condition', conditions: { ...conditions, system: secret } }), denied);
    await assert.rejects(f.memory.manage({ ...correction, eventId: 'private-observation', observation: secret }), denied);
    await assert.rejects(f.memory.record(f.record(clue, original, { eventId: 'private-outcome-observation', observation: secret })), denied);
    const corrected = await f.memory.manage({ ...correction, eventId: 'grounded-correction', recommendation: alternative,
      observation: publishedObservation });
    assert.equal(corrected.recommendation, alternative);
    assert.equal(corrected.observation, publishedObservation);

    const withdraw = { ...f.target(corrected), operation: 'withdraw', eventId: 'withdraw-grounded', reason: 'Review', expectedRevision: corrected.revision };
    const withdrawn = await f.memory.manage(withdraw);
    const restore = { ...withdraw, operation: 'restore', expectedRevision: withdrawn.revision };
    await assert.rejects(f.memory.manage({ ...restore, eventId: 'ungrounded-restore', recommendation: secret }), denied);
    await assert.rejects(f.memory.manage({ ...restore, eventId: 'ungrounded-restored-observation', observation: secret }), denied);
    const restored = await f.memory.manage({ ...restore, eventId: 'grounded-restore' });
    assert.equal(restored.recommendation, alternative);

    // A precheck cannot keep serving stale text after a source or stored revision changes.
    await f.q('update memory_experience_revisions set observation=$2 where code=$1', [restored.source, secret]);
    const safe = await f.memory.read(f.target(restored));
    assert.equal(safe.observation, '');
    assert.deepEqual(await f.memory.readCitations({ ...f.ownerActor, sources: [restored.source] }), []);
    assert.ok(!JSON.stringify(await f.memory.history(f.target(restored))).includes(secret));
    assert.equal((await f.q("select count(*)::int as n from memory_experience_revisions where recommendation=$1 or conditions::text like '%' || $1 || '%'", [secret])).n, 0);
  }));

test('the scoped management list paginates to old redacted records and allows repair or withdrawal', { skip: !database }, async () =>
  withIntegrityFixture(database, 'experiencegovernancepages', async db => {
    const f = await fixture(db);
    const one = await f.source();
    const original = await f.memory.propose(f.draft(one.evidence));
    await f.supersede(one.definition);
    const owner = await f.q('select id from users where code=$1', [f.ownerActor.principalCode]);
    const viewer = await f.q("insert into users(account,display_name,created_at) values('experience.list.viewer','Viewer',now()) returning id,code");
    await f.q("insert into members(project_id,principal_id,role,display_name,created_at) values($1,$2,'viewer','Viewer',now())", [f.project.id, viewer.id]);
    const currentList = { ...f.ownerActor, scope: 'project' };
    await f.q(`with inserted as (
      insert into memory_experiences(project_id,owner_id,scope) select $1::bigint,$2::bigint,'project' from generate_series(1,100) returning id
    ) insert into memory_experience_revisions(experience_id,revision,state,conditions,condition_key,fingerprint,
      recommendation,observation,independent_count,review_at,cause)
      select id,1,'clue',$3::jsonb,repeat('0',64),repeat('0',64),'Missing source','Protected observation',0,now(),'propose' from inserted`,
    [f.project.id, owner.id, JSON.stringify(conditions)]);
    const first = await f.memory.list(currentList);
    assert.equal(first.length, 100);
    assert.ok(first.every(row => row.experience !== original.experience && row.canManage && row.evidence.length === 0));
    const cursor = first.at(-1).experience;
    const later = await f.memory.list({ ...currentList, cursor });
    assert.equal(later.length, 1);
    const [management] = later;
    assert.equal(management.experience, original.experience);
    assert.equal(management.source, original.source);
    assert.deepEqual(management.conditions, { system: '', version: '', symptom: '' });
    assert.equal(management.recommendation, '');
    assert.equal(management.observation, '');
    assert.equal(management.cause, undefined);
    assert.deepEqual(await f.memory.list({ ...currentList, cursor: original.experience }), []);
    assert.deepEqual(await f.memory.list({ ...currentList, principalCode: viewer.code }), []);
    for (const invalid of [{ ...currentList, principalCode: viewer.code, cursor }, { ...currentList, scope: 'personal', cursor },
      { ...currentList, projectCode: f.otherProject.code, cursor }, { ...currentList, cursor: original.source }]) {
      await assert.rejects(f.memory.list(invalid), { code: 'memory_experience_unavailable' });
    }
    assert.equal(await f.memory.read(f.target(original)), null);
    assert.deepEqual(await f.memory.search({ ...currentList, conditions }), []);
    assert.deepEqual(await f.memory.readCitations({ ...currentList, sources: [original.source] }), []);

    const newSource = await f.source({ task: await f.makeTask('Repair evidence') });
    const corrected = await f.memory.manage({ ...f.target(original), operation: 'correct', expectedRevision: management.revision,
      eventId: 'repair-with-new-source', reason: 'Revalidated in the current test definition', conditions, recommendation, observation,
      evidence: [newSource.evidence] });
    assert.equal((await f.memory.read(f.target(corrected))).revision, corrected.revision);
    assert.equal((await f.memory.read(f.target(corrected))).cause, undefined);
    await f.supersede(newSource.definition);
    const [current] = await f.memory.list({ ...currentList, cursor });
    assert.equal(current.revision, corrected.revision);
    assert.equal(current.evidence.length, 0);
    const withdrawn = await f.memory.manage({ ...f.target(current), operation: 'withdraw', expectedRevision: current.revision,
      eventId: 'withdraw-from-management', reason: 'The replacement procedure is unavailable' });
    assert.equal(withdrawn.state, 'withdrawn');
    assert.deepEqual((await f.memory.history(f.target(withdrawn))).map(row => row.cause), ['withdraw', 'correct', 'propose']);
  }));

test('a counterexample remains pending after its source expires until a manager addresses it', { skip: !database }, async () =>
  withIntegrityFixture(database, 'experiencecounterexample', async db => {
    const f = await fixture(db);
    const one = await f.source();
    const two = await f.source({ task: await f.makeTask('Independent supporting result') });
    const failure = await f.source({ result: 'fail', task: await f.makeTask('Independent counterexample') });
    const clue = await f.memory.propose(f.draft(one.evidence));
    const verified = await f.memory.record(f.record(clue, two.evidence));
    const challenged = await f.memory.record(f.record(verified, failure.evidence, { eventId: 'counterexample', outcome: 'contradict' }));
    assert.equal(challenged.state, 'needs_review');
    const review = { ...f.target(challenged), operation: 'correct', expectedRevision: challenged.revision,
      eventId: 'current-counterexample-review', reason: 'Reviewed the supporting observations', evidence: [one.evidence, two.evidence] };
    const active = await f.memory.manage(review);
    assert.equal(active.state, 'needs_review');
    assert.ok(active.evidence.some(item => item.source === failure.evidence.source && item.outcome === 'contradict'));
    await f.supersede(failure.definition);
    assert.equal((await f.memory.read(f.target(active))).state, 'needs_review');
    await f.q("update memory_experiences set reconcile_after=now()-interval '1 second' where code=$1", [active.experience]);
    assert.deepEqual(await f.memory.reconcileNext(), { experience: active.experience, revision: active.revision + 1, changed: true });
    const reconciled = await f.memory.read(f.target(active));
    assert.equal(reconciled.independentCount, 2);
    assert.equal(reconciled.state, 'needs_review');
    assert.equal(reconciled.evidence.some(item => item.source === failure.evidence.source), false);
    const three = await f.source({ task: await f.makeTask('Further independent support') });
    const stillPending = await f.memory.record(f.record(reconciled, three.evidence, { eventId: 'new-support' }));
    assert.equal(stillPending.independentCount, 3);
    assert.equal(stillPending.state, 'needs_review');
    const checked = await f.memory.manage({ ...review, eventId: 'explained-counterexample', expectedRevision: stillPending.revision,
      reason: 'The failing procedure used obsolete instrumentation. Revalidated with current original test results.' });
    assert.equal(checked.state, 'verified');
    assert.equal(checked.independentCount, 2);
    const audit = await f.memory.history(f.target(checked));
    assert.deepEqual(audit.map(row => row.cause), ['correct', 'record', 'reconcile', 'correct', 'record', 'record', 'propose']);

    const secondFailure = await f.source({ result: 'fail', task: await f.makeTask('Another counterexample') });
    const onlyCriticismSoon = await f.memory.record(f.record(checked, secondFailure.evidence, { eventId: 'another-counterexample', outcome: 'contradict' }));
    await f.supersede(one.definition);
    await f.supersede(two.definition);
    assert.equal(await f.memory.read(f.target(onlyCriticismSoon)), null);
    assert.deepEqual(await f.memory.search({ ...f.ownerActor, scope: 'project', conditions }), []);
    const [managed] = await f.memory.list({ ...f.ownerActor, scope: 'project' });
    assert.deepEqual(managed.evidence.map(item => item.source), [secondFailure.evidence.source]);
  }));
