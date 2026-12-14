import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { hashToken } from '@team-synergy/application';
import { withIntegrityFixture } from '../../../scripts/orphan-fixture.mjs';
import { processNextMemoryCapture } from '../dist/memory-capture-queue.js';
import { requestMemoryJson } from '../dist/memory-model-request.js';
import { buildServer } from '../dist/server.js';

const path = '/admin/settings/memory-model';
const database = process.env.TSP_TEST_DATABASE_URL;

async function setup(t, db) {
  const dir = await mkdtemp(join(tmpdir(), 'tsp-gateway-'));
  const file = join(dir, 'private', 'master.key');
  const calls = [];
  const gateway = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    calls.push({ url: req.url, key: req.headers.authorization, body: body ? JSON.parse(body) : null });
    if (req.url.startsWith('/busy/')) return res.writeHead(429).end('private-upstream-error');
    if (req.url.startsWith('/redirect/')) return res.writeHead(307, { location: '/unsafe' }).end();
    res.setHeader('content-type', 'application/json');
    if (req.url.endsWith('/models')) {
      return res.end(JSON.stringify({ data: [{ id: 'team/alpha' }, { id: 'team/beta' }, { id: 'team/alpha' },
        { id: 'invalid\nid' }, { id: 'secret-fixture' }] }));
    }
    const content = JSON.stringify({ ok: true, items: [{ id: 0, label: 'preference' }] });
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  t.after(() => gateway.close());
  t.after(() => rm(dir, { recursive: true, force: true }));
  const base = 'http://127.0.0.1:' + gateway.address().port;
  for (const [name, value] of Object.entries({
    TSP_MEMORY_ENABLED: '1', TSP_MEMORY_ENGINES_FILE: '', TSP_MEMORY_SECRET_KEY_FILE: file,
    TSP_MEMORY_PROVIDER: 'openai-compatible', TSP_MEMORY_JSON_MODE: '1', TSP_MEMORY_BASE_URL: base + '/env/v1',
    TSP_MEMORY_API_KEY_FILE: '', TSP_MEMORY_API_KEY: 'env-fixture', TSP_MEMORY_MODEL: 'team/env',
  })) {
    const old = process.env[name];
    process.env[name] = value;
    t.after(() => { if (old === undefined) delete process.env[name]; else process.env[name] = old; });
  }
  const q = async (sql, params = []) => (await db.$client.query(sql, params)).rows;
  const [admin] = await q("update users set is_system_admin=true where account='integrity.fixture' returning id");
  const [member] = await q("insert into users(account,display_name,created_at) values('fixture.member','Member','t0') returning id");
  const [project] = await q("select code from projects where name = 'Fixture A'");
  for (const [name, user] of [['admin',admin],['member',member]]) {
    await q('insert into devices(principal_id,device_name,credential_hash,created_at) values($1,$2,$3,$2)',
      [user.id, name, hashToken('test-' + name)]);
  }
  const app = await buildServer({ db, logger: false });
  t.after(() => app.close());
  const api = (method, url, payload, actor = 'admin') => app.inject({ method, url,
    headers: actor ? { authorization: 'Bearer test-' + actor } : {}, payload });
  const draft = { base_revision: 0, base_url: base + '/draft/v1/', model: 'team/alpha', api_key: 'secret-fixture', json_mode: true };
  return { api, q, app, base, calls, draft, file, memory: '/projects/' + project.code + '/memory' };
}

function data(response) {
  assert.equal(response.statusCode, 200, response.body);
  assert.match(response.headers['cache-control'], /no-store/);
  assert.doesNotMatch(response.body, /secret-fixture|env-fixture|master\.key|private-upstream-error/);
  return response.json().data;
}

