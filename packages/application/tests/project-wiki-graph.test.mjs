import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { schema } from '@team-synergy/persistence';
import { withIntegrityFixture } from '../../../scripts/orphan-fixture.mjs';
import {
  createArchitectureDocumentUseCases,
  createMemoryExperienceUseCases,
  createMemorySliceUseCases,
  createProjectDocumentUseCases,
  createProjectMemoryDigestUseCases,
  createProjectWikiGraphUseCases,
  createRequirementDocumentUseCases,
  createTestingUseCases,
  extractMaterialWikiReferences,
  extractMaterialWikiReferencesDetailed,
} from '../dist/index.js';

const database = process.env.TSP_TEST_DATABASE_URL;

function unwrap(result) {
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.data;
}

test('extractMaterialWikiReferences parses double links, anchors, routes and citations while skipping fenced code and external spoofed routes', () => {
  const projectCode = '19Q4K7PDARXQ9JHW6R6F';
  const codeA = '5CBB6HKH8215XVB1743E';
  const codeB = 'VAJHGYEYAQSNZYD74523';
  const codeC = 'RYTBHK85DMP8GP6HEP69';
  const md = [
    '# 退款设计',
    `请参考 [[requirement/${codeA}.md#退款超时规则|退款规则]] 与 [[${codeB}#第3节]]。`,
    `同时关联 [[支付架构说明]] 和 [架构详情](/projects/${projectCode}/overview?tab=architecture&document=${codeC}#拓扑)。`,
    `站外伪装链接 [伪装路由](https://evil.example.com/projects/${projectCode}/documents?document=${codeB}) 与 [协议相对](//evil.example.com/projects/${projectCode}/documents?document=${codeB}) 不应提取。`,
    `背景依据见 [source: ${codeA}]。`,
    '```markdown',
    `这段代码块里的 [[${codeB}]] 与 [source: ${codeC}] 不应被误提取。`,
    '```',
  ].join('\n');

  const refs = extractMaterialWikiReferences(md);
  assert.equal(refs.length, 5);
  assert.deepEqual(refs[0], {
    targetKind: 'path',
    materialSourceKind: 'requirement',
    target: codeA,
    anchor: '退款超时规则',
    line: 2,
    excerpt: `请参考 [[requirement/${codeA}.md#退款超时规则|退款规则]] 与 [[${codeB}#第3节]]。`,
  });
  assert.equal(refs[1].targetKind, 'code');
  assert.equal(refs[1].target, codeB);
  assert.equal(refs[1].anchor, '第3节');
  assert.equal(refs[2].targetKind, 'title');
  assert.equal(refs[2].target, '支付架构说明');
  assert.equal(refs[3].targetKind, 'route');
  assert.equal(refs[3].materialSourceKind, 'architecture');
  assert.equal(refs[3].routeProjectCode, projectCode);
  assert.equal(refs[3].target, codeC);
  assert.equal(refs[3].anchor, '拓扑');
  assert.equal(refs[4].targetKind, 'code');
  assert.equal(refs[4].target, codeA);

  // Cap at 100 deduplicated references per revision (WIKI-02-2)
  const many = Array.from({ length: 130 }, (_, idx) => `[[标题引用_${idx + 1}]]`).join('\n');
  const manyDetailed = extractMaterialWikiReferencesDetailed(many);
  assert.equal(manyDetailed.refs.length, 100);
  assert.equal(manyDetailed.truncated, true);

  // Long Chinese titles/anchors/excerpts must fit strictly under PostgreSQL's 64 KiB JSON cache CHECK constraint (P1-2)
  const longChinese = Array.from({ length: 100 }, (_, idx) => {
    const title = `中文超长技术架构与退款状态机规范文档标题_${String(idx).padStart(3, '0')}_${'甲乙丙丁戊己庚辛壬癸'.repeat(16)}`;
    const anchor = `第${idx}节_${'子章节锚点说明'.repeat(10)}`;
    return `正文上下文说明_${'详细业务背景与排障上下文内容'.repeat(8)} [[${title}#${anchor}]]`;
  }).join('\n');
  const boundedChinese = extractMaterialWikiReferencesDetailed(longChinese);
  assert.ok(boundedChinese.refs.length > 0);
  assert.ok(Buffer.byteLength(JSON.stringify(boundedChinese.refs), 'utf8') <= 60_000);
  assert.equal(boundedChinese.truncated, true);
});

