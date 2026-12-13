import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { createMemoryExperienceUseCases, createProjectDocumentUseCases, createTestingUseCases, hashPassword } from '@team-synergy/application';
import { schema } from '@team-synergy/persistence';
import { registerAuthMiddleware } from '../dist/auth.js';
import { registerAgentCollabRoutes } from '../dist/routes/agent-collab.js';
import { registerAuthRoutes } from '../dist/routes/auth.js';
import { registerMemoryRoutes } from '../dist/routes/memory.js';
import { closeTestDb, insertFeature, insertProject, insertTeam, insertUser, openTestDb } from './test-db.mjs';
import { openWebAgentClient } from './web-agent-client.mjs';

function unwrap(result) {
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.data;
}

async function setup(t) {
  const previous = process.env.TSP_MEMORY_ENABLED;
  t.after(() => { if (previous === undefined) delete process.env.TSP_MEMORY_ENABLED; else process.env.TSP_MEMORY_ENABLED = previous; });
  process.env.TSP_MEMORY_ENABLED = '1';
  const db = await openTestDb();
  t.after(() => closeTestDb(db));
  const app = Fastify();
  const errors = [];
  app.addHook('preSerialization', async (request, _, payload) => {
    if (request.url.endsWith('/adopt') && payload?.error) errors.push(payload.error);
    return payload;
  });
  registerAuthMiddleware(app, db);
  registerAuthRoutes(app, db);
  registerAgentCollabRoutes(app, db);
  registerMemoryRoutes(app, db, { readEnabled: true, captureEnabled: true });
  const { network, login } = await openWebAgentClient(t, app);
  const { readExperience, experienceHistory, listExperiences } = await import('../../web/src/experienceApi.ts');
  const password = 'AdoptionFixture456!';
  const created_at = new Date().toISOString();
  const owner = await insertUser(db, { account: 'adoption.owner', display_name: 'Project owner', password_hash: await hashPassword(password), created_at });
  const team = await insertTeam(db, { name: 'Adoption team', owner_principal_id: owner.id, created_by: owner.id, created_at });
  const project = await insertProject(db, { name: 'Adoption project', team_id: team.id, owner_principal_id: owner.id,
    created_by: owner.id, member_policy: 'private', experience_recall_enabled: true, created_at });
  const feature = await insertFeature(db, { project_id: project.id, title: 'Callback behavior' });
  const [task] = await db.insert(schema.tasks).values({ feature_id: feature.id, title: 'Check callback', profile: 'builder',
    acceptance: '[]', base_snapshot: 0, created_at }).returning();
  const actor = { principalCode: owner.code, projectCode: project.code };
  const location = { ownerCode: owner.code, projectCode: project.code, scope: 'project' };
  await login(owner.account, password);
  const [privateThread, publicThread] = await db.insert(schema.a2aThreads).values([
    { a2a_context_id: 'pri', visibility: 'private', owner_principal_id: owner.id, title: 'Private draft' },
    { a2a_context_id: 'pub', visibility: 'public', owner_principal_id: owner.id, title: 'Published investigation', project_id: project.id },
  ]).returning();
  const excerpt = await network.publishPrivateExcerpt(privateThread.code, { project_code: project.code,
    task_code: task.code, summary_markdown: 'Review checkout callback timing.', citations: [] });
  assert.equal(excerpt.can_viewer_propose_experience, true);

  const conditions = { system: 'Checkout API', version: '42', symptom: 'Callback timed out' };
  const recommendation = 'Increase the callback timeout';
  const observation = 'The callback completed within 250 ms.';
  const testing = createTestingUseCases(db);
  const caseInput = { title: conditions.symptom, steps: [{ action: recommendation, expected: observation }] };
  const definition = unwrap(await testing.createCase({ ...actor, input: caseInput }));
  async function execute(sourceTask = task, actual = observation, current = definition) {
    const run = unwrap(await testing.createExecution({ ...actor, input: { title: 'Callback verification', tested_version: conditions.version,
      environment: conditions.system, task_code: sourceTask.code, results: [{ case_code: current.code, case_revision: current.current_revision,
        result: 'pass', actual_result: actual, notes: 'Review the timing trace.' }] } }));
    return { kind: 'test_result', source: run.results[0].result_code, quote: actual };
  }
  const evidence = await execute();
  const body = { target: 'experience', summary: 'Retain the callback verification.', experience: { conditions, recommendation, observation, evidence: [evidence] } };
  async function thread(name, target = project) {
    const [next] = await db.insert(schema.a2aThreads).values({ a2a_context_id: name, visibility: 'public', owner_principal_id: owner.id,
      title: name, project_id: target.id }).returning();
    return next.code;
  }
  const adopt = (code, changes) => network.adoptThreadConclusion(code, { ...body, experience: { ...body.experience, ...changes } });
  return { db, network, actor, location, owner, team, project, feature, created_at, publicThread, privateThread, excerpt, execute,
    conditions, recommendation, observation, evidence, body, readExperience, experienceHistory, listExperiences, errors, thread, adopt,
    caseInput, definition, testing };
}

