import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { reconcileProjectMaterialIndexes } from '@team-synergy/application';
import { withIntegrityFixture } from '../../../scripts/orphan-fixture.mjs';
import { processNextMemoryCapture } from '../dist/memory-capture-queue.js';
import { buildServer } from '../dist/server.js';

const database = process.env.TSP_TEST_DATABASE_URL;

async function setup(db) {
  const q = (text, values = []) => db.$client.query(text, values).then(r => r.rows);
  const [project] = await q("select id,code from projects where name='Fixture A'");
  const [owner] = await q("select id,code from users where account='integrity.fixture'");
  const [viewer] = await q("insert into users(account,display_name,created_at) values('pgfirst.viewer','Viewer','t0') returning id,code");
  await q("insert into members(project_id,principal_id,role,display_name,created_at) values($1,$2,'viewer','Viewer','t0')", [project.id, viewer.id]);

  const headers = {};
  for (const [role, user] of [['owner', owner], ['viewer', viewer]]) {
    const token = `pgfirst-token-${role}-${user.code}`;
    await q('insert into devices(principal_id,device_name,credential_hash,created_at) values($1,$2,$3,$2)',
      [user.id, role, createHash('sha256').update(token).digest('hex')]);
    headers[role] = { authorization: `Bearer ${token}` };
  }
  return { q, project, owner, viewer, headers, base: `/projects/${project.code}/memory` };
}

test('select a gateway model, capture once and read back the preference with only PostgreSQL',
  { skip: !database }, async t => withIntegrityFixture(database, 'pgmodel', async db => {
    const calls = [];
    const gateway = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      calls.push({ method: req.method, url: req.url, key: req.headers.authorization, body });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(req.method === 'GET'
        ? { data: [{ id: 'team/first' }, { id: 'team/second' }, { id: 'team/first' }, { id: 'bad\nid' }] }
        : { choices: [{ message: { content: '{"items":[{"id":0,"label":"preference"}]}' } }] }));
    });
    gateway.listen(0, '127.0.0.1');
    await once(gateway, 'listening');
    t.after(() => gateway.close());
    const config = {
      TSP_MEMORY_ENABLED: '1', TSP_MEMORY_ENGINES_FILE: '', TSP_MEMORY_PROVIDER: 'openai-compatible',
      TSP_MEMORY_BASE_URL: `http://127.0.0.1:${gateway.address().port}/v1/chat/completions`,
      TSP_MEMORY_API_KEY: 'fixture-key', TSP_MEMORY_API_KEY_FILE: '', TSP_MEMORY_MODEL: '',
    };
    for (const [name, value] of Object.entries(config)) {
      const previous = process.env[name];
      process.env[name] = value;
      t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
    }
    const script = fileURLToPath(new URL('../dist/list-memory-models.js', import.meta.url));
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [script]);
    assert.equal(stderr, '');
    assert.equal(stdout, 'team/first\nteam/second\n');
    assert.deepEqual(calls, [{ method: 'GET', url: '/v1/models', key: 'Bearer fixture-key', body: '' }]);
    process.env.TSP_MEMORY_MODEL = 'team/second';

    const f = await setup(db);
    const app = await buildServer({ db, logger: false });
    try {
      const headers = f.headers.owner;
      const sourceText = '我习惯每次发布前核对数据库迁移。';
      const enqueue = () => app.inject({ method: 'POST', url: f.base + '/capture-events', headers,
        payload: { sessionId: 'gateway-session', eventId: 'ev-1', sourceText } });
      assert.equal((await enqueue()).statusCode, 202);
      assert.equal((await processNextMemoryCapture(db)).status, 'completed');
      assert.equal((await enqueue()).json().data.status, 'completed');
      assert.equal(await processNextMemoryCapture(db), null);
      const list = await app.inject({ method: 'GET', url: '/memory/personal', headers });
      assert.equal(list.json().data.items[0].text, sourceText);
      const center = await app.inject({ method: 'GET', url: '/account/memory-center', headers });
      assert.equal(center.json().data.model.provider, 'openai-compatible');
      assert.equal(center.json().data.model.model, 'team/second');
      assert.doesNotMatch(center.body, /fixture-key|127\.0\.0\.1|chat\/completions/);
      assert.equal(calls.length, 2);
      assert.equal(calls[1].method, 'POST');
      assert.equal(calls[1].url, '/v1/chat/completions');
      assert.equal(calls[1].key, 'Bearer fixture-key');
      assert.equal(JSON.parse(calls[1].body).model, 'team/second');
    } finally { await app.close(); }
  }));

