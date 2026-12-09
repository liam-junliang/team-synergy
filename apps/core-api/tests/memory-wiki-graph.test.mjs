import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { createProjectDocumentUseCases } from '@team-synergy/application';
import { withIntegrityFixture } from '../../../scripts/orphan-fixture.mjs';
import { runMemoryReadTurn } from '../dist/memory-read-turn.js';
import { remoteMcpTools } from '../dist/remote-mcp-tools.js';
import { buildServer } from '../dist/server.js';

const database = process.env.TSP_TEST_DATABASE_URL;

test('Wiki graph HTTP endpoints run PG-first with capture/engines disabled and enforce ACL and personal isolation', { skip: !database }, async () =>
  withIntegrityFixture(database, 'wikigraphhttp', async db => {
    const q = async (text, values = []) => (await db.$client.query(text, values)).rows[0];
    const project = await q("select id,code from projects where name='Fixture A'");
    const owner = await q("select id,code from users where account='integrity.fixture'");
    const viewer = await q("insert into users(account,display_name,created_at) values('wiki.http.viewer','Viewer',now()) returning id,code");
    await q("insert into members(project_id,principal_id,role,display_name,created_at) values($1,$2,'viewer','Viewer',now())", [project.id, viewer.id]);

    const ownerToken = 'wiki-owner-' + owner.code;
    const viewerToken = 'wiki-viewer-' + viewer.code;
    await q("insert into devices(principal_id,device_name,credential_hash,created_at) values($1,'owner-dev',$2,'t0')",
      [owner.id, createHash('sha256').update(ownerToken).digest('hex')]);
    await q("insert into devices(principal_id,device_name,credential_hash,created_at) values($1,'viewer-dev',$2,'t0')",
      [viewer.id, createHash('sha256').update(viewerToken).digest('hex')]);

    const docs = createProjectDocumentUseCases(db);
    const d1Res = await docs.createDocument({ principalCode: owner.code, projectCode: project.code, title: '架构总览', content: '基础说明正文内容' });
    assert.equal(d1Res.ok, true, JSON.stringify(d1Res));
    const d1Code = d1Res.data.document_code;
    const d2Res = await docs.createDocument({ principalCode: owner.code, projectCode: project.code, title: '接口约定', content: `参考 [[${d1Code}]]` });
    assert.equal(d2Res.ok, true, JSON.stringify(d2Res));
    const d2Code = d2Res.data.document_code;

    const prevEnabled = process.env.TSP_MEMORY_ENABLED;
    process.env.TSP_MEMORY_ENABLED = '0';
    const app = await buildServer({ db, logger: false });
    try {
      // Unauthenticated -> 401
      const unauth = await app.inject({ method: 'GET', url: `/projects/${project.code}/memory/wiki-graph` });
      assert.equal(unauth.statusCode, 401);

      // Authenticated read works even when TSP_MEMORY_ENABLED=0 and no Tencent/OpenViking configured
      const graphRes = await app.inject({
        method: 'GET',
        url: `/projects/${project.code}/memory/wiki-graph`,
        headers: { authorization: 'Bearer ' + ownerToken },
      });
      assert.equal(graphRes.statusCode, 200, graphRes.body);
      assert.equal(graphRes.headers['cache-control'], 'no-store');
      const graph = graphRes.json().data;
      assert.equal(graph.canWrite, true);
      assert.ok(graph.edges.some(e => e.origin === 'extracted' && e.source === `material:project:${d2Code}` && e.target === `material:project:${d1Code}`));

      // Readback works with TSP_MEMORY_ENABLED=0
      const readbackRes = await app.inject({
        method: 'POST',
        url: `/projects/${project.code}/memory/wiki-graph/read-source`,
        headers: { authorization: 'Bearer ' + ownerToken },
        payload: { nodeKey: `material:project:${d1Code}` },
      });
      assert.equal(readbackRes.statusCode, 200, readbackRes.body);
      assert.match(readbackRes.json().data.body, /基础说明正文内容/);

      // Viewer read succeeds with canWrite=false, write rejected with 403
      const viewerRead = await app.inject({
        method: 'GET',
        url: `/projects/${project.code}/memory/wiki-graph`,
        headers: { authorization: 'Bearer ' + viewerToken },
      });
      assert.equal(viewerRead.statusCode, 200);
      assert.equal(viewerRead.json().data.canWrite, false);

      const viewerWrite = await app.inject({
        method: 'POST',
        url: `/projects/${project.code}/memory/wiki-links`,
        headers: { authorization: 'Bearer ' + viewerToken },
        payload: { sourceKind: 'material_project', sourceCode: d1Code, targetKind: 'material_project', targetCode: d2Code, relationType: 'relates_to' },
      });
      assert.equal(viewerWrite.statusCode, 403);

      // Owner creates, updates (with optimistic revision check), queries, and deletes manual link
      const createdRes = await app.inject({
        method: 'POST',
        url: `/projects/${project.code}/memory/wiki-links`,
        headers: { authorization: 'Bearer ' + ownerToken },
        payload: { sourceKind: 'material_project', sourceCode: d1Code, targetKind: 'material_project', targetCode: d2Code, relationType: 'depends_on', note: '接口约定细化架构' },
      });
      assert.equal(createdRes.statusCode, 201, createdRes.body);
      const linkCode = createdRes.json().data.code;

      const queryRes = await app.inject({
        method: 'POST',
        url: `/projects/${project.code}/memory/wiki-graph/query`,
        headers: { authorization: 'Bearer ' + ownerToken },
        payload: { path: `project/${d1Code}.md`, hops: 1, direction: 'both', includeHierarchy: false },
      });
      assert.equal(queryRes.statusCode, 200, queryRes.body);
      assert.ok(queryRes.json().data.neighbors.some(n => n.node.code === d2Code));

      const patchRes = await app.inject({
        method: 'PATCH',
        url: `/projects/${project.code}/memory/wiki-links/${linkCode}`,
        headers: { authorization: 'Bearer ' + ownerToken },
        payload: { note: '已更新说明', verifyRevisions: true, expectedSourceRevision: 1, expectedTargetRevision: 1 },
      });
      assert.equal(patchRes.statusCode, 200, patchRes.body);
      assert.equal(patchRes.json().data.note, '已更新说明');

      const delRes = await app.inject({
        method: 'DELETE',
        url: `/projects/${project.code}/memory/wiki-links/${linkCode}`,
        headers: { authorization: 'Bearer ' + ownerToken },
      });
      assert.equal(delRes.statusCode, 200);

      // Personal wiki graph rejects owner query override and returns authenticated owner's graph
      const badPersonal = await app.inject({
        method: 'GET',
        url: `/memory/personal/wiki-graph?owner=${viewer.code}`,
        headers: { authorization: 'Bearer ' + ownerToken },
      });
      assert.equal(badPersonal.statusCode, 422);

      const personalRes = await app.inject({
        method: 'GET',
        url: '/memory/personal/wiki-graph',
        headers: { authorization: 'Bearer ' + ownerToken },
      });
      assert.equal(personalRes.statusCode, 200, personalRes.body);
      assert.equal(personalRes.json().data.ownerCode, owner.code);

      // Memory read turn wiki_graph returns consistent evidence with receipt/budget and retains structure nodes when includeHierarchy=true (P1-4 & WIKI-06-3)
      const turnActor = { principalCode: owner.code, projectCode: project.code };
      const turnLogical = await runMemoryReadTurn(db, turnActor, 'test:binding', true, {
        goal: 'diagnosis',
        action: { kind: 'wiki_graph', path: `project/${d1Code}.md`, hops: 1, direction: 'both', includeHierarchy: false, limit: 25 },
      });
      assert.equal(turnLogical.status, 'continue');
      assert.ok(turnLogical.receipt);
      assert.ok(turnLogical.evidence.some(item => item.data.nodeKey === `material:project:${d2Code}`));
      assert.ok(turnLogical.evidence.every(item => item.data.state !== 'structure'));

      const turnWithHierarchy = await runMemoryReadTurn(db, turnActor, 'test:binding', true, {
        goal: 'diagnosis',
        receipt: turnLogical.receipt,
        action: { kind: 'wiki_graph', path: `project/${d1Code}.md`, hops: 1, direction: 'both', includeHierarchy: true, limit: 25 },
      });
      assert.equal(turnWithHierarchy.status, 'continue');
      assert.ok(turnWithHierarchy.evidence.some(item => item.kind === 'navigation' && item.data.state === 'structure'));

      // HTTP Connector MCP (remoteMcpTools) matches HTTP query endpoint & read-turn contract on the same scenario
      const mcpTools = remoteMcpTools(db, {
        connectionCode: '00000000000000000099',
        principalCode: owner.code,
        projectCode: project.code,
        allowPersonalMemory: false,
        allowTaskWrite: false,
      }, async () => { throw new Error('unused memory client'); }, 'http://127.0.0.1', undefined, false, undefined, false);
      const remoteGraphTool = mcpTools.find(item => item.name === 'query_project_wiki_graph');
      assert.ok(remoteGraphTool);
      const remoteStandalone = await remoteGraphTool.execute({
        path: `project/${d1Code}.md`, hops: 1, direction: 'both', includeHierarchy: false,
      });
      assert.deepEqual(
        remoteStandalone.neighbors.map(n => n.node.key),
        queryRes.json().data.neighbors.map(n => n.node.key),
      );
      const remoteTurn = await remoteGraphTool.execute({
        goal: 'diagnosis', path: `project/${d1Code}.md`, hops: 1, direction: 'both', includeHierarchy: true, limit: 25,
      });
      assert.equal(remoteTurn.status, 'continue');
      assert.ok(remoteTurn.evidence.some(item => item.kind === 'navigation' && item.data.state === 'structure'));
      assert.ok(remoteTurn.evidence.some(item => item.data.nodeKey === `material:project:${d2Code}`));
    } finally {
      await app.close();
      if (prevEnabled === undefined) delete process.env.TSP_MEMORY_ENABLED;
      else process.env.TSP_MEMORY_ENABLED = prevEnabled;
    }
  }));
