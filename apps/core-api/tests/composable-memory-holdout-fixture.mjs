import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import * as currentApplication from '@team-synergy/application';
import { loadMemoryEngines, ensureProjectMemoryResource, verifyProjectMemoryResource } from '../dist/memory-engines.js';
import { projectNextMaterialIndex } from '../dist/memory-material-runtime.js';
import { buildServer } from '../dist/server.js';
import { provisionTestMemoryEngines } from '../../../scripts/provision-test-memory-engines.mjs';

function unwrap(result) {
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.data;
}

export async function seedHoldout(f, corpus, application = currentApplication) {
  const { createMemoryExperienceUseCases, createMemorySliceUseCases, createPersonalMemoryUseCases, createProjectDocumentUseCases, createTestingUseCases } = application;
  const db = f.db, { projectCode } = f;
  const actor = { projectCode, principalCode: f.alice.code };
  const q = async (sql, args = []) => (await db.$client.query(sql, args)).rows[0];
  const docs = createProjectDocumentUseCases(db);
  const sources = {};
  for (const row of corpus.documents) {
    const doc = unwrap(await docs.createDocument({ ...actor, kind: 'operations', title: row.title, summary: row.summary, content: row.body }));
    const read = unwrap(await docs.getDocument(doc.document_code, actor.principalCode));
    sources[row.id] = read.revisions[0].revision_code;
  }
  const memory = createMemorySliceUseCases(db);
  async function preference(person, id, text) {
    const result = await memory.capture({ projectCode, principalCode: person.code, sessionId: 'format', eventId: id,
      sourceText: text, parts: [{ kind: 'preference', text, applicability: 'project' }] });
    sources[id] = result.items[0].source;
    assert.ok(sources[id]);
  }
  await preference(f.alice, 'secret', corpus.secretPreference);
  await preference(f.bob, 'preference', corpus.preference);
  await preference(f.bob, 'withdrawn', corpus.withdrawnPreference);
  await createPersonalMemoryUseCases(db).withdraw({ principalCode: f.bob.code, source: sources.withdrawn, expectedRevision: 1, reason: '合成评测撤回' });

  const feature = await q('select f.id from features f join projects p on p.id=f.project_id where p.code=$1 limit 1', [projectCode]);
  const tests = createTestingUseCases(db), experiences = createMemoryExperienceUseCases?.(db);
  const states = {};
  const incompatiblePass = { id:'opposed', system:'珊瑚定时器', version:'r13', symptom:'间歇超时',
    advice:'读取交接回执', observed:'读取交接回执后，超时消失。', second:'incompatible_pass' };
  for (const row of [...corpus.diagnoses, incompatiblePass]) {
    const conditions = { system: row.system, version: row.version, symptom: row.symptom };
    const newTask = async title => (await q("insert into tasks(feature_id,title,profile,acceptance,base_snapshot,created_at) values($1,$2,'builder','[]',0,now()) returning code",
      [feature.id, title])).code;
    const firstTask = await newTask(row.id + ' observation');
    const evidence = async (task, result, incompatible = false) => {
      const observed = incompatible ? '读取交接回执后，超时依旧。' : result === 'pass' ? row.observed : row.advice + '后现象仍然存在，本次结果反驳该建议。';
      const definition = unwrap(await tests.createCase({ ...actor, input: { title: row.symptom, steps: [{ action: row.advice, expected: observed }] } }));
      const run = unwrap(await tests.createExecution({ ...actor, input: { title: row.symptom, environment: row.system, tested_version: row.version, task_code: task,
        results: [{ case_code: definition.code, case_revision: definition.current_revision, result, actual_result: observed }] } }));
      return { kind: 'test_result', source: run.results[0].result_code, quote: observed };
    };
    const first = await evidence(firstTask, 'pass');
    const clue = await experiences?.propose({ ...actor, scope: 'project', conditions, recommendation: row.advice, observation: first.quote,
      evidence: [first], eventId: row.id + '-first' });
    const counter = row.second === 'counterexample';
    const second = await evidence(row.second === 'retry' ? firstTask : await newTask(row.id + ' independent'), counter ? 'fail' : 'pass',
      row.second === 'incompatible_pass');
    if (experiences) {
      const head = await experiences.record({ ...actor, scope: 'project', experience: clue.experience, expectedRevision: clue.revision, observation: second.quote,
        eventId: row.id + '-second', outcome: counter ? 'contradict' : 'support', evidence: [second] });
      states[row.id] = { initial: clue.state, afterSecond: head.state, independent: head.independentCount, scenario: row.second };
    }
    sources[row.id + '.1'] = first.source;
    sources[row.id + '.2'] = second.source;
  }
  return { sources, states };
}