test('HTTP search supports zero-vector FTS + alternates, personal renew + revocation skip, and citation-checked digests',
  { skip: !database }, async () => withIntegrityFixture(database, 'pgfirsthttp', async db => {
    const oldEnabled = process.env.TSP_MEMORY_ENABLED;
    process.env.TSP_MEMORY_ENABLED = '1';
    const f = await setup(db);
    const app = await buildServer({ db, logger: false });
    try {
      // Seed native project material
      const [doc] = await f.q(
        "insert into project_documents(project_id,title,content,revision,status,created_by,created_at,updated_by,updated_at) values($1,'PaymentRetryService 架构说明','支付回调超时执行指数退避重试',1,'active',$2,now(),$2,now()) returning id,code",
        [f.project.id, f.owner.id],
      );
      await f.q(
        "insert into project_document_revisions(document_id,revision,title,content,change_summary,created_by,created_at) values($1,1,'PaymentRetryService 架构说明','支付回调超时执行指数退避重试','init',$2,now())",
        [doc.id, f.owner.id],
      );
      await reconcileProjectMaterialIndexes(db, BigInt(f.project.id));

      // 1. Multi-query alternates + explain header shows native 'fts' channel with zero external engines
      const searchRes = await app.inject({
        method: 'POST',
        url: `${f.base}/search`,
        headers: { ...f.headers.owner, 'x-tsp-memory-explain': '1' },
        payload: { query: '付款失败处理', alternates: ['PaymentRetry', '指数退避'], scope: 'project', budgetChars: 2000 },
      });
      assert.equal(searchRes.statusCode, 200, searchRes.body);
      assert.equal(searchRes.headers['x-tsp-memory-retrieval'], 'platform');
      const items = searchRes.json().data;
      assert.equal(items.length, 1);
      const matches = JSON.parse(searchRes.headers['x-tsp-memory-matches']);
      assert.deepEqual(matches[items[0].source], ['fts']);
      const get = params => app.inject({ method: 'GET', url: `${f.base}?${params}`, headers: f.headers.owner });
      const viaGet = await get('query=unrelated&scope=project&alternates=PaymentRetry&budgetChars=2000');
      assert.equal(viaGet.statusCode, 200, viaGet.body);
      assert.deepEqual(viaGet.json().data.map(item => item.source), [items[0].source]);
      assert.equal((await get('query=payment&budgetChars=8e2')).statusCode, 422);
      assert.equal((await app.inject({ method: 'POST', url: `${f.base}/search`, headers: f.headers.owner,
        payload: { query: 'payment', budgetChars: '2000' } })).statusCode, 422);

      // 2. Capture preference -> age >30d -> renew -> withdraw -> re-capture skipped via revocation registry
      const cap1 = await app.inject({
        method: 'POST',
        url: `${f.base}/capture-events`,
        headers: f.headers.owner,
        payload: { sessionId: 'http-s1', eventId: 'ev-1', sourceText: '我习惯每次发布前核对数据库迁移。' },
      });
      assert.equal(cap1.statusCode, 202);
      await processNextMemoryCapture(db, async text => [{ kind: 'preference', text }]);

      const listRes = await app.inject({ method: 'GET', url: '/memory/personal', headers: f.headers.owner });
      const pref = listRes.json().data.items[0];
      assert.equal(pref.reviewNeeded, false);

      await f.q("update memory_fragments set last_verified_at = now() - interval '32 days' where code = $1", [pref.revisionSource]);
      const staleDetail = (await app.inject({ method: 'GET', url: `/memory/personal/${pref.source}`, headers: f.headers.owner })).json().data;
      assert.equal(staleDetail.reviewNeeded, true);

      const renewRes = await app.inject({
        method: 'POST',
        url: `/memory/personal/${pref.source}/renew`,
        headers: f.headers.owner,
        payload: { expectedRevision: staleDetail.revision },
      });
      assert.equal(renewRes.statusCode, 200, renewRes.body);
      assert.equal(renewRes.json().data.reviewNeeded, false);

      const withdrawRes = await app.inject({
        method: 'POST',
        url: `/memory/personal/${pref.source}/withdraw`,
        headers: f.headers.owner,
        payload: { expectedRevision: staleDetail.revision, reason: '清理偏好' },
      });
      assert.equal(withdrawRes.statusCode, 200);

      const cap2 = await app.inject({
        method: 'POST',
        url: `${f.base}/capture-events`,
        headers: f.headers.owner,
        payload: { sessionId: 'http-s1', eventId: 'ev-2', sourceText: '我习惯每次发布前核对数据库迁移！' },
      });
      assert.equal(cap2.statusCode, 202);
      const processed = await processNextMemoryCapture(db, async text => [{ kind: 'preference', text }]);
      assert.equal(processed.status, 'skipped');
      assert.equal(processed.errorCode, 'memory_revoked_previously');

      const centerRes = await app.inject({ method: 'GET', url: '/account/memory-center', headers: f.headers.owner });
      assert.equal(centerRes.statusCode, 200);
      assert.equal(centerRes.json().data.captures.recent[0].errorCode, 'memory_revoked_previously');

      // 3. Project digest endpoints enforce manage ACL and citation conservation
      const forbiddenRefresh = await app.inject({
        method: 'POST', url: `${f.base}/digests/refresh`, headers: f.headers.viewer, payload: {},
      });
      assert.equal(forbiddenRefresh.statusCode, 403);

      const badCitation = await app.inject({
        method: 'POST',
        url: `${f.base}/digests/refresh`,
        headers: f.headers.owner,
        payload: { summaryText: '- 未携带有效来源编码的伪造摘要' },
      });
      assert.equal(badCitation.statusCode, 422);
      assert.equal(badCitation.json().error.code, 'memory_digest_citation_missing');

      const okRefresh = await app.inject({
        method: 'POST', url: `${f.base}/digests/refresh`, headers: f.headers.owner, payload: {},
      });
      assert.equal(okRefresh.statusCode, 200, okRefresh.body);
      const digest = okRefresh.json().data;
      assert.ok(digest.text.includes(items[0].source));

      const viewerReadDigest = await app.inject({
        method: 'GET', url: `${f.base}/digests/latest`, headers: f.headers.viewer,
      });
      assert.equal(viewerReadDigest.statusCode, 200);
      assert.equal(viewerReadDigest.json().data.source, digest.source);
    } finally {
      await app.close();
      if (oldEnabled === undefined) delete process.env.TSP_MEMORY_ENABLED; else process.env.TSP_MEMORY_ENABLED = oldEnabled;
    }
  }));