test('model settings require an active human administrator and reject invalid drafts before any outbound call',
  { skip: !database }, async t => withIntegrityFixture(database, 'modeladminacl', async db => {
    const { api, q, app, calls, draft } = await setup(t, db);
    for (const [method, route] of [['GET',path], ['PUT',path], ['POST',path + '/models'], ['POST',path + '/test']]) {
      const payload = method === 'GET' ? undefined : draft;
      assert.equal((await api(method,route,payload,null)).statusCode, 401);
      assert.equal((await api(method,route,payload,'member')).statusCode, 403);
    }
    for (const bad of [{ base_url: 'http://host.example/v1' }, { base_url: 'https://user:secret@gateway.example/v1' },
      { base_url: 'https://gateway.example/v1?key=secret' }, { base_url: 'https://gateway.example/v1#private' },
      { base_url: 'file:///some/file' }, { api_key: 'a\nb' }, { model: 'a\nb' }, { base_revision: -1 }, { source: 'environment' }]) {
      const result = await api('PUT', path, { ...draft, ...bad });
      assert.equal(result.statusCode, 400);
      assert.doesNotMatch(result.body, /secret-fixture|gateway\.example|env-fixture/);
    }
    const malformed = await app.inject({ method:'PUT', url:path, payload:'{"api_key":"secret-fixture",',
      headers:{ authorization:'Bearer test-admin', 'content-type':'application/json' } });
    assert.equal(malformed.statusCode,400);
    assert.doesNotMatch(malformed.body, /secret-fixture/);
    assert.equal((await api('PUT',path,{ ...draft,api_key:'x'.repeat(8500) })).statusCode,413);
    delete process.env.TSP_MEMORY_PROVIDER;
    await assert.rejects(requestMemoryJson(db, [{role:'user',content:'synthetic'}]), {code:'memory_model_unavailable'});
    await q("update users set pending_deletion=true where account='integrity.fixture'");
    assert.equal((await api('GET', path)).statusCode, 403);
    assert.equal((await api('PUT', path, draft)).statusCode, 403);
    assert.deepEqual(calls, []);
  }));

test('unsaved discovery and synthetic tests are isolated; encrypted saves reach the running queue, direct capture and center',
  { skip: !database }, async t => withIntegrityFixture(database, 'modeladminuse', async db => {
    const { api, q, calls, draft, base, file, memory } = await setup(t, db);
    const get = async () => data(await api('GET',path));
    assert.deepEqual(await get(), { source:'environment', revision:0, provider:'openai-compatible', model:'team/env',
      has_key:true, json_mode:true, enabled:true, base_url:base + '/env/v1' });
    assert.deepEqual(data(await api('POST',path + '/models',{...draft, model:undefined})).models, ['team/alpha','team/beta']);
    assert.deepEqual(data(await api('POST',path + '/test',draft)), { ok:true });
    assert.equal(calls[0].key, 'Bearer secret-fixture');
    assert.equal(calls[0].body, null);
    assert.equal(calls[1].body.model, draft.model);
    assert.equal((await get()).source, 'environment');
    await assert.rejects(stat(file), {code:'ENOENT'});
    const first = data(await api('PUT',path,draft));
    assert.equal(first.revision, 1);
    assert.equal(first.source, 'admin');
    assert.equal(first.has_key, true);
    const [stored] = await q('select memory_model_json from system_settings');
    assert.doesNotMatch(JSON.stringify(stored), /secret-fixture|env-fixture/);
    assert.equal((await readFile(file)).length, 32);
    if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600);
    const restarted = await buildServer({ db, logger:false });
    try {
      const afterRestart = await restarted.inject({ method:'GET', url:path, headers:{ authorization:'Bearer test-admin' } });
      assert.deepEqual(data(afterRestart), first);
    } finally { await restarted.close(); }
    assert.equal((await api('PUT', path, draft)).statusCode, 409);
    assert.equal((await api('POST',path + '/models',draft)).statusCode, 409);
    const sourceText = '我习惯先检查项目需求。';
    assert.equal((await api('POST', memory + '/capture-events', { sessionId:'active',eventId:'queue',sourceText })).statusCode, 202);
    assert.equal((await processNextMemoryCapture(db)).status, 'completed');
    assert.equal(calls[2].url, '/draft/v1/chat/completions');
    assert.equal(calls[2].key, 'Bearer secret-fixture');
    const next = { base_revision:1, base_url:first.base_url + '/chat/completions', model:'team/beta', json_mode:false };
    assert.equal(data(await api('PUT', path, next)).revision, 2);
    const direct = await api('POST',memory + '/captures',{sessionId:'active',eventId:'direct',sourceText:'我习惯最后检查测试。'});
    assert.equal(direct.statusCode, 200, direct.body);
    assert.equal(calls[3].body.model, next.model);
    assert.equal(calls[3].key, 'Bearer secret-fixture');
    assert.equal(calls[3].body.response_format, undefined);
    assert.doesNotMatch(JSON.stringify(calls.slice(0,2)), /我习惯/);
    const center = await api('GET','/account/memory-center');
    assert.equal(data(center).model.model, next.model);
    for (const result of [center,await api('GET','/platform/client-config',undefined,'member'),await api('GET','/admin/settings')]) {
      assert.doesNotMatch(result.body, /draft\/v1|secret-fixture|env-fixture|master\.key|memory_model_json/);
    }
    const alternate = { ...next, base_revision:2,base_url:base + '/different/v1' };
    data(await api('POST',path + '/test',alternate));
    assert.equal(calls[4].key, undefined);
    assert.equal(data(await api('PUT',path,alternate)).has_key,false);
    const reset = data(await api('PUT',path,{base_revision:3,reset:true}));
    assert.equal(reset.source,'environment');
    assert.equal(reset.revision,4);
    assert.equal(reset.model,'team/env');
    const audit = await q("select action,payload from audit_events where entity_type='system_settings'");
    assert.equal(audit.length,4);
    assert.doesNotMatch(JSON.stringify(audit), /secret-fixture|env-fixture|master\.key|draft\/v1|different\/v1/);
    data(await api('PUT',path,{...draft,base_revision:4}));
    const messages = [{ role:'user',content:'synthetic sleep summary' }];
    await requestMemoryJson(db, messages);
    assert.equal(calls[5].body.model, draft.model);
    assert.equal(calls[5].key, 'Bearer secret-fixture');
    process.env.TSP_MEMORY_ENABLED = '0';
    await assert.rejects(requestMemoryJson(db, messages), {code:'memory_model_unavailable'});
    assert.equal(calls.length,6);
  }));

