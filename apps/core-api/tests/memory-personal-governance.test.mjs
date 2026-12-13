import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { withIntegrityFixture } from '../../../scripts/orphan-fixture.mjs';
import { buildServer } from '../dist/server.js';
import { processNextMemoryCapture } from '../dist/memory-capture-queue.js';

const database = process.env.TSP_TEST_DATABASE_URL;
async function fixture(db) {
  const q = (text, values = []) => db.$client.query(text, values).then(r => r.rows);
  const [project] = await q("select id,code from projects where name='Fixture A'");
  const [owner] = await q("select id,code from users where account='integrity.fixture'");
  const [other] = await q("insert into users(account,display_name,created_at) values('memory.other','Other','t0') returning id,code");
  const headers = [];
  for (const user of [owner, other]) {
    const token = 'governance-test-' + user.code;
    await q('insert into devices(principal_id,device_name,credential_hash,created_at) values($1,$2,$3,$2)',
      [user.id, 'governance', createHash('sha256').update(token).digest('hex')]);
    headers.push({ authorization: 'Bearer ' + token });
  }
  await q("insert into members(project_id,principal_id,role,display_name,created_at) values($1,$2,'member','Other','t0')", [project.id, other.id]);
  return { q, project, owner, other, headers, route: '/projects/' + project.code + '/memory' };
}

test('unbound capture is durable, private management is versioned and old citations are invalidated', { skip: !database },
  async () => withIntegrityFixture(database, 'personalapi', async db => {
    const oldEnabled = process.env.TSP_MEMORY_ENABLED;
    process.env.TSP_MEMORY_ENABLED = '1';
    const f = await fixture(db);
    const app = await buildServer({ db, logger: false });
    try {
      const body = { sessionId: 'no-task', eventId: 'turn-1', sourceText: '我习惯在本项目使用中文提交说明。' };
      const enqueue = await app.inject({ method: 'POST', url: f.route + '/capture-events', headers: f.headers[0], payload: body });
      assert.equal(enqueue.statusCode, 202);
      const job = enqueue.json().data;
      assert.equal(job.status, 'pending');
      const duplicate = await app.inject({ method: 'POST', url: f.route + '/capture-events', headers: f.headers[0], payload: body });
      assert.equal(duplicate.json().data.captureCode, job.captureCode);
      const foreign = await app.inject({ method: 'GET', url: f.route + '/captures/' + job.captureCode, headers: f.headers[1] });
      assert.equal(foreign.statusCode, 404);
      const conflict = await app.inject({ method: 'POST', url: f.route + '/capture-events', headers: f.headers[0], payload: { ...body, sourceText: 'changed' } });
      assert.equal(conflict.statusCode, 409);
      await processNextMemoryCapture(db, async text => [{ kind: 'preference', text }]);
      const status = await app.inject({ method: 'GET', url: f.route + '/captures/' + job.captureCode, headers: f.headers[0] });
      assert.equal(status.json().data.status, 'completed');
      assert.ok(!JSON.stringify(status.json()).includes('payload_json'));
      const listing = await app.inject({ method: 'GET', url: '/memory/personal', headers: f.headers[0] });
      assert.equal(listing.statusCode, 200);
      const original = listing.json().data.items[0];
      assert.equal(original.applicability, 'project');
      const path = '/memory/personal/' + original.source;
      const denied = await app.inject({ method: 'GET', url: path, headers: f.headers[1] });
      assert.equal(denied.statusCode, 404);
      const edited = await app.inject({ method: 'PATCH', url: path, headers: f.headers[0], payload: {
        expectedRevision: original.revision, text: '我在本项目偏好英文提交说明。', reason: '显式纠正',
      } });
      assert.equal(edited.statusCode, 200);
      const latest = edited.json().data;
      assert.equal(latest.source, original.source);
      assert.notEqual(latest.revisionSource, original.revisionSource);
      assert.equal(latest.revision, original.revision + 1);
      const stale = await app.inject({ method: 'PATCH', url: path, headers: f.headers[0], payload: { expectedRevision: original.revision, text: 'overwrite' } });
      assert.equal(stale.statusCode, 409);
      const oldSource = await app.inject({ method: 'POST', url: f.route + '/sources', headers: f.headers[0], payload: { sources: [original.revisionSource] } });
      assert.deepEqual(oldSource.json().data, []);
      const withdrawn = await app.inject({ method: 'POST', url: path + '/withdraw', headers: f.headers[0], payload: { expectedRevision: latest.revision } });
      assert.equal(withdrawn.statusCode, 200);
      assert.equal(withdrawn.json().data.status, 'withdrawn');
      const active = await app.inject({ method: 'GET', url: '/memory/personal', headers: f.headers[0] });
      assert.deepEqual(active.json().data.items, []);
      const history = await app.inject({ method: 'GET', url: path, headers: f.headers[0] });
      assert.equal(history.json().data.history.length, 3);
      const completedJob = await app.inject({ method: 'GET', url: f.route + '/captures/' + job.captureCode, headers: f.headers[0] });
      assert.equal(completedJob.json().data.status,'completed');
      assert.deepEqual(completedJob.json().data.result.items,[]);
      assert.ok(!completedJob.body.includes(original.text));
      const replayWithdrawn = await app.inject({method:'POST',url:f.route+'/capture-events',headers:f.headers[0],payload:body});
      assert.deepEqual(replayWithdrawn.json().data.result.items,[]);
      assert.ok(!replayWithdrawn.body.includes(original.text));
      assert.equal((await f.q('select count(*)::int n from requirement_topic_entries'))[0].n, 0);
      assert.equal((await f.q('select count(*)::int n from memory_projection_jobs where engine=\'tencent\''))[0].n, 0);
    } finally {
      await app.close();
      if (oldEnabled === undefined) delete process.env.TSP_MEMORY_ENABLED; else process.env.TSP_MEMORY_ENABLED = oldEnabled;
    }
  }));