test('public and excerpt adoption retain versioned project experiences and promote a curation receipt exactly once', async t => {
  const { db, network, actor, location, owner, project, publicThread, privateThread, excerpt, conditions, recommendation, observation, evidence,
    body, readExperience, experienceHistory, listExperiences } = await setup(t);
  const adopt = input => network.adoptThreadConclusion(excerpt.thread_code, input);
  const invalid = { ...body, experience: { ...body.experience, evidence: [{ ...evidence, quote: 'Missing from this test result.' }] } };
  await assert.rejects(network.adoptThreadConclusion(privateThread.code, body), { status: 403 });
  await assert.rejects(adopt({ ...body, target: 'proposal' }), { code: 'validation_failed' });
  await assert.rejects(adopt(invalid), { code: 'memory_experience_evidence_invalid', status: 422 });
  assert.deepEqual((await network.getCollabThread(excerpt.thread_code)).adopted_targets, []);
  assert.deepEqual(await listExperiences(location), []);
  process.env.TSP_MEMORY_ENABLED = '0';
  assert.equal((await network.getCollabThread(excerpt.thread_code)).can_viewer_propose_experience, false);
  await assert.rejects(adopt(body), { code: 'memory_forbidden', status: 403 });
  const curation = await adopt({ target: 'experience', summary: 'Verify the source before adoption.' });
  assert.equal(curation.messages.at(-1).protocol_meta, 'adopt.experience');
  process.env.TSP_MEMORY_ENABLED = '1';
  await assert.rejects(adopt(invalid), { code: 'memory_experience_evidence_invalid' });
  assert.deepEqual((await network.getCollabThread(excerpt.thread_code)).messages, curation.messages);
  const attempts = await Promise.allSettled([adopt(body), adopt(body)]);
  const saved = attempts.filter(result => result.status === 'fulfilled');
  assert.equal(saved.length, 1);
  assert.equal(attempts.find(result => result.status === 'rejected').reason.code, 'conflict');
  const detail = saved[0].value;
  assert.deepEqual(detail.adopted_targets, ['experience']);
  const message = detail.messages.at(-1);
  assert.equal(message.protocol_meta, 'adopt.experience.saved');
  assert.notEqual(message.artifact_code, curation.messages.at(-1).artifact_code);
  const record = await readExperience(location, message.artifact_code);
  assert.equal(record.scope, 'project');
  assert.deepEqual(record.conditions, conditions);
  assert.equal(record.recommendation, recommendation);
  assert.equal(record.observation, observation);
  assert.equal(record.evidence[0].source, evidence.source);
  assert.equal(record.evidence[0].quote, evidence.quote);
  assert.deepEqual((await experienceHistory(location, record.experience)).map(item => [item.cause, item.revision]), [['propose', 1]]);
  const [head] = await db.select().from(schema.memoryExperiences);
  assert.equal(head.owner_id, owner.id);
  assert.equal(head.project_id, project.id);
  assert.deepEqual((await listExperiences(location)).map(item => item.experience), [record.experience]);

  const docs = createProjectDocumentUseCases(db);
  const advice = 'Check the queue depth';
  const original = unwrap(await docs.createDocument({ ...actor, kind: 'doc', title: 'Checkout observations',
    content: [conditions.system, conditions.version, conditions.symptom, advice, observation].join('\n') }));
  const source = unwrap(await docs.getDocument(original.document_code, owner.code)).revisions[0].revision_code;
  const documentDraft = { ...body, experience: { ...body.experience, recommendation: advice, evidence: [{ kind: 'memory', source, quote: observation }] } };
  const fromDocument = await network.adoptThreadConclusion(publicThread.code, documentDraft);
  const retained = await readExperience(location, fromDocument.messages.at(-1).artifact_code);
  assert.equal(retained.recommendation, advice);
  assert.equal(retained.evidence[0].source, source);
  assert.equal((await listExperiences(location)).length, 2);
});

