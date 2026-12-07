import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { createMemorySliceUseCases, createProjectDocumentUseCases } from '@team-synergy/application';
import { withIntegrityFixture } from '../../../scripts/orphan-fixture.mjs';
import { buildServer } from '../dist/server.js';

const database = process.env.TSP_TEST_DATABASE_URL;

test('one authenticated agent chooses different evidence paths for diagnosis, release and personal formatting',
  { skip: !database }, async () => withIntegrityFixture(database, 'memturnpaths', async db => {
    const one = (query, values) => db.$client.query(query, values).then(result => result.rows[0]);
    const project = await one("select code from projects where name='Fixture A'");
    const user = await one("select id,code from users where account='integrity.fixture'");
    const token = 'read-turn-scenario-' + user.code;
    await one("insert into devices(principal_id,device_name,credential_hash,created_at) values($1,'scenario',$2,'t0')",
      [user.id, createHash('sha256').update(token).digest('hex')]);
    const actor = { principalCode: user.code, projectCode: project.code };
    const docs = createProjectDocumentUseCases(db);
    const doc = await docs.createDocument({ ...actor, kind: 'doc', title: 'PoolTimeout 诊断',
      content: '先读取连接等待指标，再核对本次测试结果。计划下周发布。' });
    assert.equal(doc.ok, true);
    const original = await docs.getDocument(doc.data.document_code, user.code);
    const revision = original.data.revisions[0].revision_code;
    const text = '我习惯将结果整理成表格。';
    await createMemorySliceUseCases(db).capture({ ...actor, sessionId: 'scenario', eventId: 'pref',
      sourceText: text, parts: [{ kind: 'preference', text, applicability: 'project' }] });
    const oldEnabled = process.env.TSP_MEMORY_ENABLED;
    process.env.TSP_MEMORY_ENABLED = '1';
    const app = await buildServer({ db, logger: false });
    async function step(goal, action, prior, gap, needs) {
      const response = await app.inject({ method: 'POST', url: `/projects/${project.code}/memory/read-turn`,
        headers: { authorization: `Bearer ${token}` },
        payload: { goal, action, ...(prior ? { receipt: prior.receipt } : {}), ...(gap ? { gap } : {}), ...(needs ? { needs } : {}) } });
      assert.equal(response.statusCode, 200, response.body);
      return response.json().data;
    }
    try {
      const search = { kind: 'search', scope: 'project', query: 'PoolTimeout' };
      const found = await step('diagnosis', search);
      assert.ok(found.evidence.some(item => item.source === revision));
      const page = await step('diagnosis', { kind: 'material', source: revision, limit: 200 }, found);
      assert.match(JSON.stringify(page.evidence), /连接等待指标/);
      assert.ok(page.expanded.includes(revision));
      assert.ok(page.remaining.calls < found.remaining.calls);
      assert.equal((await step('diagnosis', { kind: 'finish', reason: 'sufficient' }, page)).status, 'finished');

      const planned = await step('release', search);
      assert.ok(planned.evidence.some(item => item.source === revision));
      const release = await step('release', { kind: 'finish', reason: 'clarify' }, planned, '缺少实际发布记录');
      assert.equal(release.status, 'clarify');
      assert.ok(release.gaps.includes('缺少实际发布记录'));

      const prefs = await step('format', { kind: 'brief', scope: 'personal' });
      assert.match(JSON.stringify(prefs.evidence), /整理成表格/);
      assert.ok(prefs.evidence.every(item => item.kind === 'preference'));
      const needs = ['project_original', 'personal_preference'];
      const factual = await step('context', search, undefined, undefined, needs);
      assert.doesNotMatch(JSON.stringify(factual.evidence), /整理成表格/);
      assert.deepEqual(factual.proof.missing.sort(), needs.slice().sort(), 'a search card cannot fulfill an original-source request');
      const originalPage = await step('context', { kind: 'source', scope: 'project', source: revision }, factual);
      const prematureFinish = await step('context', { kind: 'finish', reason: 'sufficient' }, originalPage);
      assert.equal(prematureFinish.status, 'continue');
      assert.deepEqual(prematureFinish.proof.missing, ['personal_preference']);
      const replay = await step('context', { kind: 'finish', reason: 'sufficient' }, originalPage);
      assert.ok(!Object.hasOwn(replay, 'proof'), 'a replay cannot recover previously seen proof references');
      const mixed = await step('context', { kind: 'brief', scope: 'personal' }, prematureFinish);
      assert.ok(mixed.evidence.some(item => item.kind === 'preference'));
      const finished = await step('context', { kind: 'finish', reason: 'sufficient' }, mixed);
      assert.equal(finished.status, 'finished');
      assert.deepEqual(finished.proof.missing, []);
      assert.equal(finished.proof.citations.project_original, revision);
      assert.ok(mixed.evidence.some(item => item.source === finished.proof.citations.personal_preference));
    } finally {
      await app.close();
      if (oldEnabled === undefined) delete process.env.TSP_MEMORY_ENABLED; else process.env.TSP_MEMORY_ENABLED = oldEnabled;
    }
  }));