test('private search filters the latest text literally across pages and keeps the owner and source boundaries', { skip: !database },
  async () => withIntegrityFixture(database, 'personalsearch', async db => {
    const f = await fixture(db);
    const [otherProject] = await f.q("select id,code from projects where name='Fixture B'");
    const seed = (project, user, label, count) => f.q(`with receipt as (
      insert into memory_capture_receipts(project_id,principal_id,session_key,event_key,source_hash)
      values ($1,$2,$3,'one','fixture') returning id
    ) insert into memory_fragments(receipt_id,state,text)
      select id,'preference',$3 || '-' || i from receipt, generate_series(1,$4::int) i order by i`, [project.id, user.id, label, count]);
    await seed(f.project, f.owner, '回调My_%', 101);
    await seed(f.project, f.owner, '回调MyX3', 1);
    await seed(f.project, f.other, '回调My_%foreign', 1);
    await seed(otherProject, f.owner, '回调My_%elsewhere', 1);
    const app = await buildServer({ db, logger: false });
    const url = '/memory/personal/search';
    const input = { query: '  回调mY_%  ', projectCode: f.project.code };
    const request = (payload, headers = f.headers[0]) => app.inject({ method: 'POST', url, headers, payload });
    const search = async (params = {}) => {
      const response = await request({ ...input, ...params });
      assert.equal(response.statusCode, 200);
      assert.equal(response.headers['cache-control'], 'no-store');
      assert.doesNotMatch(response.body, /foreign|principal_id|root_id|receipt_id/);
      return response.json().data;
    };
    try {
      const first = await search();
      assert.equal(first.items.length, 100);
      assert.equal(first.items[0].text, '回调My_%-101');
      assert.equal(first.items.at(-1).text, '回调My_%-2');
      assert.equal(first.nextCursor, first.items.at(-1).revisionSource);
      assert.equal((await search({ projectCode: otherProject.code })).items[0].text, '回调My_%elsewhere-1');
      assert.deepEqual((await search({ query: 'foreign' })).items, []);
      const old = first.items.at(-1);
      const path = '/memory/personal/' + old.source;
      const edit = await app.inject({ method: 'PATCH', url: path, headers: f.headers[0],
        payload: { expectedRevision: old.revision, text: '更新后的内容', reason: '理由并非正文' } });
      assert.equal(edit.statusCode, 200);
      const next = await search({ cursor: first.nextCursor });
      assert.deepEqual(next.items.map(item => item.text), ['回调My_%-1']);
      assert.equal(next.truncated, false);
      assert.equal((await search()).items.some(row => row.source === old.source), false);
      assert.deepEqual((await search({ query: '理由' })).items, []);
      assert.deepEqual((await search({ query: '更新后' })).items, [edit.json().data]);
      const withdraw = await app.inject({ method: 'POST', url: path + '/withdraw', headers: f.headers[0], payload: { expectedRevision: 2 } });
      assert.equal(withdraw.statusCode, 200);
      assert.deepEqual((await search({ query: '更新后' })).items, []);
      assert.equal((await search({ query: '更新后', status: 'withdrawn' })).items[0].source, old.source);
      assert.equal((await search({ query: '更新后', status: 'all' })).items.length, 1);
      assert.equal((await request(input, {})).statusCode, 401);
      for (const denied of [
        await request({ ...input, cursor: first.nextCursor }, f.headers[1]),
        await request({ ...input, cursor: first.nextCursor, projectCode: otherProject.code }),
        await request({ ...input, cursor: first.nextCursor, query: 'foreign' }),
        await request({ ...input, owner: f.other.code }),
        await request({ ...input, principalCode: f.other.code }),
        await request({}), await request({ query: ' ' }), await request({ query: 'x'.repeat(121) }),
        await request({ query: 'bad\0query' }), await request({ query: ['foreign'] }),
        await app.inject({ method: 'GET', url: '/memory/personal?query=foreign', headers: f.headers[0] }),
        await app.inject({ method: 'POST', url: url + '?owner=foreign', headers: f.headers[0], payload: input }),
      ]) {
        assert.equal(denied.statusCode, 422);
        assert.equal(denied.json().error.code, 'memory_invalid');
        assert.doesNotMatch(denied.body, /回调|foreign|elsewhere|更新后/);
      }
      for (const [payload, status] of [['{"query":"private-marker"', 400], [JSON.stringify({ query: 'private-marker'.repeat(400) }), 413]]) {
        const invalidBody = await request(payload, { ...f.headers[0], 'content-type': 'application/json' });
        assert.equal(invalidBody.statusCode, status);
        assert.equal(invalidBody.headers['cache-control'], 'no-store');
        assert.doesNotMatch(invalidBody.body, /private-marker/);
      }
    } finally { await app.close(); }
  }));