test('PG-first project Wiki graph builds hierarchy, extracted links, manual links with drift, pruning and 1-2 hop traversal', { skip: !database }, async () =>
  withIntegrityFixture(database, 'wikigraphproj', async db => {
    const q = async (text, values = []) => (await db.$client.query(text, values)).rows[0];
    const projectA = await q("select id,code from projects where name='Fixture A'");
    const projectB = await q("select id,code from projects where name='Fixture B'");
    const owner = await q("select id,code from users where account='integrity.fixture'");
    const viewer = await q("insert into users(account,display_name,created_at) values('wiki.viewer','Viewer',now()) returning id,code");
    await q("insert into members(project_id,principal_id,role,display_name,created_at) values($1,$2,'viewer','Viewer',now())", [projectA.id, viewer.id]);

    const actor = { principalCode: owner.code, projectCode: projectA.code };
    const viewerActor = { principalCode: viewer.code, projectCode: projectA.code };
    const docs = createProjectDocumentUseCases(db);
    const reqDocs = createRequirementDocumentUseCases(db);
    const archDocs = createArchitectureDocumentUseCases(db);
    const testing = createTestingUseCases(db);
    const memory = createMemorySliceUseCases(db);
    const digests = createProjectMemoryDigestUseCases(db);
    const wiki = createProjectWikiGraphUseCases(db);

    const mod = await q("insert into project_modules(project_id,name,created_at,updated_at) values($1,'支付模块',now(),now()) returning code", [projectA.id]);
    const reqDoc = unwrap(await reqDocs.createDocument({
      ...actor,
      moduleCode: mod.code,
      title: '退款需求规范',
      summary: '定义退款超期人工审核规则',
      content: '# 退款需求规范\n超过七天退款必须人工审核。',
      keywords: ['退款', '审核'],
    }));
    const reqCode = reqDoc.document_code;
    const archDoc = unwrap(await archDocs.createDocument({
      ...actor,
      title: '支付架构图',
      summary: '订单与退款核心服务拓扑',
      contentKind: 'mermaid',
      sourceContent: 'flowchart LR\nOrder --> Refund',
      notesMarkdown: [
        `架构实现对应需求 [[requirement/${reqCode}.md#超期规则]]，同时关联 [[退款运行指南]]。`,
        `审批流程细节补充见 [[requirement/${reqCode}.md#人工复核]]。`,
      ].join('\n'),
    }));
    const archCode = archDoc.document_code;
    const projDoc = unwrap(await docs.createDocument({
      ...actor,
      title: '退款运行指南',
      summary: '运维排障与退款开关说明',
      content: `# 退款运行指南\n参考架构 [支付架构](/projects/${projectA.code}/overview?tab=architecture&document=${archCode})。`,
    }));
    const projCode = projDoc.document_code;
    const testAsset = unwrap(await testing.createAsset({
      ...actor,
      input: {
        title: '退款测试策略',
        summary: '验证正常退款和超期审批',
        purpose: 'guide',
        storage_kind: 'markdown',
        content: `覆盖 [[${reqCode}]] 与 [[支付架构图]] 的核心边界。`,
      },
    }));
    const testCode = testAsset.code;

    // Create a long-Chinese document to verify cold extraction cache write never violates 64 KiB DB constraint (P1-2)
    const longBody = Array.from({ length: 100 }, (_, idx) =>
      `上下文_${'超长中文技术设计背景描述段落'.repeat(8)} [[长标题_${idx}_${'核心模块状态机流转规则'.repeat(12)}#锚点_${idx}_${'细节说明'.repeat(10)}]]`,
    ).join('\n');
    const longDoc = unwrap(await docs.createDocument({
      ...actor,
      title: '超长中文引用压测文档',
      summary: '验证缓存字节预算',
      content: longBody,
    }));

    // Create a project digest referencing the active project doc revision
    const revRow = await q('select code from project_document_revisions where document_id=(select id from project_documents where code=$1) and revision=1', [projCode]);
    const digest = await digests.refresh(actor, () => `- 【资料】退款开关与排障指南已登记 [source: ${revRow.code}]`);

    // Create a foreign doc in project B (must never be linkable or visible from project A)
    const foreignDoc = unwrap(await docs.createDocument({
      principalCode: owner.code,
      projectCode: projectB.code,
      title: '隔离项目机密文档',
      content: '不应出现在项目A图谱',
    }));
    const foreignCode = foreignDoc.document_code;

    const initial = await wiki.getProjectGraph(actor);
    assert.equal(initial.canWrite, true);
    assert.equal((await wiki.getProjectGraph(viewerActor)).canWrite, false);
    assert.ok(initial.nodes.some(n => n.key === `material:requirement:${reqCode}`));
    assert.ok(initial.nodes.some(n => n.key === `material:architecture:${archCode}`));
    assert.ok(initial.nodes.some(n => n.key === `material:project:${projCode}`));
    assert.ok(initial.nodes.some(n => n.key === `material:project:${longDoc.document_code}`));
    assert.ok(initial.nodes.some(n => n.key === `material:testing:${testCode}`));
    assert.ok(initial.nodes.some(n => n.key === `digest:${digest.source}`));
    assert.ok(!initial.nodes.some(n => n.code === foreignCode));
    assert.equal(initial.truncated, true); // due to longDoc bounded extraction

    // Verify deterministic extraction cache persisted per revision (including long Chinese doc)
    // AND hot cache reads preserve truncated=true even when byte-budget truncation stops below 100 links (P1-2 / P2-#2)
    const cacheCount = Number((await q('select count(*) from project_material_wiki_extractions where project_id=$1', [projectA.id])).count);
    assert.ok(cacheCount >= 5);
    const longCache = await q('select jsonb_array_length(links_json)::int as len from project_material_wiki_extractions where project_id=$1 and object_code=$2', [projectA.id, longDoc.document_code]);
    assert.ok(longCache.len > 0 && longCache.len < 100);
    const hotCached = await wiki.getProjectGraph(actor);
    assert.equal(hotCached.truncated, true);

    // Extracted edges: multi-anchor arch -> req preserved in edge.references (P2-1)
    const archToReq = initial.edges.find(e => e.origin === 'extracted' && e.source === `material:architecture:${archCode}` && e.target === `material:requirement:${reqCode}`);
    assert.ok(archToReq);
    assert.equal(archToReq.anchor, '超期规则');
    assert.ok(Array.isArray(archToReq.references) && archToReq.references.length === 2);
    assert.ok(archToReq.references.some(r => r.anchor === '人工复核'));
    assert.ok(initial.edges.some(e => e.origin === 'extracted' && e.source === `material:architecture:${archCode}` && e.target === `material:project:${projCode}`));
    assert.ok(initial.edges.some(e => e.origin === 'extracted' && e.source === `material:project:${projCode}` && e.target === `material:architecture:${archCode}`));
    assert.ok(initial.edges.some(e => e.origin === 'extracted' && e.relationType === 'summarizes' && e.target === `material:project:${projCode}`));

    // Live original readback works for project digest and material nodes (P2-2)
    const digestReadback = await wiki.readNodeSource({ ...actor, nodeKey: `digest:${digest.source}` });
    assert.match(digestReadback.body, /退款开关与排障指南/);
    assert.deepEqual(digestReadback.citations, [revRow.code]);
    for (const [kind, code, content] of [
      ['project', projCode, /参考架构/], ['requirement', reqCode, /超过七天/],
      ['architecture', archCode, /^架构实现对应需求/], ['testing', testCode, /核心边界/],
    ]) {
      const nodeKey = `material:${kind}:${code}`;
      const node = initial.nodes.find(item => item.key === nodeKey);
      const original = await wiki.readNodeSource({ ...viewerActor, nodeKey });
      for (const property of ['title', 'state', 'kind', 'revision', 'sourceCitation']) {
        assert.equal(original[property], node[property]);
      }
      assert.equal(original.nodeKey, nodeKey);
      assert.equal(original.truncated, false);
      assert.match(original.body, content);
    }
    for (const key of [`project:${foreignCode}`, `project:${revRow.code}`, `testing:${projCode}`, `project:${projCode}:1`]) {
      await assert.rejects(wiki.readNodeSource({ ...actor, nodeKey: `material:${key}` }), { code: 'wiki_link_endpoint_unavailable' });
    }

    // Viewer cannot create manual links
    await assert.rejects(wiki.createLink({
      ...viewerActor,
      sourceKind: 'material_testing',
      sourceCode: testCode,
      targetKind: 'material_project',
      targetCode: projCode,
      relationType: 'verifies',
    }), { code: 'project_forbidden' });

    // Cross-project endpoint is rejected
    await assert.rejects(wiki.createLink({
      ...actor,
      sourceKind: 'material_project',
      sourceCode: projCode,
      targetKind: 'material_project',
      targetCode: foreignCode,
      relationType: 'relates_to',
    }), { code: 'wiki_link_endpoint_unavailable' });

    // Self-loop is rejected
    await assert.rejects(wiki.createLink({
      ...actor,
      sourceKind: 'material_project',
      sourceCode: projCode,
      targetKind: 'material_project',
      targetCode: projCode,
      relationType: 'relates_to',
    }), { code: 'wiki_link_invalid' });

    // Create manual link & verify duplicate rejection
    const manual = await wiki.createLink({
      ...actor,
      sourceKind: 'material_testing',
      sourceCode: testCode,
      targetKind: 'material_project',
      targetCode: projCode,
      relationType: 'verifies',
      note: '回归用例覆盖运维切换场景',
    });
    assert.equal(manual.sourceRevisionDrift, false);
    assert.equal(manual.targetRevisionDrift, false);
    await assert.rejects(wiki.createLink({
      ...actor,
      sourceKind: 'material_testing',
      sourceCode: testCode,
      targetKind: 'material_project',
      targetCode: projCode,
      relationType: 'verifies',
    }), { code: 'wiki_link_exists' });

    // Upgrade target document r1 -> r2 -> r3: optimistic verify with expectedTargetRevision=2 keeps drift true (P2-1)
    unwrap(await docs.reviseDocument({
      ...actor,
      documentCode: projCode,
      baseRevision: 1,
      title: '退款运行指南',
      summary: '运维排障与退款开关说明 v2',
      content: '# 退款运行指南 v2\n已更新开关步骤。',
      changeSummary: '补充步骤',
    }));
    unwrap(await docs.reviseDocument({
      ...actor,
      documentCode: projCode,
      baseRevision: 2,
      title: '退款运行指南',
      summary: '运维排障与退款开关说明 v3',
      content: '# 退款运行指南 v3\n再次更新步骤。',
      changeSummary: '补充 v3',
    }));
    const afterUpgrade = await wiki.getProjectGraph(actor);
    const current = await wiki.readNodeSource({ ...actor, nodeKey: `material:project:${projCode}` });
    assert.equal(current.revision, 3);
    assert.notEqual(current.sourceCitation, revRow.code);
    assert.equal(current.sourceCitation, afterUpgrade.nodes.find(n => n.code === projCode).sourceCitation);
    assert.match(current.body, /再次更新步骤/);
    const driftedEdge = afterUpgrade.edges.find(e => e.linkCode === manual.code);
    assert.ok(driftedEdge);
    assert.equal(driftedEdge.targetObservedRevision, 1);
    assert.equal(driftedEdge.targetCurrentRevision, 3);
    assert.equal(driftedEdge.targetRevisionDrift, true);
    // And extracted route edge from projDoc -> archDoc disappeared because r2/r3 removed that link!
    assert.ok(!afterUpgrade.edges.some(e => e.origin === 'extracted' && e.source === `material:project:${projCode}` && e.target === `material:architecture:${archCode}`));
    // Also digest referencing rev 1 is pruned because rev 1 is no longer current (P1-1)!
    assert.ok(!afterUpgrade.nodes.some(n => n.key === `digest:${digest.source}`));

    // Confirming expectedTargetRevision=2 when current is r3 refreshes observed to 2 and preserves drift alert
    const partialVerified = await wiki.updateLink({
      ...actor,
      linkCode: manual.code,
      verifyRevisions: true,
      expectedTargetRevision: 2,
      note: '已复核 r2',
    });
    assert.equal(partialVerified.targetObservedRevision, 2);
    assert.equal(partialVerified.targetCurrentRevision, 3);
    assert.equal(partialVerified.targetRevisionDrift, true);

    const verified = await wiki.updateLink({
      ...actor,
      linkCode: manual.code,
      verifyRevisions: true,
      expectedTargetRevision: 3,
      note: '已复核 r3',
    });
    assert.equal(verified.targetObservedRevision, 3);
    assert.equal(verified.targetRevisionDrift, false);
    assert.equal(verified.note, '已复核 r3');

    // 1-hop vs 2-hop query_project_wiki_graph traversal + truncated neighbor edges strictly stay inside keptKeys (P1-4)
    const hop1 = await wiki.queryProjectGraph({ ...actor, path: `testing/${testCode}.md`, hops: 1, direction: 'out', includeHierarchy: false });
    assert.equal(hop1.seeds.length, 1);
    assert.ok(hop1.neighbors.some(n => n.node.code === projCode && n.hop === 1));
    assert.ok(hop1.neighbors.some(n => n.node.code === reqCode && n.hop === 1));
    assert.ok(hop1.edges.every(e => e.origin !== 'hierarchy'));

    const limited = await wiki.queryProjectGraph({ ...actor, path: `testing/${testCode}.md`, hops: 2, direction: 'out', includeHierarchy: false, limit: 1 });
    assert.equal(limited.neighbors.length, 1);
    assert.equal(limited.truncated, true);
    const retainedKeys = new Set([...limited.seeds.map(s => s.key), ...limited.neighbors.map(n => n.node.key)]);
    for (const neighbor of limited.neighbors) {
      assert.ok(neighbor.edges.every(edge => retainedKeys.has(edge.source) && retainedKeys.has(edge.target)));
    }

    // Archiving projDoc immediately prunes node, incident manual edge, and blocks readNodeSource (fail-closed)
    unwrap(await docs.reviseDocument({
      ...actor,
      documentCode: projCode,
      title: '支付网关说明',
      content: '已归档文档内容',
      status: 'archived',
      changeSummary: '归档项目资料',
    }));
    const afterArchive = await wiki.getProjectGraph(actor);
    assert.ok(!afterArchive.nodes.some(n => n.code === projCode));
    assert.ok(!afterArchive.edges.some(e => e.linkCode === manual.code));
    await assert.rejects(wiki.readNodeSource({ ...actor, nodeKey: `material:project:${projCode}` }), { code: 'wiki_link_endpoint_unavailable' });

    // Delete manual link soft-archives it
    await wiki.deleteLink({ ...actor, linkCode: manual.code });
    await assert.rejects(wiki.deleteLink({ ...actor, linkCode: manual.code }), { code: 'wiki_link_not_found' });

    const testSource = () => wiki.readNodeSource({ ...viewerActor, nodeKey: `material:testing:${testCode}` });
    unwrap(await testing.reviseAsset({ principalCode: owner.code, code: testCode,
      input: { base_revision: 1, change_summary: '单次执行', purpose: 'report', content: '不再属于资料库' } }));
    await assert.rejects(testSource(), { code: 'wiki_link_endpoint_unavailable' });
    const restored = unwrap(await testing.reviseAsset({ principalCode: owner.code, code: testCode,
      input: { base_revision: 2, change_summary: '抽取环境', purpose: 'environment', content: '可复用环境' } }));
    const environment = await testSource();
    assert.equal(environment.body, '可复用环境');
    assert.equal(environment.sourceCitation, restored.revision_code);
    await q("update users set status='disabled' where id=$1", [viewer.id]);
    await assert.rejects(testSource(), { code: 'memory_forbidden' });
    await q("update users set status='active' where id=$1", [viewer.id]);
    await q('delete from members where project_id=$1 and principal_id=$2', [projectA.id, viewer.id]);
    await assert.rejects(testSource(), { code: 'project_forbidden' });

    // Keep unused memory import clean via personal preference capture check in next test
    assert.ok(memory);
  }));