test('a new source for the same advice needs explicit review before an adoption receipt commits', async t => {
  const { db, network, actor, body, location, feature, created_at, publicThread, excerpt, execute, readExperience, evidence, thread, adopt, errors } = await setup(t);
  const first = await adopt(excerpt.thread_code);
  const experience = first.messages.at(-1).artifact_code;
  const [other] = await db.insert(schema.tasks).values({ feature_id: feature.id, title: 'Independent check', profile: 'builder',
    acceptance: '[]', base_snapshot: 0, created_at }).returning();
  const added = await execute(other);
  const duplicate = { evidence: [evidence, added] };
  const events = async () => ({
    writes: await db.select().from(schema.memoryExperienceEvents).orderBy(schema.memoryExperienceEvents.id),
    audits: await db.select().from(schema.auditEvents).orderBy(schema.auditEvents.id),
  });
  const before = await events();
  const beforeMessages = (await network.getCollabThread(publicThread.code)).messages;
  await assert.rejects(adopt(publicThread.code, duplicate), { status: 409, code: 'memory_experience_duplicate' });
  assert.deepEqual(errors.at(-1).details, { experience });
  assert.deepEqual((await network.getCollabThread(publicThread.code)).adopted_targets, []);
  assert.deepEqual((await network.getCollabThread(publicThread.code)).messages, beforeMessages);
  assert.deepEqual(await events(), before);
  assert.equal((await readExperience(location, experience)).revision, 1);
  // The generic proposal contract continues to deduplicate, without merging observations.
  const deduplicated = await createMemoryExperienceUseCases(db).propose({
    ...actor, ...body.experience, ...duplicate, scope: 'project', eventId: 'ordinary-proposal',
  });
  assert.equal(deduplicated.experience, experience);
  assert.deepEqual(deduplicated.evidence.map(item => item.source), [evidence.source]);
  const appendTo = { experience, expectedRevision: 1 };
  const confirmed = { ...duplicate, appendTo };
  const accepted = await adopt(publicThread.code, confirmed);
  assert.equal(accepted.messages.at(-1).artifact_code, experience);
  assert.equal(accepted.messages.at(-1).protocol_meta, 'adopt.experience.saved');
  await assert.rejects(adopt(publicThread.code, confirmed), { code: 'conflict' });
  const verified = await readExperience(location, experience);
  assert.deepEqual(verified.evidence.map(item => item.source), [evidence.source, added.source]);
  assert.equal(verified.state, 'verified');
  assert.equal(verified.independentCount, 2);
  assert.equal(verified.revision, 2);
  const recalled = await createMemoryExperienceUseCases(db).search({ ...actor, scope: 'project', conditions: body.experience.conditions });
  assert.deepEqual(recalled.map(item => [item.experience, item.state, item.independentCount]), [[experience, 'verified', 2]]);
  const replay = await adopt(await thread('Already retained'), duplicate);
  assert.equal(replay.messages.at(-1).artifact_code, experience);
  assert.equal((await readExperience(location, experience)).revision, 2);
});