test('personal management pages through one project with owner-scoped public cursors and preserves provenance', { skip: !database },
  async () => withIntegrityFixture(database, 'personalpages', async db => {
    const f = await fixture(db);
    const [otherProject] = await f.q("select id,code from projects where name='Fixture B'");
    const seed = (project, user, label, count) => f.q(`with batch as (
      insert into memory_capture_receipts(project_id,principal_id,session_key,event_key,source_hash)
      select $1,$2,$3,i::text,'fixture' from generate_series(1,$4::int) i returning id,event_key
    ) insert into memory_fragments(receipt_id,state,text)
      select id,'preference',$3 || '-' || event_key from batch order by event_key::int`, [project.id, user.id, label, count]);
    await seed(f.project, f.owner, 'own', 203);
    await seed(f.project, f.other, 'different-account', 4);
    await seed(otherProject, f.owner, 'different-project', 4);
    const app = await buildServer({ db, logger: false });
    const request = (params = {}, headers = f.headers[0]) => app.inject({ method: 'GET', headers,
      url: '/memory/personal?' + new URLSearchParams({ projectCode: f.project.code, ...params }) });
    try {
      const page = async params => {
        const response = await request(params);
        assert.equal(response.statusCode, 200);
        assert.equal(response.headers['cache-control'], 'no-store');
        assert.doesNotMatch(response.body, /different-account|different-project|principal_id|root_id|receipt_id/);
        return response.json().data;
      };
      const first = await page();
      assert.equal(first.items.length, 100);
      assert.equal(first.nextCursor, first.items.at(-1).revisionSource);
      assert.match(first.nextCursor, /^[0-9A-HJKMNP-TV-Z]{20}$/);
      const second = await page({ cursor: first.nextCursor, status: 'active' });
      const last = await page({ cursor: second.nextCursor });
      assert.equal(second.items.length, 100);
      assert.equal(last.truncated, false);
      assert.equal(last.nextCursor, undefined);
      const records = [...first.items, ...second.items, ...last.items];
      assert.equal(new Set(records.map(row => row.source)).size, 203);
      assert.deepEqual(records.map(row => row.text), Array.from({ length: 203 }, (_, i) => 'own-' + (203 - i)));
      const old = last.items.at(-1);
      assert.equal(old.provenance.eventId, '1');
      assert.equal(old.provenance.sessionId, 'own');
      for (const denied of [
        await request({ cursor: first.nextCursor }, f.headers[1]),
        await request({ cursor: first.nextCursor, projectCode: otherProject.code }),
        await request({ cursor: first.nextCursor, status: 'withdrawn' }),
        await request({ cursor: '100' }), await request({ cursor: '' }), await request({ owner: f.owner.code }),
      ]) {
        assert.equal(denied.statusCode, 422);
        assert.equal(denied.json().error.code, 'memory_invalid');
        assert.ok(!denied.body.includes(first.nextCursor));
        assert.doesNotMatch(denied.body, /own-|different-account|different-project/);
      }
      const withdraw = headers => app.inject({ method: 'POST', url: '/memory/personal/' + old.source + '/withdraw',
        headers, payload: { expectedRevision: old.revision } });
      assert.equal((await withdraw(f.headers[1])).statusCode, 404);
      assert.equal((await withdraw(f.headers[0])).statusCode, 200);
      assert.deepEqual((await page({ cursor: second.nextCursor })).items.map(row => row.text), ['own-3', 'own-2']);
      const withdrawn = (await page({ status: 'withdrawn' })).items;
      assert.equal(withdrawn.length, 1);
      assert.deepEqual(withdrawn[0].provenance, old.provenance);
      await f.q('delete from memory_fragments where code=$1', [second.nextCursor]);
      assert.equal((await request({ cursor: second.nextCursor })).statusCode, 422);
      assert.equal((await page()).items[0].text, 'own-203');
    } finally { await app.close(); }
  }));