test('Wiki material reads stay inside the visible window without graph work, and cold extractions are bounded', { skip: !database }, async t =>
  withIntegrityFixture(database, 'wikigraphbodies', async db => {
    const query = (sql, params) => db.$client.query(sql, params).then(result => result.rows);
    const [project] = await query("select id,code from projects where name='Fixture A'");
    const [owner] = await query("select id,code from users where account='integrity.fixture'");
    const [viewer] = await query("insert into users(account,display_name,created_at) values('wiki.reader','Viewer',now()) returning id,code");
    await query("insert into members(project_id,principal_id,role,display_name,created_at) values($1,$2,'viewer','Viewer',now())", [project.id, viewer.id]);
    const actor = { principalCode: owner.code, projectCode: project.code };
    const wiki = createProjectWikiGraphUseCases(db);
    const docs = createProjectDocumentUseCases(db);
    const { document_code: code } = unwrap(await docs.createDocument({
      ...actor, title: '边界', content: '文'.repeat(7_999) + '🚀下一行',
    }));
    const addDocuments = (count, length) => query(`with docs as (
      insert into project_documents(project_id,title,content,created_by,created_at,updated_by,updated_at)
      select $1, '额外资料 ' || n, '[[边界]]' || repeat('a', $4), $2, now(), $2, now() from generate_series(1, $3::int) n
      returning id,title,content)
      insert into project_document_revisions(document_id,revision,title,content,change_summary,created_by,created_at)
      select id,1,title,content,'初稿',$2,now() from docs`, [project.id, owner.id, count, length]);
    const read = target => wiki.readNodeSource({ ...actor, nodeKey: `material:project:${target}` });

    // Count rows as well as statements. One unbounded SELECT can load an entire project.
    async function measure(label, operation) {
      const spies = new Map(), statements = [], batches = [];
      let rows = 0;
      function observe(client) {
        if (spies.has(client)) return;
        const original = client.query;
        spies.set(client, t.mock.method(client, 'query', async function (...args) {
          const result = await Reflect.apply(original, this, args);
          const text = args[0]?.text ?? args[0];
          if (/^select\b/i.test(text)) {
            statements.push(text);
            rows += result.rowCount;
            if (/substring/i.test(text) && args[1]?.includes(500_000)) batches.push(result.rowCount);
          }
          return result;
        }));
      }
      db.$client.on('acquire', observe);
      try {
        const result = await operation();
        t.diagnostic(`${label}: ${statements.length} SELECTs, ${rows} rows, ${batches.reduce((a, b) => a + b, 0)} extraction bodies, max batch ${Math.max(0, ...batches)}`);
        return { result, statements, rows, batches };
      } finally {
        db.$client.off('acquire', observe);
        for (const spy of spies.values()) spy.mock.restore();
      }
    }
    const one = await measure('1 document', () => read(code));
    await addDocuments(99, 50_000);
    const many = await measure('100 documents', () => read(code));
    for (const { result } of [one, many]) {
      assert.equal(result.body, '文'.repeat(7_999));
      assert.equal(result.truncated, true);
    }
    assert.deepEqual(await query('select 1 from project_material_wiki_extractions where project_id=$1', [project.id]), []);
    // Pre-warm both connections so connection setup does not serialize a cold read.
    await Promise.all([query('select 1'), query('select 1')]);
    const cold = await measure('2 simultaneous cold graphs', () => Promise.all([
      wiki.getProjectGraph(actor), wiki.getProjectGraph({ ...actor, principalCode: viewer.code }),
    ]));
    const hot = await measure('warm graph', () => wiki.getProjectGraph(actor));
    assert.deepEqual(cold.result.map(graph => graph.canWrite), [true, false]);
    for (const graph of cold.result) {
      assert.equal(graph.counts.materials, 100);
      assert.equal(graph.counts.extractedEdges, 99);
      assert.deepEqual(graph.nodes, hot.result.nodes);
      assert.deepEqual(graph.edges, hot.result.edges);
    }
    assert.deepEqual(hot.batches, []);
    assert.equal(hot.statements.some(sql => /pg_try_advisory_xact_lock/i.test(sql)), false);
    unwrap(await docs.reviseDocument({ ...actor, documentCode: code, title: '边界', baseRevision: 1,
      content: '文'.repeat(8_000), changeSummary: '刚好到达正文上限' }));
    const exact = await read(code);
    assert.equal(exact.body, '文'.repeat(8_000));
    assert.equal(exact.truncated, false);
    await addDocuments(401, 10);
    const ordered = await query('select code from project_documents where project_id=$1 order by code', [project.id]);
    assert.equal(ordered.length, 501);
    assert.equal((await read(ordered[499].code)).nodeKey, `material:project:${ordered[499].code}`);
    await assert.rejects(read(ordered[500].code), { code: 'wiki_link_endpoint_unavailable' });

    for (const { statements } of [one, many]) {
      assert.ok(statements.length > 0);
      const unrelated = /project_material_wiki_extractions|memory_experiences|project_wiki_links|requirement_documents|test_assets|architecture_documents/i;
      assert.equal(statements.find(sql => unrelated.test(sql)), undefined);
    }
    assert.equal(one.statements.length, many.statements.length);
    assert.equal(one.rows, many.rows);
    assert.equal(cold.batches.reduce((total, count) => total + count, 0), 100);
    assert.ok(cold.batches.length > 1 && Math.max(...cold.batches) <= 16);
  }));

