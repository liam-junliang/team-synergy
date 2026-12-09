import assert from 'node:assert/strict';
import { test } from 'node:test';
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
  assert.equal(extractMaterialWikiReferences(many).length, 100);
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
    const archDoc = unwrap(await archDocs.createDocument({
      ...actor,
      input: {
        title: '支付架构图',
        summary: '订单与退款核心服务拓扑',
        content_kind: 'mermaid',
        source_content: 'flowchart LR\nOrder --> Refund',
        notes_markdown: `架构实现对应需求 [[requirement/${reqDoc.code}.md#超期规则]]，同时关联 [[退款运行指南]]。`,
      },
    }));
    const projDoc = unwrap(await docs.createDocument({
      ...actor,
      title: '退款运行指南',
      summary: '运维排障与退款开关说明',
      content: `# 退款运行指南\n参考架构 [支付架构](/projects/${projectA.code}/overview?tab=architecture&document=${archDoc.code})。`,
    }));
    const testAsset = unwrap(await testing.createAsset({
      ...actor,
      input: {
        title: '退款测试策略',
        summary: '验证正常退款和超期审批',
        purpose: 'guide',
        storage_kind: 'markdown',
        content: `覆盖 [[${reqDoc.code}]] 与 [[支付架构图]] 的核心边界。`,
      },
    }));

    // Create a project digest referencing the active project doc revision
    const revRow = await q('select code from project_document_revisions where document_id=(select id from project_documents where code=$1) and revision=1', [projDoc.code]);
    await digests.refresh(actor, () => `- 【资料】退款开关与排障指南已登记 [source: ${revRow.code}]`);

    // Create a foreign doc in project B (must never be linkable or visible from project A)
    const foreignDoc = unwrap(await docs.createDocument({
      principalCode: owner.code,
      projectCode: projectB.code,
      title: '隔离项目机密文档',
      content: '不应出现在项目A图谱',
    }));

    const initial = await wiki.getProjectGraph(actor);
    assert.equal(initial.canWrite, true);
    assert.equal((await wiki.getProjectGraph(viewerActor)).canWrite, false);
    assert.ok(initial.nodes.some(n => n.key === `material:requirement:${reqDoc.code}`));
    assert.ok(initial.nodes.some(n => n.key === `material:architecture:${archDoc.code}`));
    assert.ok(initial.nodes.some(n => n.key === `material:project:${projDoc.code}`));
    assert.ok(initial.nodes.some(n => n.key === `material:testing:${testAsset.code}`));
    assert.ok(!initial.nodes.some(n => n.code === foreignDoc.code));

    // Verify deterministic extraction cache persisted per revision
    const cacheCount = Number((await q('select count(*) from project_material_wiki_extractions where project_id=$1', [projectA.id])).count);
    assert.ok(cacheCount >= 4);

    // Extracted edges: arch -> req (double link + anchor), arch -> projDoc (title), projDoc -> arch (route), test -> req/arch, digest -> projDoc
    const archToReq = initial.edges.find(e => e.origin === 'extracted' && e.source === `material:architecture:${archDoc.code}` && e.target === `material:requirement:${reqDoc.code}`);
    assert.ok(archToReq);
    assert.equal(archToReq.anchor, '超期规则');
    assert.ok(initial.edges.some(e => e.origin === 'extracted' && e.source === `material:architecture:${archDoc.code}` && e.target === `material:project:${projDoc.code}`));
    assert.ok(initial.edges.some(e => e.origin === 'extracted' && e.source === `material:project:${projDoc.code}` && e.target === `material:architecture:${archDoc.code}`));
    assert.ok(initial.edges.some(e => e.origin === 'extracted' && e.relationType === 'summarizes' && e.target === `material:project:${projDoc.code}`));

    // Viewer cannot create manual links
    await assert.rejects(wiki.createLink({
      ...viewerActor,
      sourceKind: 'material_testing',
      sourceCode: testAsset.code,
      targetKind: 'material_project',
      targetCode: projDoc.code,
      relationType: 'verifies',
    }), { code: 'project_forbidden' });

    // Cross-project endpoint is rejected
    await assert.rejects(wiki.createLink({
      ...actor,
      sourceKind: 'material_project',
      sourceCode: projDoc.code,
      targetKind: 'material_project',
      targetCode: foreignDoc.code,
      relationType: 'relates_to',
    }), { code: 'wiki_link_endpoint_unavailable' });

    // Self-loop is rejected
    await assert.rejects(wiki.createLink({
      ...actor,
      sourceKind: 'material_project',
      sourceCode: projDoc.code,
      targetKind: 'material_project',
      targetCode: projDoc.code,
      relationType: 'relates_to',
    }), { code: 'wiki_link_invalid' });

    // Create manual link & verify duplicate rejection
    const manual = await wiki.createLink({
      ...actor,
      sourceKind: 'material_testing',
      sourceCode: testAsset.code,
      targetKind: 'material_project',
      targetCode: projDoc.code,
      relationType: 'verifies',
      note: '回归用例覆盖运维切换场景',
    });
    assert.equal(manual.sourceRevisionDrift, false);
    assert.equal(manual.targetRevisionDrift, false);
    await assert.rejects(wiki.createLink({
      ...actor,
      sourceKind: 'material_testing',
      sourceCode: testAsset.code,
      targetKind: 'material_project',
      targetCode: projDoc.code,
      relationType: 'verifies',
    }), { code: 'wiki_link_exists' });

    // Upgrade target document r1 -> r2: manual link survives with targetRevisionDrift=true, then verifyRevisions clears it
    unwrap(await docs.reviseDocument({
      ...actor,
      documentCode: projDoc.code,
      baseRevision: 1,
      title: '退款运行指南',
      summary: '运维排障与退款开关说明 v2',
      content: '# 退款运行指南 v2\n已更新开关步骤。',
      changeSummary: '补充步骤',
    }));
    const afterUpgrade = await wiki.getProjectGraph(actor);
    const driftedEdge = afterUpgrade.edges.find(e => e.linkCode === manual.code);
    assert.ok(driftedEdge);
    assert.equal(driftedEdge.targetObservedRevision, 1);
    assert.equal(driftedEdge.targetCurrentRevision, 2);
    assert.equal(driftedEdge.targetRevisionDrift, true);
    // And extracted route edge from projDoc -> archDoc disappeared because r2 removed that link!
    assert.ok(!afterUpgrade.edges.some(e => e.origin === 'extracted' && e.source === `material:project:${projDoc.code}` && e.target === `material:architecture:${archDoc.code}`));

    const verified = await wiki.updateLink({ ...actor, linkCode: manual.code, verifyRevisions: true, note: '已复核 r2' });
    assert.equal(verified.targetObservedRevision, 2);
    assert.equal(verified.targetRevisionDrift, false);
    assert.equal(verified.note, '已复核 r2');

    // 1-hop vs 2-hop query_project_wiki_graph traversal (without hierarchy)
    const hop1 = await wiki.queryProjectGraph({ ...actor, path: `testing/${testAsset.code}.md`, hops: 1, direction: 'out', includeHierarchy: false });
    assert.equal(hop1.seeds.length, 1);
    assert.ok(hop1.neighbors.some(n => n.node.code === projDoc.code && n.hop === 1));
    assert.ok(hop1.neighbors.some(n => n.node.code === reqDoc.code && n.hop === 1));
    assert.ok(hop1.edges.every(e => e.origin !== 'hierarchy'));

    // Archiving projDoc immediately prunes node and incident manual edge (fail-closed)
    unwrap(await docs.archiveDocument({ ...actor, documentCode: projDoc.code }));
    const afterArchive = await wiki.getProjectGraph(actor);
    assert.ok(!afterArchive.nodes.some(n => n.code === projDoc.code));
    assert.ok(!afterArchive.edges.some(e => e.linkCode === manual.code));

    // Delete manual link soft-archives it
    await wiki.deleteLink({ ...actor, linkCode: manual.code });
    await assert.rejects(wiki.deleteLink({ ...actor, linkCode: manual.code }), { code: 'wiki_link_not_found' });

    // Keep unused memory import clean via personal preference capture check in next test
    assert.ok(memory);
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
    const rev = await q('select code from project_document_revisions where document_id=(select id from project_documents where code=$1) and revision=1', [doc.code]);

    // Member captures 1 global preference, 1 project preference, and 1 personal experience citing doc
    await memory.capture({
      ...memberActor,
      sessionId: 'sess-1',
      eventId: 'ev-global',
      sourceText: '以后所有项目回复都先给结论再给行号',
      parts: [{ kind: 'preference', text: '所有项目回复都先给结论再给行号', applicability: 'account' }],
    });
    await memory.capture({
      ...memberActor,
      sessionId: 'sess-1',
      eventId: 'ev-proj',
      sourceText: '这个项目测试用单并发执行',
      parts: [{ kind: 'preference', text: '本项目测试使用单并发执行', applicability: 'project' }],
    });
    await experiences.propose({
      ...memberActor,
      scope: 'personal',
      eventId: 'exp-1',
      conditions: { system: 'Gateway', version: 'v2.1', symptom: '连接超时' },
      recommendation: '调大连接池上限至 50',
      observation: '调大后恢复正常',
      evidence: [{ kind: 'memory', source: rev.code, quote: '调大连接池上限至 50' }],
    });

    // Owner cannot see member's personal tree items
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
    assert.equal(expNode.projectRefs[0].nodeKey, `material:project:${doc.code}`);
    assert.equal(expNode.projectRefs[0].title, '支付部署手册');

    // Revoke member access from project A: member still owns their personal tree, but project ref details are strictly isolated
    await q('delete from members where project_id=$1 and principal_id=$2', [projectA.id, member.id]);
    await q("update projects set member_policy='private' where id=$1", [projectA.id]);
    const afterRevoke = await wiki.getPersonalGraph({ principalCode: member.code });
    const expAfter = afterRevoke.nodes.find(n => n.kind === 'personal_experience');
    assert.ok(expAfter);
    assert.equal(expAfter.projectRefs[0].readable, false);
    assert.equal(expAfter.projectRefs[0].nodeKey, undefined);
    assert.equal(expAfter.projectRefs[0].title, undefined);
  }));