test('capture worker retries model failure without changing the source and asks before unbound adoption', { skip: !database },
  async () => withIntegrityFixture(database, 'capturequeue', async db => {
    const oldEnabled = process.env.TSP_MEMORY_ENABLED;
    process.env.TSP_MEMORY_ENABLED = '1';
    const f = await fixture(db), app = await buildServer({ db, logger: false });
    try {
      const result = await app.inject({ method: 'POST', url: f.route + '/capture-events', headers: f.headers[0], payload: {
        sessionId: 'queue', eventId: 'first', sourceText: '就按这个方案做。',
      } });
      const code = result.json().data.captureCode;
      await processNextMemoryCapture(db, async () => { throw Error('private upstream details'); });
      const failed = await app.inject({ method: 'GET', url: f.route + '/captures/' + code, headers: f.headers[0] });
      assert.equal(failed.json().data.status, 'failed');
      assert.ok(!failed.body.includes('private upstream details'));
      const retried = await app.inject({ method: 'POST', url: f.route + '/captures/' + code + '/retry', headers: f.headers[0] });
      assert.equal(retried.json().data.status, 'pending');
      await processNextMemoryCapture(db, async text => [{ kind: 'adopt', text }]);
      const clarified = await app.inject({ method: 'GET', url: f.route + '/captures/' + code, headers: f.headers[0] });
      assert.equal(clarified.json().data.status, 'needs_clarification');
      const rejectRetry = await app.inject({ method: 'POST', url: f.route + '/captures/' + code + '/retry', headers: f.headers[0] });
      assert.equal(rejectRetry.statusCode, 409);
      assert.equal((await f.q('select count(*)::int n from memory_capture_receipts'))[0].n, 0);
    } finally {
      await app.close();
      if (oldEnabled === undefined) delete process.env.TSP_MEMORY_ENABLED; else process.env.TSP_MEMORY_ENABLED = oldEnabled;
    }
  }));