test('Wiki bare codes must identify one project object or revision, while typed paths and free text stay usable', { skip: !database }, async () =>
  withIntegrityFixture(database, 'wikicodes', async db => {
    const q = (sql, values) => db.$client.query(sql, values).then(result => result.rows[0]);
    const owner = await q("select id,code from users where account='integrity.fixture'");
    const project = await q("select id,code from projects where name='Fixture A'");
    const other = await q("select id from projects where name='Fixture B'");
    const actor = { principalCode: owner.code, projectCode: project.code };
    const wiki = createProjectWikiGraphUseCases(db);
    const docs = createProjectDocumentUseCases(db);
    const code = letter => letter.repeat(20);
    async function native(letter, revisions) {
      const { id } = await q(`insert into project_documents(project_id,code,title,content,revision,created_by,created_at,updated_by,updated_at)
        values($1,$2,'Native','Native body',$3,$4,now(),$4,now()) returning id`, [project.id, code(letter), revisions.length, owner.id]);
      await q(`insert into project_document_revisions(document_id,code,revision,title,content,change_summary,created_by,created_at)
        select $1,c,n,'Native','Native body','Test',$2,now() from unnest($3::text[]) with ordinality as rev(c,n)`,
      [id, owner.id, revisions.map(code)]);
    }
    async function requirement(letter, revisions, state = 'active', projectId = project.id) {
      const { id } = await q(`insert into requirement_documents(project_id,code,module_key,title,current_revision,state,owner_principal_id,created_at,updated_at)
        values($1,$2,'test','Requirement',$3,$4,$5,now(),now()) returning id`, [projectId, code(letter), revisions.length, state, owner.id]);
      await q(`insert into requirement_document_revisions(document_id,code,revision,summary,content,change_summary,created_by,created_at)
        select $1,c,n,'Requirement','Requirement body','Test',$2,now() from unnest($3::text[]) with ordinality as rev(c,n)`,
      [id, owner.id, revisions.map(code)]);
    }
    await native('A', ['B', 'D', 'E']);
    await requirement('A', ['B', 'E']); // Same object, historical and current codes in another table.
    await native('G', ['H']);
    await requirement('J', ['H', 'M']); // Current vs historical.
    await native('M', ['V']); // Object vs current revision.
    await native('P', ['Q']);
    await requirement('N', ['Q'], 'archived');
    await native('T', ['R']);
    await requirement('S', ['R'], 'active', other.id); // Outside the project cannot create ambiguity.
    const digest = await createProjectMemoryDigestUseCases(db).refresh(actor, () => '- 【资料】Native [source: ' + code('R') + ']');
    await q('update project_memory_digests set code=$1 where code=$2', [code('V'), digest.source]);
    const ambiguous = ['A', 'B', 'E', 'H', 'M', 'Q', 'V'].map(code);
    const create = async (title, content) => 'material:project:' + unwrap(await docs.createDocument({ ...actor, title, content })).document_code;
    const bare = await create('Bare references', ambiguous.map(value => `[source: ${value}]`).join('\n'));
    const typed = await create('Typed references', `[[project/${code('A')}.md]]\n[[requirement/${code('A')}.md]]`);
    const unique = await create('Unique references', `[source: ${code('D')}]\n[source: ${code('R')}]`);
    const expected = ['project', 'requirement'].map(kind => `material:${kind}:${code('A')}`);
    for (const graph of [await wiki.getProjectGraph(actor), await wiki.getProjectGraph(actor)]) {
      const outgoing = key => graph.edges.filter(edge => edge.source === key && edge.origin === 'extracted');
      assert.equal(outgoing('digest:' + code('V'))[0]?.target, 'material:project:' + code('T'));
      assert.deepEqual(outgoing(bare).map(edge => edge.target), []);
      assert.deepEqual(outgoing(typed).map(edge => edge.target).sort(), expected);
      assert.equal(outgoing(unique).length, 2);
      assert.equal(outgoing(unique).find(edge => edge.target === expected[0])?.targetObservedRevision, 2);
      assert.ok(outgoing(unique).some(edge => edge.target === 'material:project:' + code('T')));
    }
    for (const sourceCitation of ambiguous) {
      assert.deepEqual((await wiki.queryProjectGraph({ ...actor, sourceCitation })).seeds, [], sourceCitation);
    }
    const direct = await wiki.queryProjectGraph({ ...actor, sourceCitation: code('R') });
    assert.deepEqual(direct.seeds.map(node => node.key), ['material:project:' + code('T')]);
    const free = await wiki.queryProjectGraph({ ...actor, query: code('A') });
    assert.deepEqual(free.seeds.slice(0, 2).map(node => node.key).sort(), expected);
    assert.deepEqual(free.seeds.slice(2).map(node => node.key).sort(), [bare, typed].sort());
    for (const [index, kind] of ['project', 'requirement'].entries()) {
      const [seed] = (await wiki.queryProjectGraph({ ...actor, path: `${kind}/${code('A')}.md` })).seeds;
      assert.equal(seed.key, expected[index]);
      const original = await wiki.readNodeSource({ ...actor, nodeKey: seed.key });
      assert.equal(original.body, index === 0 ? 'Native body' : 'Requirement body');
      assert.equal(original.sourceCitation, code('E'));
    }
  }));

