import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withIntegrityFixture } from '../../../scripts/orphan-fixture.mjs';
import {
  createMemorySliceUseCases, createProjectDocumentUseCases, createProjectMemoryDigestUseCases,
  createRequirementCollaborationUseCases, createRequirementDocumentUseCases, createRequirementUseCases,
} from '../dist/index.js';

const baseUrl = process.env.TSP_TEST_DATABASE_URL;

async function setup(db) {
  const first = (text, values = []) => db.$client.query(text, values).then(result => result.rows[0]);
  const project = await first("select id, code from projects where name='Fixture A'");
  const user = await first("select id, code from users where account='integrity.fixture'");
  const feature = await first('select id from features where project_id=$1', [project.id]);
  const actor = { projectCode: project.code, principalCode: user.code };
  const memory = createMemorySliceUseCases(db);
  const digests = createProjectMemoryDigestUseCases(db);

  async function decision(title) {
    const topic = await first('insert into requirement_topics(project_id,title,created_by,created_at,updated_at) values($1,$2,$3,now(),now()) returning code', [project.id, title, user.id]);
    const req = await first("insert into requirements(feature_id,title,current_revision,state,owner_principal_id) values($1,$2,1,'draft',$3) returning id,code", [feature.id, title, user.id]);
    await first("insert into requirement_revisions(requirement_id,revision,summary,acceptance_criteria,created_at) values($1,1,'init','[]',now())", [req.id]);
    const binding = { ...actor, topicCode: topic.code, requirementCode: req.code };
    const capture = async (kind, text) => memory.capture({ ...binding, ...await memory.inspect(binding), sessionId: topic.code,
      eventId: kind, sourceText: text, parts: [{ kind, text }] });
    await capture('discussion', '我建议支付回调超时后自动幂等重试三次');
    const receipt = await capture('adopt', '确认采纳：支付回调超时后自动幂等重试三次');
    return { binding, source: receipt.items[0].source };
  }

  async function assertVisibility(source, visible) {
    const reads = {
      latest: [await digests.readLatest(actor)],
      sources: await memory.readSources({ ...actor, scope: 'project', sources: [source] }),
      search: await memory.search({ ...actor, scope: 'project', query: source }),
      brief: await memory.brief({ ...actor, scope: 'project' }),
    };
    for (const [entry, rows] of Object.entries(reads)) {
      assert.equal(rows.some(row => row?.source === source), visible, entry);
    }
  }
  return { actor, memory, digests, decision, assertVisibility };
}

test('later native decisions and requirement revisions invalidate every current digest entry while historical evidence remains readable',
  { skip: !baseUrl }, async () => withIntegrityFixture(baseUrl, 'digestdecision', async db => {
    const f = await setup(db);
    for (const change of ['decision', 'revision']) {
      const { source, binding } = await f.decision(change);
      const digest = await f.digests.refresh(f.actor, () => `- 支付回调采用重试 [source: ${source}]`);
      await f.assertVisibility(digest.source, true);
      const result = change === 'decision'
        ? await createRequirementCollaborationUseCases(db).addTopicEntry({ ...binding, entryType: 'decision', content: '采用新的支付回调策略' })
        : await createRequirementUseCases(db).updateRequirement({ ...binding, title: '下一版支付需求' });
      assert.equal(result.ok, true);
      await f.assertVisibility(digest.source, false);
      const history = await f.memory.readSources({ ...f.actor, scope: 'project', sources: [source] });
      assert.equal(history[0]?.source, source);
    }
  }));

test('digest citations survive moving beyond the generation shortlist, including while a summary is being generated',
  { skip: !baseUrl }, async () => withIntegrityFixture(baseUrl, 'digestshortlist', async db => {
    const f = await setup(db);
    const requirements = createRequirementDocumentUseCases(db);
    const documents = createProjectDocumentUseCases(db);
    const materialFields = { moduleKey: 'Fixture module', title: '支付规则', summary: '支付规则', content: '支付回调采用重试。' };
    const doc = await requirements.createDocument({ ...f.actor, ...materialFields });
    assert.equal(doc.ok, true);
    const { source } = await f.decision('支付决定');
    const digest = await f.digests.refresh(f.actor, async candidates => {
      const material = candidates.find(item => item.kind === 'project_material');
      assert.ok(material);
      for (let i = 0; i < 13; i++) {
        await f.decision(`其他议题 ${i}`);
        // The catalog orders project/ paths ahead of the already cited requirement/ path.
        const added = await documents.createDocument({ ...f.actor, kind: 'doc', title: `资料 ${i}`, content: '其他项目资料。' });
        assert.equal(added.ok, true);
      }
      return `- 支付规则与支付决定 [source: ${source}] [source: ${material.source}]`;
    });
    await f.assertVisibility(digest.source, true);
    const revised = await requirements.reviseDocument({ ...materialFields, documentCode: doc.data.document_code,
      principalCode: f.actor.principalCode, content: '新版规则', changeSummary: '更新规则' });
    assert.equal(revised.ok, true);
    await f.assertVisibility(digest.source, false);
  }));

test('digest lexical matches beyond the first 48 terms use the digest creation date for hard bounds',
  { skip: !baseUrl }, async () => withIntegrityFixture(baseUrl, 'digestlexdate', async db => {
    const f = await setup(db);
    const text = Array.from({ length: 60 }, (_, i) => `term${i}`).join(' ') + ' escrow monthly reconciliation';
    const doc = await createProjectDocumentUseCases(db).createDocument({ ...f.actor, kind: 'doc', title: 'Ledger', content: text });
    assert.equal(doc.ok, true);
    const digest = await f.digests.refresh(f.actor, ([candidate]) => `${text} [source: ${candidate.source}]`);
    const search = async dates => (await f.memory.search({ ...f.actor, scope: 'project', query: 'escrow reconciliation', ...dates }))
      .some(item => item.source === digest.source);
    assert.equal(await search({ dateFrom: digest.createdAt, dateTo: digest.createdAt }), true);
    assert.equal(await search({ dateTo: new Date(Date.parse(digest.createdAt) - 1).toISOString() }), false);
    assert.equal(await search({ dateFrom: new Date(Date.parse(digest.createdAt) + 1).toISOString() }), false);
  }));