test('an exhausted crashed lease becomes terminal and releases later events in the same session', { skip: !database },
  async () => withIntegrityFixture(database, 'capturelease', async db => {
    const enabled = process.env.TSP_MEMORY_ENABLED;
    process.env.TSP_MEMORY_ENABLED = '1';
    const f = await fixture(db), app = await buildServer({ db, logger: false });
    try {
      const codes = [];
      for (const eventId of ['expired','next']) {
        const response = await app.inject({ method:'POST',url:f.route+'/capture-events',headers:f.headers[0],
          payload:{sessionId:'ordered',eventId,sourceText:'我习惯先核对来源。'} });
        assert.equal(response.statusCode,202);
        codes.push(response.json().data.captureCode);
      }
      await f.q("update memory_capture_jobs set status='processing',attempts=5,lease_until=now()-interval '1 second' where code=$1",[codes[0]]);
      await processNextMemoryCapture(db,async text=>[{kind:'preference',text}]);
      const statuses = await f.q('select code,status from memory_capture_jobs order by id');
      assert.deepEqual(statuses.map(row=>row.status),['failed','completed']);
      const retry = await app.inject({method:'POST',url:f.route+'/captures/'+codes[0]+'/retry',headers:f.headers[0]});
      assert.equal(retry.statusCode,409);
    } finally {
      await app.close();
      if (enabled === undefined) delete process.env.TSP_MEMORY_ENABLED; else process.env.TSP_MEMORY_ENABLED=enabled;
    }
  }));

test('an expired extraction cannot apply a late native effect after the next event completes', { skip: !database },
  async () => withIntegrityFixture(database, 'capturefence', async db => {
    const enabled=process.env.TSP_MEMORY_ENABLED;process.env.TSP_MEMORY_ENABLED='1';
    const f=await fixture(db), app=await buildServer({db,logger:false});
    let release, started;
    const gate=new Promise(resolve=>{release=resolve;}), entered=new Promise(resolve=>{started=resolve;});
    let pending;
    try {
      const codes=[];
      for(const [eventId,sourceText] of [['first','我习惯先写旧版草稿。'],['next','我习惯先核对最新来源。']]){
        const response=await app.inject({method:'POST',url:f.route+'/capture-events',headers:f.headers[0],payload:{sessionId:'effect-fence',eventId,sourceText}});
        codes.push(response.json().data.captureCode);
      }
      pending=processNextMemoryCapture(db,async text=>{started();await gate;return[{kind:'preference',text}];});
      await entered;
      await f.q("update memory_capture_jobs set attempts=5,lease_until=now()-interval '1 second' where code=$1",[codes[0]]);
      await processNextMemoryCapture(db,async text=>[{kind:'preference',text}]);
      release();assert.equal((await pending).status,'lease_changed');
      const receipts=await f.q('select event_key from memory_capture_receipts');
      assert.deepEqual(receipts.map(row=>row.event_key),['next']);
      assert.equal((await f.q('select count(*)::int n from memory_fragments'))[0].n,1);
    } finally {
      release();await pending?.catch(()=>{});await app.close();
      if(enabled===undefined)delete process.env.TSP_MEMORY_ENABLED;else process.env.TSP_MEMORY_ENABLED=enabled;
    }
  }));

test('a completed bound event replays its original witness without requiring the head it already advanced', { skip: !database },
  async () => withIntegrityFixture(database, 'capturebound', async db => {
    const enabled=process.env.TSP_MEMORY_ENABLED;process.env.TSP_MEMORY_ENABLED='1';
    const f=await fixture(db), app=await buildServer({db,logger:false});
    try {
      const [feature]=await f.q('select id from features where project_id=$1',[f.project.id]);
      const [topic]=await f.q("insert into requirement_topics(project_id,title,created_by,created_at,updated_at) values($1,'Bound',$2,'t0','t0') returning code",[f.project.id,f.owner.id]);
      const [requirement]=await f.q("insert into requirements(feature_id,title,current_revision,state,owner_principal_id) values($1,'Bound',1,'draft',$2) returning code",[feature.id,f.owner.id]);
      const input={sessionId:'bound',eventId:'stable',sourceText:'我建议先记录讨论。',topicCode:topic.code,requirementCode:requirement.code,expectedHead:null,expectedRevision:1};
      const first=await app.inject({method:'POST',url:f.route+'/capture-events',headers:f.headers[0],payload:input});
      assert.equal(first.statusCode,202);
      await processNextMemoryCapture(db,async text=>[{kind:'discussion',text}]);
      const again=await app.inject({method:'POST',url:f.route+'/capture-events',headers:f.headers[0],payload:input});
      assert.equal(again.statusCode,202);
      assert.equal(again.json().data.captureCode,first.json().data.captureCode);
      assert.equal(again.json().data.result.items.length,1);
      assert.equal((await f.q('select count(*)::int n from requirement_topic_entries'))[0].n,1);
    } finally {
      await app.close();
      if(enabled===undefined)delete process.env.TSP_MEMORY_ENABLED;else process.env.TSP_MEMORY_ENABLED=enabled;
    }
  }));

