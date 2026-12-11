import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { createProjectDocumentUseCases, createTestingUseCases, hashPassword } from '@team-synergy/application';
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

test('public and excerpt adoption retain versioned project experiences and promote a curation receipt exactly once', async t => {
  const previous = process.env.TSP_MEMORY_ENABLED;
  t.after(() => { if (previous === undefined) delete process.env.TSP_MEMORY_ENABLED; else process.env.TSP_MEMORY_ENABLED = previous; });
  process.env.TSP_MEMORY_ENABLED = '1';
  const db = await openTestDb();
  t.after(() => closeTestDb(db));
  const app = Fastify();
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
  const definition = unwrap(await testing.createCase({ ...actor, input: { title: conditions.symptom, steps: [{ action: recommendation, expected: observation }] } }));
  const run = unwrap(await testing.createExecution({ ...actor, input: { title: 'Callback verification', tested_version: conditions.version,
    environment: conditions.system, task_code: task.code, results: [{ case_code: definition.code, case_revision: definition.current_revision,
      result: 'pass', actual_result: observation }] } }));
  const evidence = { kind: 'test_result', source: run.results[0].result_code, quote: observation };
  const body = { target: 'experience', summary: 'Retain the callback verification.', experience: { conditions, recommendation, observation, evidence: [evidence] } };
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