test('gateway saves use independent revisions, environment credentials never migrate to a different endpoint, and lost keys fail closed',
  { skip: !database }, async t => withIntegrityFixture(database, 'modeladminrace', async db => {
    const { api, q, calls, draft, base, file } = await setup(t, db);
    const post = payload => api('POST',path + '/test',payload);
    for (const route of ['/busy', '/redirect']) {
      const result = await post({ ...draft, api_key:undefined, base_url:base + route });
      assert.equal(result.statusCode,503);
      assert.doesNotMatch(result.body, /secret-fixture|env-fixture|private-upstream-error/);
    }
    assert.equal(calls.length,2);
    assert.ok(calls.every(c => !c.key));
    const env = { base_revision:0, base_url:base + '/env/v1', model:'team/next' };
    data(await post(env));
    assert.equal(calls[2].key, 'Bearer env-fixture');
    data(await api('PUT',path,env));
    process.env.TSP_MEMORY_API_KEY = 'rotated-env-fixture';
    data(await post({ ...env, base_revision:1 }));
    assert.equal(calls[3].key, 'Bearer rotated-env-fixture');
    process.env.TSP_MEMORY_BASE_URL = base + '/changed/v1';
    const outOfDate = await post({ ...env,base_revision:1 });
    assert.equal(outOfDate.statusCode, 503);
    assert.equal(calls.length,4);
    const changed = { ...draft,base_revision:1 };
    const saves = await Promise.all(['team/one','team/two'].map(model => api('PUT',path,{...changed,model})));
    assert.deepEqual(saves.map(s => s.statusCode).sort(), [200,409]);
    assert.equal((await q('select revision from system_settings'))[0].revision, 0);
    await writeFile(file, Buffer.alloc(32, 1));
    assert.equal((await post({...changed,api_key:undefined,base_revision:2})).statusCode, 503);
    assert.equal(calls.length,4);
    const cleared = { ...changed,api_key:null,base_revision:2 };
    assert.equal(data(await api('PUT',path,cleared)).has_key,false);
    data(await post({...cleared,api_key:undefined,base_revision:3}));
    assert.equal(calls[4].key,undefined);
  }));