test('only explicit summary list and search omit private history, while management detail remains complete',
  { skip: !database }, async () => withIntegrityFixture(database, 'personalsummaryapi', async db => {
    const f = await fixture(db);
    const [row] = await f.q(`with receipt as (
      insert into memory_capture_receipts(project_id,principal_id,session_key,event_key,source_hash)
      values ($1,$2,'summary','event','fixture') returning id
    ) insert into memory_fragments(receipt_id,state,text) select id,'preference','旧版内容' from receipt returning code`,
    [f.project.id, f.owner.id]);
    const app = await buildServer({ db, logger: false });
    const url = '/memory/personal';
    const send = (method, path, payload) => app.inject({ method, url: url + path, headers: f.headers[0], payload });
    try {
      const updated = await send('PATCH', '/' + row.code, { expectedRevision: 1, text: '当前内容', reason: '旧版原因' });
      assert.equal(updated.statusCode, 200);
      const { history, ...expected } = updated.json().data;
      assert.equal(history.length, 2);
      for (const response of [await send('GET', '?view=summary'),
        await send('POST', '/search', { view: 'summary', query: '当前' })]) {
        assert.equal(response.statusCode, 200);
        assert.equal(response.headers['cache-control'], 'no-store');
        assert.doesNotMatch(response.body, /旧版|history|change_reason/);
        assert.deepEqual(response.json().data, { items: [expected], truncated: false });
      }
      for (const response of [await send('GET', ''), await send('POST', '/search', { query: '当前' })]) {
        assert.deepEqual(response.json().data.items[0].history, history);
      }
      assert.deepEqual((await send('GET', '/' + row.code)).json().data.history, history);
      const selected = '/' + row.code + '?view=summary';
      const detail = await send('GET', selected);
      assert.equal(detail.statusCode, 200);
      assert.equal(detail.headers['cache-control'], 'no-store');
      assert.doesNotMatch(detail.body, /旧版|history|change_reason/);
      assert.deepEqual(detail.json().data, expected);
      assert.equal((await app.inject({ method: 'GET', url: url + selected, headers: f.headers[1] })).statusCode, 404);
      assert.equal((await send('GET', '/' + row.code + '?view=summary&view=summary')).statusCode, 422);
      assert.equal((await send('GET', '?view=agent')).statusCode, 422);
    } finally { await app.close(); }
  }));