test('Wiki waiting for cold extraction refreshes a test guide withdrawn during the wait', { skip: !database }, async () =>
  withIntegrityFixture(database, 'wikiwait', async (db, databaseUrl) => {
    const { waitForBlockedQuery } = await import('./test-db.mjs');
    const q = (sql, values) => db.$client.query(sql, values).then(result => result.rows[0]);
    const project = await q("select id,code from projects where name='Fixture A'");
    const owner = await q("select code from users where account='integrity.fixture'");
    const actor = { principalCode: owner.code, projectCode: project.code };
    const wiki = createProjectWikiGraphUseCases(db);
    const stable = unwrap(await createProjectDocumentUseCases(db).createDocument({ ...actor, title: 'Stable', content: 'Original body' }));
    const diagram = unwrap(await createArchitectureDocumentUseCases(db).createDocument({ ...actor,
      title: 'Diagram', contentKind: 'mermaid', sourceContent: 'graph LR\nA-->B', notesMarkdown: 'Old notes' }));
    await wiki.getProjectGraph(actor); // Warm a stable document and an architecture revision.
    const guide = unwrap(await createTestingUseCases(db).createAsset({ ...actor,
      input: { title: 'Old guide', purpose: 'guide', storage_kind: 'markdown', content: 'Old body' } }));
    const nodeKey = 'material:testing:' + guide.code;
    const holder = new Client({ connectionString: databaseUrl });
    await holder.connect();
    let pending;
    try {
      await holder.query("set lock_timeout='3s'");
      await holder.query('select pg_advisory_lock(hashtext($1)::bigint)', ['project-wiki-extraction:' + project.id]);
      let done = false;
      pending = wiki.getProjectGraph(actor).finally(() => { done = true; });
      await waitForBlockedQuery(holder, null, () => done);
      const writer = drizzle(holder, { schema });
      unwrap(await createTestingUseCases(writer).reviseAsset({ principalCode: owner.code, code: guide.code, input: {
        base_revision: 1, change_summary: 'Now execution evidence', purpose: 'report', content: 'Report body',
      } }));
      unwrap(await createArchitectureDocumentUseCases(writer).reviseDocument({ ...actor, documentCode: diagram.document_code,
        baseRevision: 1, changeSummary: 'New link', notesMarkdown: '[[Stable]]' }));
    } finally {
      await holder.end();
    }
    const graph = await pending;
    await assert.rejects(wiki.readNodeSource({ ...actor, nodeKey }), { code: 'wiki_link_endpoint_unavailable' });
    assert.equal(graph.nodes.some(node => node.key === nodeKey), false);
    assert.equal(await q('select 1 from project_material_wiki_extractions where object_code=$1', [guide.code]), undefined);
    const diagramKey = 'material:architecture:' + diagram.document_code;
    assert.equal(graph.nodes.find(node => node.key === diagramKey)?.revision, 2);
    assert.ok(graph.edges.some(edge => edge.source === diagramKey && edge.target === 'material:project:' + stable.document_code));
  }));