test('racing confirmations cannot share a stale revision and reruns on the same task remain a clue', async t => {
  const { network, location, publicThread, excerpt, execute, readExperience, thread, adopt, conditions } = await setup(t);
  const experience = (await adopt(excerpt.thread_code)).messages.at(-1).artifact_code;
  const appendTo = { experience, expectedRevision: 1 };
  const codes = [publicThread.code, await thread('Concurrent check')];
  const changes = [{ evidence: [await execute()] }, { evidence: [await execute()] }];
  for (const [index, code] of codes.entries()) {
    await assert.rejects(adopt(code, changes[index]), { code: 'memory_experience_duplicate' });
  }
  const attempts = await Promise.allSettled(codes.map((code, i) => adopt(code, { ...changes[i], appendTo,
    conditions: { ...conditions, system: ' CHECKOUT  API ' } })));
  assert.equal(attempts.filter(item => item.status === 'fulfilled').length, 1);
  const loser = attempts.findIndex(item => item.status === 'rejected');
  assert.equal(attempts[loser].reason.code, 'memory_experience_revision_conflict');
  assert.deepEqual((await network.getCollabThread(codes[loser])).adopted_targets, []);
  const current = await readExperience(location, experience);
  assert.equal(current.revision, 2);
  assert.equal(current.evidence.length, 2);
  assert.equal(current.independentCount, 1);
  assert.equal(current.state, 'clue');
  await adopt(codes[loser], { ...changes[loser], appendTo: { experience, expectedRevision: current.revision } });
  assert.equal((await readExperience(location, experience)).evidence.length, 3);
});

test('paused recall does not block human confirmation or suppress review of a different observation', async t => {
  const { db, network, actor, project, location, publicThread, excerpt, execute, readExperience, adopt, errors, conditions } = await setup(t);
  const experience = (await adopt(excerpt.thread_code)).messages.at(-1).artifact_code;
  const appendTo = { experience, expectedRevision: 1 };
  const observation = 'The callback took over three seconds.';
  const changed = { evidence: [await execute(undefined, observation)], observation };
  const code = publicThread.code;
  const curation = await network.adoptThreadConclusion(code, { target: 'experience', summary: 'Check timing.' });
  await db.$client.query('update projects set experience_recall_enabled=false where id=$1', [project.id]);
  await assert.rejects(adopt(code, changed), { code: 'memory_experience_duplicate' });
  assert.deepEqual(errors.at(-1).details, { experience });
  assert.deepEqual((await network.getCollabThread(code)).messages, curation.messages);
  await assert.rejects(adopt(code, { ...changed, appendTo, recommendation: 'A different action' }), { code: 'memory_experience_revision_conflict' });
  await assert.rejects(adopt(code, { ...changed, appendTo, conditions: { ...conditions, version: '43' } }), { code: 'memory_experience_revision_conflict' });
  await assert.rejects(adopt(code, { ...changed, appendTo: { ...appendTo, expectedRevision: 0 } }), { code: 'validation_failed' });
  const saved = await adopt(code, { ...changed, appendTo });
  assert.equal(saved.messages.at(-1).artifact_code, experience);
  const current = await readExperience(location, experience);
  assert.equal(current.state, 'needs_review');
  assert.equal(current.evidence.at(-1).requiresReview, true);
  assert.equal(current.evidence.at(-1).quote, observation);
  assert.deepEqual(await createMemoryExperienceUseCases(db).search({ ...actor, scope: 'project', conditions }), []);
});