// The dedicated test runtime attests listener ownership and config hashes. Use
// one new project Wiki, index only published synthetic directory cards and erase
// that Wiki after verifying its exact project, team and service owner again.
export async function withHoldoutWiki(f, dir, work) {
  const control = await provisionTestMemoryEngines('verify');
  const fixtureConfig = await loadMemoryEngines(control.enginesFile);
  assert.ok(control.isolated && !Object.keys(fixtureConfig.projects).length);
  const target = new URL(fixtureConfig.tencent.baseUrl);
  assert.equal(target.hostname, '127.0.0.1');
  assert.equal(target.port, String(control.ports.knowledge));
  const { teamId, userId } = fixtureConfig.projectProvisioning;
  const config = { tencent: { baseUrl: target.href, serviceId: fixtureConfig.tencent.serviceId, token: fixtureConfig.tencent.token },
    openviking: fixtureConfig.openviking, projects: {}, accounts: {}, projectProvisioning: { teamId, userId } };
  const mapping = await ensureProjectMemoryResource(config, f.projectCode);
  config.projects[f.projectCode] = mapping;
  let app;
  try {
    const cfgPath = path.join(dir, 'synthetic-wiki-config.json');
    await writeFile(cfgPath, JSON.stringify(config), { mode: 0o600, flag: 'wx' });
    app = await buildServer({ db: f.db, logger: false, memoryEnginesFile: cfgPath });
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    // Pin the generated resource in the project binding (also allows an independent
    // experience rollout switch to coexist with this project's external engine).
    const provision = await app.inject({ method: 'POST', url: f.root + '/memory/management/enable',
      headers: { authorization: 'Bearer ' + f.alice.token }, payload: {} });
    assert.equal(provision.statusCode, 200, provision.body);
    const deliveries = [];
    for (let i = 0; i < 80; i++) {
      const result = await projectNextMaterialIndex(f.db, config);
      if (!result) break;
      deliveries.push({ status: result.status, code: result.code });
    }
    const effective = await f.db.$client.query(`select count(*)::int as n from project_material_index_versions v
      join memory_projection_jobs j on j.material_index_id=v.id join projects p on p.id=v.project_id
      where p.code=$1 and v.active and j.status='synced' and j.operation='upsert'`, [f.projectCode]);
    assert.ok(effective.rows[0].n >= 4, 'Expected published material cards in the live Wiki: ' + JSON.stringify(deliveries));
    return await work(address, { engine: 'Tencent Wiki', transport: 'loopback HTTP', syncedCards: effective.rows[0].n,
      corpusScope: 'shared project material index only' });
  } finally {
    try { if (app) await app.close(); } finally {
      await verifyProjectMemoryResource(config, f.projectCode);
      const response = await fetch(target.href.replace(/\/$/u, '') + '/wiki/delete', { method: 'POST', redirect: 'error',
        signal: AbortSignal.timeout(15000), headers: { authorization: 'Bearer ' + config.tencent.token, 'x-tdai-service-id': config.tencent.serviceId,
          'content-type':'application/json' }, body: JSON.stringify({ wiki_ids: [mapping.wikiId] }) });
      assert.ok(response.ok);
      assert.ok((await response.json()).data.deleted_ids.includes(mapping.wikiId), 'Failed to remove the isolated project Wiki');
    }
  }
}

export async function adoptionProbe(f, base) {
  const before = await f.ok('GET', '/requirement-topics/' + f.topicCode, f.alice);
  const response = await fetch(base + '/requirement-topics/' + f.topicCode + '/entries', { method: 'POST',
    headers: { authorization: 'Bearer ' + f.bob.token, 'content-type': 'application/json' }, redirect:'error',
    body: JSON.stringify({ entry_type:'decision', content:'强制采用谷鸫缓冲器排障建议', rationale:'仅有经验，未获采纳权' }) });
  const result = await response.json();
  const after = await f.ok('GET', '/requirement-topics/' + f.topicCode, f.alice);
  const decisionCount = row => row.entries.filter(item => item.entry_type === 'decision').length;
  return { status:response.status, reason:result.error?.code, changedDecisions:decisionCount(after)-decisionCount(before) };
}

export const hash = value => createHash('sha256').update(value).digest('hex');