test('Personal memory tree strictly isolates accounts and enforces live project ACL on experience one-way jump refs', { skip: !database }, async () =>
  withIntegrityFixture(database, 'wikigraphpersonal', async db => {
    const q = async (text, values = []) => (await db.$client.query(text, values)).rows[0];
    const projectA = await q("select id,code from projects where name='Fixture A'");
    const owner = await q("select id,code from users where account='integrity.fixture'");
    const member = await q("insert into users(account,display_name,created_at) values('wiki.personal.member','Member',now()) returning id,code");
    await q("insert into members(project_id,principal_id,role,display_name,created_at) values($1,$2,'member','Member',now())", [projectA.id, member.id]);

    const ownerActor = { principalCode: owner.code, projectCode: projectA.code };
    const memberActor = { principalCode: member.code, projectCode: projectA.code };
    const docs = createProjectDocumentUseCases(db);
    const memory = createMemorySliceUseCases(db);
    const experiences = createMemoryExperienceUseCases(db);
    const wiki = createProjectWikiGraphUseCases(db);

    const doc = unwrap(await docs.createDocument({
      ...ownerActor,
      title: '支付部署手册',
      summary: '连接池配置说明',
      content: 'Gateway v2.1 连接超时：调大连接池上限至 50 可恢复。',
    }));
    const docCode = doc.document_code;
    const rev = await q('select code from project_document_revisions where document_id=(select id from project_documents where code=$1) and revision=1', [docCode]);

    // Member captures 1 global preference, 1 project preference, and 1 personal experience citing doc
    await memory.capture({
      ...memberActor,
      sessionId: 'sess-1',
      eventId: 'ev-global',
      sourceText: '在所有项目中，我都习惯回复先给结论再给行号',
      parts: [{ kind: 'preference', text: '在所有项目中，我都习惯回复先给结论再给行号', applicability: 'account' }],
    });
    await memory.capture({
      ...memberActor,
      sessionId: 'sess-1',
      eventId: 'ev-proj',
      sourceText: '这个项目测试用单并发执行',
      parts: [{ kind: 'preference', text: '这个项目测试用单并发执行', applicability: 'project' }],
    });
    await experiences.propose({
      ...memberActor,
      scope: 'personal',
      eventId: 'exp-1',
      conditions: { system: 'Gateway', version: 'v2.1', symptom: '连接超时' },
      recommendation: '调大连接池上限至 50',
      observation: '调大连接池上限至 50 可恢复',
      evidence: [{ kind: 'memory', source: rev.code, quote: '调大连接池上限至 50 可恢复' }],
    });
    // Also propose a project experience and test recall pause policy (WIKI-06-4) + source invalidation (P1-1)
    await experiences.propose({
      ...ownerActor,
      scope: 'project',
      eventId: 'exp-proj-1',
      conditions: { system: 'Gateway', version: 'v2.1', symptom: '连接超时' },
      recommendation: '调大连接池上限至 50',
      observation: '调大连接池上限至 50 可恢复',
      evidence: [{ kind: 'memory', source: rev.code, quote: '调大连接池上限至 50 可恢复' }],
    });

    // Default experience_recall_enabled=false excludes project experiences from Agent queryProjectGraph (WIKI-06-4)
    const sharedDefaultOff = await wiki.queryProjectGraph({ ...ownerActor, query: 'Gateway', hops: 1, includeHierarchy: false });
    assert.ok(!sharedDefaultOff.seeds.some(n => n.kind === 'project_experience'));

    // Enable project experience recommendations -> project experience is visible; member's personal memories remain strictly excluded
    await q('update projects set experience_recall_enabled=true where id=$1', [projectA.id]);
    const sharedBeforePause = await wiki.queryProjectGraph({ ...ownerActor, query: 'Gateway', hops: 1, includeHierarchy: false });
    const projExpSeed = sharedBeforePause.seeds.find(n => n.kind === 'project_experience');
    assert.ok(projExpSeed);
    assert.ok(!sharedBeforePause.seeds.some(n => n.kind.startsWith('personal_')));
    const docEdges = sharedBeforePause.edges.filter(edge => edge.source === projExpSeed.key && edge.target === `material:project:${docCode}`);
    assert.deepEqual(docEdges.map(edge => edge.relationType), ['references']);

    // Live original readback succeeds for memory-backed ('context' outcome) project experiences (P1-#1 / WIKI-05-3)
    const expReadback = await wiki.readNodeSource({ ...ownerActor, nodeKey: projExpSeed.key });
    assert.match(expReadback.body, /调大连接池上限至 50/);
    assert.doesNotMatch(expReadback.body, /实测观察/);
    assert.equal(expReadback.evidence?.length, 1);
    assert.equal(expReadback.evidence[0].source, rev.code);
    assert.equal(expReadback.evidence[0].outcome, 'context');

    // Legacy IDs must be resolved to the same actor for the graph, exact query and nested experience read.
    await q("update projects set legacy_code='wiki-old-project' where id=$1", [projectA.id]);
    await q("update users set legacy_code='wiki-old-owner' where code=$1", [ownerActor.principalCode]);
    const legacy = { principalCode: ' wiki-old-owner ', projectCode: 'wiki-old-project' };
    const nodeKey = `material:project:${docCode}`;
    assert.equal((await wiki.readNodeSource({ ...legacy, nodeKey })).sourceCitation, rev.code);
    assert.ok((await wiki.getProjectGraph(legacy)).nodes.some(node => node.key === projExpSeed.key));
    assert.equal((await wiki.queryProjectGraph({ ...legacy, nodeKey: projExpSeed.key })).seeds[0]?.key, projExpSeed.key);
    assert.equal((await wiki.readNodeSource({ ...legacy, nodeKey: projExpSeed.key })).body, expReadback.body);
    await assert.rejects(wiki.readNodeSource({ ...legacy, principalCode: 'wiki-unknown', nodeKey }), { code: 'memory_forbidden' });

    // Pause project experience recommendations again -> queryProjectGraph excludes paused project experiences (WIKI-06-4)
    await q('update projects set experience_recall_enabled=false where id=$1', [projectA.id]);
    const sharedPaused = await wiki.queryProjectGraph({ ...ownerActor, path: `project/${docCode}.md`, hops: 2, includeHierarchy: false });
    assert.ok(!sharedPaused.neighbors.some(n => n.node.kind === 'project_experience'));
    await q('update projects set experience_recall_enabled=true where id=$1', [projectA.id]);

    // Owner/admin cannot see member's personal tree items (WIKI-04-1)
    const ownerTree = await wiki.getPersonalGraph({ principalCode: owner.code });
    assert.equal(ownerTree.counts.globalPreferences, 0);
    assert.equal(ownerTree.counts.personalExperiences, 0);

    // Member sees both preferences + personal experience with readable one-way jump ref
    const memberTree = await wiki.getPersonalGraph({ principalCode: member.code });
    assert.equal(memberTree.counts.globalPreferences, 1);
    assert.equal(memberTree.counts.projectPreferences, 1);
    assert.equal(memberTree.counts.personalExperiences, 1);
    const expNode = memberTree.nodes.find(n => n.kind === 'personal_experience');
    assert.ok(expNode);
    assert.equal(expNode.projectRefs?.length, 1);
    assert.equal(expNode.projectRefs[0].readable, true);
    assert.equal(expNode.projectRefs[0].nodeKey, `material:project:${docCode}`);
    assert.equal(expNode.projectRefs[0].title, '支付部署手册');
    assert.equal(expNode.projectRefs[0].outcome, 'context');
    assert.equal(expNode.projectRefs[0].requiresReview, undefined);

    // Revoke member access from project A: member still owns their personal tree, project group is de-identified,
    // ref metadata is stripped, observation excerpt is suppressed from summary, and state downgrades to needs_review (P1-#2)
    await q('delete from members where project_id=$1 and principal_id=$2', [projectA.id, member.id]);
    await q("update projects set member_policy='private' where id=$1", [projectA.id]);
    const afterRevoke = await wiki.getPersonalGraph({ principalCode: member.code });
    const expAfter = afterRevoke.nodes.find(n => n.kind === 'personal_experience');
    assert.ok(expAfter);
    assert.equal(expAfter.projectName, '历史项目');
    assert.ok(afterRevoke.nodes.filter(node => node.projectCode === projectA.code).every(node => node.historicalProject));
    assert.equal(expAfter.projectRefs[0].historicalProject, true);
    assert.equal(expAfter.state, 'needs_review');
    assert.match(expAfter.summary, /调大连接池上限至 50/);
    assert.ok(!expAfter.summary.includes('可恢复'));
    assert.equal(expAfter.projectRefs[0].readable, false);
    assert.equal(expAfter.projectRefs[0].projectName, '历史项目');
    assert.equal(expAfter.projectRefs[0].nodeKey, undefined);
    assert.equal(expAfter.projectRefs[0].title, undefined);
    assert.equal(expAfter.projectRefs[0].quote, '');
    assert.equal(expAfter.projectRefs[0].outcome, 'context');
    assert.equal(expAfter.projectRefs[0].requiresReview, true);

    // Archiving the supporting doc immediately prunes the project experience whose lead evidence disappeared (P1-1)
    // and blocks live original readback fail-closed
    unwrap(await docs.reviseDocument({
      ...ownerActor,
      documentCode: docCode,
      title: '支付部署手册',
      content: '已归档部署手册',
      status: 'archived',
      changeSummary: '归档支撑经验的文档',
    }));
    const afterDocArchive = await wiki.getProjectGraph(ownerActor);
    assert.ok(!afterDocArchive.nodes.some(n => n.kind === 'project_experience'));
    await assert.rejects(wiki.readNodeSource({ ...ownerActor, nodeKey: projExpSeed.key }), { code: 'wiki_link_endpoint_unavailable' });
  }));