test('an inaccessible target never discloses an experience code or commits a receipt', async t => {
  const { db, network, actor, owner, team, created_at, publicThread, privateThread, excerpt, execute, body, adopt, thread, errors } = await setup(t);
  const memory = createMemoryExperienceUseCases(db);
  const experience = (await adopt(excerpt.thread_code)).messages.at(-1).artifact_code;
  const personal = await memory.propose({ ...actor, ...body.experience, scope: 'personal', eventId: 'private' });
  const appendTo = { experience, expectedRevision: 1 };
  const evidence = [await execute()];
  const code = publicThread.code;
  const other = await insertProject(db, { name: 'Another project', team_id: team.id, owner_principal_id: owner.id,
    created_by: owner.id, member_policy: 'private', created_at });
  const unavailable = async (target, changes) => {
    await assert.rejects(adopt(target, changes), { code: 'memory_experience_unavailable', status: 404 });
    assert.equal(errors.at(-1).details, undefined);
    assert.deepEqual((await network.getCollabThread(target)).adopted_targets, []);
  };
  await assert.rejects(adopt(privateThread.code, { evidence, appendTo }), { status: 403 });
  await unavailable(await thread('Other project', other), { evidence, appendTo });
  await unavailable(code, { evidence, appendTo: { ...appendTo, experience: personal.experience } });
  await unavailable(code, { evidence, appendTo: { ...appendTo, experience: personal.source } });
  const root = await memory.read({ ...actor, scope: 'project', experience });
  await unavailable(code, { evidence, appendTo: { ...appendTo, experience: root.source } });
  await memory.manage({ ...actor, ...appendTo, operation: 'withdraw', scope: 'project', eventId: 'withdraw', reason: 'Obsolete advice' });
  await unavailable(code, { evidence });
  await unavailable(code, { evidence, appendTo });
});

test('lost evidence and a discarded quotation cannot produce a false success', async t => {
  const { db, network, actor, publicThread, excerpt, execute, adopt, evidence, errors, testing, caseInput, definition, location, readExperience } = await setup(t);
  const note = { ...evidence, quote: 'Review the timing trace.' };
  const invalid = { status: 422, code: 'memory_experience_evidence_invalid' };
  const code = publicThread.code;
  await assert.rejects(adopt(code, { evidence: [evidence, note] }), invalid);
  assert.equal(errors.at(-1).details, undefined);
  assert.deepEqual(await db.select().from(schema.memoryExperiences), []);
  const experience = (await adopt(excerpt.thread_code)).messages.at(-1).artifact_code;
  const appendTo = { experience, expectedRevision: 1 };
  const current = unwrap(await testing.createCase({ ...actor, input: caseInput }));
  const next = await execute(undefined, undefined, current);
  await assert.rejects(adopt(code, { appendTo, evidence: [note, next] }), invalid);
  assert.equal((await readExperience(location, experience)).revision, 1);
  // A valid counterexample may survive for audit without making the root normally readable.
  const counter = await execute(undefined, 'The callback still timed out.', current);
  const memory = createMemoryExperienceUseCases(db);
  const revised = await memory.record({ ...actor, ...appendTo, scope: 'project', eventId: 'counterexample',
    observation: counter.quote, outcome: 'contradict', evidence: [counter] });
  unwrap(await testing.reviseCase({ code: definition.code, principalCode: actor.principalCode,
    input: { base_revision: definition.current_revision, change_summary: 'Change the steps', title: 'Updated callback case' } }));
  assert.equal(await memory.read({ ...actor, scope: 'project', experience }), null);
  for (const input of [{ evidence: [next] }, { evidence: [next], appendTo: { experience, expectedRevision: revised.revision } }]) {
    await assert.rejects(adopt(code, input), { code: 'memory_experience_unavailable' });
    assert.equal(errors.at(-1).details, undefined);
  }
  assert.deepEqual((await network.getCollabThread(code)).adopted_targets, []);
});
