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

    // Live original readback succeeds for memory-backed ('context' outcome) project experiences (P1-#1 / WIKI-05-3)
    const expReadback = await wiki.readNodeSource({ ...ownerActor, nodeKey: projExpSeed.key });
    assert.match(expReadback.body, /调大连接池上限至 50/);
    assert.equal(expReadback.evidence?.length, 1);
    assert.equal(expReadback.evidence[0].source, rev.code);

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

    // Revoke member access from project A: member still owns their personal tree, project group is de-identified,
    // ref metadata is stripped, observation excerpt is suppressed from summary, and state downgrades to needs_review (P1-#2)
    await q('delete from members where project_id=$1 and principal_id=$2', [projectA.id, member.id]);
    await q("update projects set member_policy='private' where id=$1", [projectA.id]);
    const afterRevoke = await wiki.getPersonalGraph({ principalCode: member.code });
    const expAfter = afterRevoke.nodes.find(n => n.kind === 'personal_experience');
    assert.ok(expAfter);
    assert.equal(expAfter.projectName, '历史项目');
    assert.equal(expAfter.state, 'needs_review');
    assert.match(expAfter.summary, /调大连接池上限至 50/);
    assert.ok(!expAfter.summary.includes('可恢复'));
    assert.equal(expAfter.projectRefs[0].readable, false);
    assert.equal(expAfter.projectRefs[0].projectName, '历史项目');
    assert.equal(expAfter.projectRefs[0].nodeKey, undefined);
    assert.equal(expAfter.projectRefs[0].title, undefined);
    assert.equal(expAfter.projectRefs[0].quote, '');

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