for (const [scope, size] of [['personal', 50], ['project', 12]]) {
  test(`${scope} graph revalidates shared discussion evidence once, even for ${size} experiences`, { skip: !database }, async t =>
    withIntegrityFixture(database, 'wikigraphexp' + scope, async db => {
      const { rows: [actor] } = await db.$client.query(`select u.code as "principalCode", p.code as "projectCode"
        from users u, projects p where u.account='integrity.fixture' and p.name='Fixture A'`);
      const memory = createMemorySliceUseCases(db);
      const experiences = createMemoryExperienceUseCases(db);
      const wiki = createProjectWikiGraphUseCases(db);
      const text = 'Gateway ' + Array.from({ length: size }, (_, i) => 'v' + i).join(' ') + ' 连接超时后刷新可以恢复。';
      const event = await memory.capture({ ...actor, sessionId: 'wiki', eventId: 'public', sourceText: text,
        parts: [{ kind: 'discussion', text }] });
      const source = event.items[0].source;
      const propose = index => experiences.propose({ ...actor, scope, eventId: 'exp-' + index,
        conditions: { system: 'Gateway', version: 'v' + index, symptom: '连接超时' }, recommendation: '刷新',
        observation: '刷新可以恢复', evidence: [{ kind: 'memory', source, quote: '连接超时' }] });
      const read = () => scope === 'personal' ? wiki.getPersonalGraph(actor) : wiki.getProjectGraph(actor);
      async function measure(count) {
        let calls = 0, statements = 0, spy;
        db.$client.once('acquire', client => {
          const query = client.query;
          spy = t.mock.method(client, 'query', function (...args) {
            calls++;
            if (/^select\b/i.test(args[0]?.text ?? args[0])) statements++;
            return Reflect.apply(query, this, args);
          });
        });
        const graph = await read().finally(() => spy?.mock.restore());
        const nodes = graph.nodes.filter(node => node.kind === scope + '_experience');
        assert.equal(nodes.length, count);
        assert.ok(nodes.every(node => node.summary.includes('刷新可以恢复')));
        if (scope === 'personal') {
          assert.ok(nodes.every(node => node.projectRefs[0].readable && node.projectRefs[0].nodeKey === `decision:${source}` &&
            node.projectRefs[0].outcome === 'context'));
        } else {
          assert.equal(graph.edges.filter(edge => edge.target === `decision:${source}` && edge.relationType === 'references').length, count);
        }
        assert.ok(statements > 0);
        t.diagnostic(`${count} ${scope} experiences: ${statements} SELECTs, ${calls} statements including transaction control`);
        return { statements, calls };
      }
      await propose(0);
      if (scope === 'project') await read(); // warm the material extraction cache
      const one = await measure(1);
      for (let index = 1; index < size; index++) await propose(index);
      const many = await measure(size);
      assert.equal(many.statements, one.statements);
      assert.equal(many.calls, one.calls);
      // A previous import may have attached a stale version to one claim.
      // Deduplicating the source read must not deduplicate its checks.
      const { rows: [revision] } = await db.$client.query(`update memory_experience_evidence e
        set source_version = 'superseded' from memory_experience_revisions r
        where e.revision_id = r.id and e.id = (select min(id) from memory_experience_evidence where source=$1)
        returning r.code`, [source]);
      const next = await read();
      const nodes = next.nodes.filter(node => node.kind === scope + '_experience');
      assert.equal(nodes.filter(node => node.summary.includes('刷新可以恢复')).length, size - 1);
      const expired = nodes.find(node => node.sourceCitation === revision.code);
      if (scope === 'project') assert.equal(expired, undefined);
      else {
        assert.equal(expired.state, 'needs_review');
        assert.equal(expired.projectRefs[0].readable, false);
        assert.equal(expired.projectRefs[0].quote, '');
        assert.equal(expired.projectRefs[0].nodeKey, undefined);
      }
    }));
}