test('applicable personal reads validate the first declaration and current access before pagination',
  { skip: !database }, async t => withIntegrityFixture(database, 'personalscoped', async db => {
    const previous = process.env.TSP_MEMORY_ENABLED;
    process.env.TSP_MEMORY_ENABLED = '1';
    t.after(() => {
      if (previous === undefined) delete process.env.TSP_MEMORY_ENABLED;
      else process.env.TSP_MEMORY_ENABLED = previous;
    });
    const f = await fixture(db);
    const [other] = await f.q("select id,code from projects where name='Fixture B'");
    const seed = (project, user, scope, label, count = 1) => f.q(`with receipt as (
      insert into memory_capture_receipts(project_id,principal_id,session_key,event_key,source_hash)
      values ($1,$2,$4,'event','fixture') returning id
    ) insert into memory_fragments(receipt_id,state,applicability,text)
      select id,'preference',$3,$4 || i from receipt, generate_series(1,$5::int) i order by i returning code`,
    [project.id,user.id,scope,label,count]);
    await seed(f.project, f.owner, 'project', '本项目偏好', 43);
    const [shared] = await seed(other, f.owner, 'account', '在所有项目中我习惯先看摘要');
    const app = await buildServer({ db, logger: false });
    const url = '/memory/personal/applicable';
    const request = (payload, headers = f.headers[0], suffix = '') =>
      app.inject({ method: 'POST', url: url + suffix, headers, payload });
    const edit = (source, text) => app.inject({ method: 'PATCH', url: '/memory/personal/' + source, headers: f.headers[0],
      payload: { expectedRevision: 1, text, reason: '修改原因不应出现在 Agent 读取中' } });
    const allowed = async payload => {
      const response = await request(payload);
      assert.equal(response.statusCode, 200, response.body.slice(0, 150));
      assert.equal(response.headers['cache-control'], 'no-store');
      assert.doesNotMatch(response.body, /历史|旧版|其他项目限定|其他账号|修改原因|history|receipt_id|principal_id/);
      const page = response.json().data;
      assert.equal(page.projectCode, payload.projectCode ?? null);
      assert.equal(page.currentSourcesVerified, true);
      assert.equal(page.projectSourceReadEnabled, true);
      assert.ok(page.items.every(row => row.status === 'active'));
      return page;
    };
    try {
      assert.equal((await edit(shared.code, '修改后的通用偏好')).statusCode, 200);
      const [legacy] = await seed(other, f.owner, 'account', '旧版记录不适用于所有项目', 107);
      assert.equal((await edit(legacy.code, '在所有项目中我习惯伪通用。')).statusCode, 200);
      const [elsewhere] = await seed(other, f.owner, 'project', '其他项目限定偏好', 101);
      await seed(f.project, f.other, 'account', '在所有项目中我习惯其他账号');
      const raw = (await app.inject({ method: 'GET', url: '/memory/personal', headers: f.headers[0] })).json().data;
      assert.equal(raw.items.length, 100);
      assert.ok(raw.items.every(item => item.applicability === 'project' && item.projectCode !== f.project.code));
      const unbound = await allowed({});
      assert.deepEqual(unbound.items.map(item => item.text), ['修改后的通用偏好']);
      assert.equal(unbound.truncated, false);
      const detail = await allowed({ source: shared.code });
      assert.deepEqual(detail.items, unbound.items);
      const scoped = { projectCode: f.project.code };
      const first = await allowed(scoped);
      assert.equal(first.truncated, true);
      assert.ok(first.nextCursor && first.nextCursor !== first.items.at(-1).revisionSource);
      assert.equal(first.items[0].text, '修改后的通用偏好');
      const records = [...first.items];
      for (let cursor = first.nextCursor; cursor;) {
        const next = await allowed({ ...scoped, cursor });
        assert.ok(next.items.length);
        records.push(...next.items);
        assert.ok(records.length <= 44);
        cursor = next.nextCursor;
      }
      t.diagnostic('Applicable preferences found after 101 out-of-project and 107 mislabeled records: ' + records.length);
      assert.deepEqual(records.slice(1).map(row => row.text), Array.from({ length: 43 }, (_, i) => '本项目偏好' + (43 - i)));
      for (const denied of [await request({ source: legacy.code }), await request({ ...scoped, source: legacy.code }),
        await request({ source: elsewhere.code }), await request({ ...scoped, source: elsewhere.code }),
        await request({ source: shared.code }, f.headers[1]), await request({ projectCode: 'Y'.repeat(20) }),
        await request({ ...scoped, cursor: first.nextCursor }, f.headers[1]), await request({ cursor: first.nextCursor }),
        await request({ projectCode: other.code, cursor: first.nextCursor }), await request({ ...scoped, cursor: shared.code }),
        await request({ ...scoped, cursor: first.nextCursor, source: shared.code }), await request({ status: 'all' }),
        await request({ query: '摘要' }), await request({}, f.headers[0], '?projectCode=' + f.project.code)]) {
        assert.ok(denied.statusCode >= 400 && denied.statusCode < 500, denied.body.slice(0, 100));
        assert.equal(denied.headers['cache-control'], 'no-store');
        assert.doesNotMatch(denied.body, /旧版|其他项目限定|其他账号|伪通用|修改后的通用偏好|本项目偏好/);
      }
      const withdrawn = await app.inject({ method: 'POST', headers: f.headers[0],
        url: '/memory/personal/' + shared.code + '/withdraw', payload: { expectedRevision: 2 } });
      assert.equal(withdrawn.statusCode, 200);
      assert.deepEqual((await allowed({})).items, []);
      assert.equal((await request({ source: shared.code })).json().ok, false);
      assert.ok((await allowed(scoped)).items.every(row => row.applicability === 'project'));
      assert.equal((await request(scoped, f.headers[1])).statusCode, 200);
      await f.q('delete from members where project_id=$1 and principal_id=$2', [f.project.id, f.other.id]);
      assert.equal((await request(scoped, f.headers[1])).statusCode, 403);
    } finally { await app.close(); }
  }));
