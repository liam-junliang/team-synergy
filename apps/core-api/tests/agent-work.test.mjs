import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hashToken } from '@team-synergy/application';
import { buildServer } from '../dist/server.js';
import { processNextAgentSleep } from '../dist/agent-work-sleep.js';
import { closeTestDb, openTestDb, insertUser, insertTeam, insertProject, insertProjectMember } from './test-db.mjs';

async function fixture(t) {
  const config = {
    TSP_AGENT_SLEEP_IDLE_MINUTES: '30', TSP_MEMORY_ENABLED: '0', TSP_MEMORY_PROVIDER: 'openai-compatible',
    TSP_MEMORY_BASE_URL: 'http://127.0.0.1:3425/v1', TSP_MEMORY_MODEL: 'synthetic/model',
    TSP_MEMORY_API_KEY_FILE: '', TSP_MEMORY_API_KEY: '',
  };
  for (const [key, value] of Object.entries(config)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const original = globalThis.fetch;
  const requests = [];
  const model = response => {
    globalThis.fetch = async (url, init) => {
      requests.push({ url, body: JSON.parse(init.body) });
      return Response.json({ choices: [{ message: { content: JSON.stringify(await response()) } }] });
    };
  };
  model(() => ({ summary: '模型整理后的进度', lesson_ids: [0], superseded_ids: [] }));
  t.after(() => { globalThis.fetch = original; });
  const db = await openTestDb();
  const app = await buildServer({ db, logger: false });
  t.after(async () => { await app.close(); await closeTestDb(db); });
  const query = async (sql, values = []) => (await db.$client.query(sql, values)).rows;
  const created_at = new Date().toISOString();
  const owner = await insertUser(db, { account: 'journal-owner', display_name: 'Alice', created_at });
  const admin = await insertUser(db, { account: 'journal-admin', display_name: 'Admin', created_at, is_system_admin: true });
  for (const [actor, token] of [[owner, 'owner'], [admin, 'admin']]) {
    await query('INSERT INTO devices(principal_id, device_name, credential_hash, created_at) VALUES ($1,$2,$3,$4)',
      [actor.id, 'test CLI', hashToken(token), created_at]);
  }
  const team = await insertTeam(db, { name: 'Org', created_by: admin.id, owner_principal_id: admin.id, created_at });
  const project = await insertProject(db, { name: 'Work', member_policy: 'private', team_id: team.id, owner_principal_id: admin.id, created_by: admin.id, created_at });
  await insertProjectMember(db, { project_id: project.id, principal_id: owner.id, role: 'member', display_name: owner.display_name, created_at });
  const [agent, other] = await query("INSERT INTO registered_agents(principal_id,handle,handle_key,display_name) VALUES ($1,'@aa','aa','A'),($1,'@bb','bb','B') RETURNING id, code", [owner.id]);
  const base = '/agents/' + agent.code + '/work';
  const call = (method, path, payload, token = 'owner') => app.inject({
    method, url: base + path, headers: token ? { authorization: 'Bearer ' + token } : {}, ...(payload === undefined ? {} : { payload }),
  });
  const post = (event, token) => call('POST', '/events', { thread_key: 'thread', event_key: 'step', title: '工作主题', summary: '私有工作片段', ...event }, token);
  const sleep = code => call('POST', '/sleep', { thread_code: code });
  const bind = (enabled, target = project, who = agent) => app.inject({
    method: 'PUT', url: '/projects/' + target.code + '/agents/' + who.code + '/binding',
    headers: { authorization: 'Bearer owner' }, payload: { enabled },
  });
  const makeIdle = () => query("UPDATE agent_work_threads SET last_received_at = now() - interval '40 minutes'");
  const optIn = () => query('UPDATE registered_agents SET sleep_model_enabled = true WHERE id = $1', [agent.id]);
  return { db, app, requests, model, query, call, post, sleep, bind, agent, other, project, owner, makeIdle, optIn };
}

function data(response) {
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.headers['cache-control'], 'no-store');
  return response.json().data;
}

test('the memory center shows the same effective sleep interval as the worker, including manual-only deployments', async t => {
  const f = await fixture(t);
  for (const [value, minutes] of [['30', 30], ['0', 0], ['17', 17], ['invalid', 30], ['1441', 30]]) {
    process.env.TSP_AGENT_SLEEP_IDLE_MINUTES = value;
    const response = await f.app.inject({ method: 'GET', url: '/account/memory-center', headers: { authorization: 'Bearer owner' } });
    assert.equal(data(response).sleepIdleMinutes, minutes);
  }
});

test('work belongs to a live agent and its owner, and even administrators cannot bypass project grants', async t => {
  const f = await fixture(t);
  const project_code = f.project.code;
  assert.equal((await f.call('GET', '', undefined, null)).statusCode, 401);
  assert.equal((await f.post({}, 'admin')).statusCode, 404);
  assert.equal((await f.post({ project_code })).statusCode, 403);
  assert.equal((await f.call('GET', '?project=' + project_code)).statusCode, 403);
  assert.equal((await f.post({ transcript: 'Do not capture this' })).statusCode, 400);
  assert.equal((await f.post({ summary: 'x'.repeat(1201) })).statusCode, 400);
  data(await f.bind(true));
  const shared = data(await f.post({ project_code })).thread;
  const personal = data(await f.post({ title: '个人主题' })).thread;
  assert.notEqual(personal.thread_code, shared.thread_code);
  assert.equal(data(await f.call('GET', '')).threads.length, 2);
  assert.deepEqual(data(await f.call('GET', '?project=' + project_code)).threads, [shared]);
  assert.deepEqual(data(await f.call('GET', '?scope=personal')).threads, [personal]);
  assert.equal((await f.call('GET', '?scope=personal&project=' + project_code)).statusCode, 400);
  const path = '/' + shared.thread_code;
  assert.equal((await f.call('GET', path + '?scope=personal')).statusCode, 404);
  assert.equal((await f.call('GET', path, undefined, 'admin')).statusCode, 404);
  assert.equal((await f.call('DELETE', path, undefined, 'admin')).statusCode, 404);
  assert.equal((await f.app.inject({ method: 'GET', url: '/agents/' + f.other.code + '/work' + path, headers: { authorization: 'Bearer owner' } })).statusCode, 404);
  data(await f.bind(false));
  assert.equal((await f.call('GET', path)).statusCode, 404);
  assert.equal((await f.sleep(shared.thread_code)).statusCode, 404);
  assert.deepEqual(data(await f.call('GET', '')).threads, [personal]);
  data(await f.bind(true));
  await f.query('DELETE FROM members WHERE principal_id = $1', [f.owner.id]);
  assert.equal((await f.call('GET', path)).statusCode, 404);
  assert.equal((await f.call('GET', '?project=' + project_code)).statusCode, 403);
  assert.deepEqual(data(await f.call('GET', '')).threads, [personal]);
  await f.makeIdle();
  assert.equal((await processNextAgentSleep(f.db)).thread.thread_code, personal.thread_code);
  assert.equal(await processNextAgentSleep(f.db), null);
  await f.query('UPDATE registered_agents SET revoked_at = now() WHERE id = $1', [f.agent.id]);
  assert.equal((await f.call('GET', '')).statusCode, 404);
  assert.equal((await f.post({})).statusCode, 404);
});

test('work events are idempotent, ordered by occurrence and grouped by local day across hosts', async t => {
  const f = await fixture(t);
  const first = { occurred_at: '2025-10-29T16:15:00Z', host: 'codex' };
  const responses = (await Promise.all([f.post(first), f.post(first)])).map(data);
  assert.deepEqual(responses.map(x => x.duplicate).sort(), [false, true]);
  const code = responses[0].thread.thread_code;
  assert.equal((await f.post({ ...first, summary: 'conflicting text' })).statusCode, 409);
  data(await f.post({ occurred_at: '2025-10-29T15:00:00Z', host: 'opencode', event_key: 'earlier', title: '旧工作标题' }));
  const detail = data(await f.call('GET', '/' + code + '?limit=1'));
  assert.equal(detail.thread.event_count, 2);
  assert.equal(detail.thread.title, '工作主题');
  assert.equal(detail.events[0].host, 'codex');
  assert.equal(detail.has_more, true);
  const page = data(await f.call('GET', '/' + code + '?cursor=' + detail.events[0].event_code));
  assert.equal(page.events[0].host, 'opencode');
  assert.equal(page.has_more, false);
  assert.equal(data(await f.call('GET', '?day=2025-10-30&timezone=Asia%2FSingapore')).threads.length, 1);
  assert.equal(data(await f.call('GET', '?day=2025-10-30&timezone=UTC')).threads.length, 0);
  assert.equal((await f.call('GET', '?day=yesterday&timezone=Invalid%2FZone')).statusCode, 400);
  assert.equal((await f.call('GET', '?day=2025-02-30')).statusCode, 400);
  const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10) + 'T12:00:00Z';
  const done = data(await f.post({ thread_key: 'finished', occurred_at: yesterday, kind: 'complete' })).thread;
  const ongoing = data(await f.post({ thread_key: 'ongoing', occurred_at: yesterday, kind: 'pause' })).thread;
  data(await f.post({ thread_key: 'finished', event_key: 'again', kind: 'reopen' }));
  data(await f.post({ thread_key: 'finished', event_key: 'today', kind: 'complete' }));
  const active = data(await f.call('GET', '?day=yesterday&limit=1'));
  assert.equal(active.threads[0].thread_code, ongoing.thread_code);
  assert.equal(active.has_more, true);
  assert.equal(data(await f.call('GET', '?day=yesterday&limit=1&cursor=' + ongoing.thread_code)).threads[0].thread_code, done.thread_code);
  assert.equal((await f.post({ thread_key: 'finished', event_key: 'third' })).statusCode, 409);
});

test('rules coalesce progress, preserve pending steps through Stop and recheck the live project snapshot', async t => {
  const f = await fixture(t);
  data(await f.bind(true));
  const project_code = f.project.code;
  const at = n => '2025-05-10T10:00:0' + n + 'Z';
  const original = { project_code, kind: 'decision', summary: '先选定网关', occurred_at: at(0),
    pending: ['查模型', '跑测试'], completed: ['安装依赖'], artifacts: ['src/app.ts'], next_step: '查模型' };
  const code = data(await f.post(original)).thread.thread_code;
  data(await f.post({ project_code, event_key: 'second', kind: 'checkpoint', occurred_at: at(1),
    completed: ['安装依赖。', '查模型'], artifacts: ['src/app.ts', 'git:abc123'], next_step: '跑测试' }));
  await f.query('UPDATE projects SET current_snapshot = current_snapshot + 1 WHERE id = $1', [f.project.id]);
  const saved = data(await f.sleep(code));
  assert.equal(saved.processed, true);
  assert.equal(saved.thread.sleep_pending, false);
  assert.equal(saved.thread.checkpoint.event_count, 2);
  assert.equal(saved.thread.checkpoint.source, 'rules');
  assert.deepEqual(saved.thread.checkpoint.pending, ['跑测试']);
  assert.deepEqual(saved.thread.checkpoint.completed, ['安装依赖。', '查模型']);
  assert.deepEqual(saved.thread.checkpoint.artifacts, ['src/app.ts', 'git:abc123']);
  assert.deepEqual(saved.thread.checkpoint.lessons, ['先选定网关']);
  assert.equal(data(await f.sleep(code)).processed, false);
  assert.equal((await f.query('SELECT id FROM agent_work_checkpoints')).length, 1);
  const stop = { project_code, event_key: 'stop', host: 'codex', occurred_at: at(2), summary: 'Codex 回合结束。' };
  data(await f.post(stop));
  const detail = data(await f.call('GET', '/' + code));
  assert.deepEqual(detail.changes, { current_snapshot: 1, checkpoint_snapshot: 0, new_events: 1, project_changed: true });
  const snapshot = data(await f.sleep(code)).thread.checkpoint;
  assert.deepEqual(snapshot.pending, ['跑测试']);
  assert.equal(snapshot.next_step, '跑测试');
  data(await f.post({ ...stop, event_key: 'next', kind: 'pause', occurred_at: at(3), next_step: '处理迁移阻塞' }));
  assert.deepEqual(data(await f.sleep(code)).thread.checkpoint.superseded, ['跑测试']);
  data(await f.post({ ...stop, event_key: 'done', kind: 'complete', occurred_at: at(4) }));
  const done = data(await f.sleep(code)).thread;
  assert.equal(done.status, 'done');
  assert.deepEqual(done.checkpoint.pending, []);
  assert.equal(done.checkpoint.next_step, '');
  assert.deepEqual(f.requests, []);
  data(await f.call('DELETE', '/' + code));
  assert.equal(data(await f.call('GET', '')).threads.length, 0);
  assert.equal((await f.call('GET', '/' + code)).statusCode, 404);
  assert.equal((await f.post(original)).statusCode, 409);
  for (const table of ['agent_work_events', 'agent_work_checkpoints']) assert.equal((await f.query('SELECT id FROM ' + table)).length, 0);
  const [tombstone] = await f.query('SELECT * FROM agent_work_threads');
  assert.equal(tombstone.title, '');
  assert.equal(tombstone.thread_key, null);
  assert.equal(tombstone.event_count, 0);
});

test('offline completions clear earlier tasks across sleep batches without undoing newer decisions or re-sending old notes', async t => {
  const f = await fixture(t);
  const event = (hour, details) => f.post({ occurred_at: '2025-06-01T' + hour + ':00:00Z',
    event_key: 'at-' + hour, ...details });
  const code = data(await event('09', { pending: ['验收', '部署'], next_step: '验收', artifacts: ['v1'] })).thread.thread_code;
  data(await event('11', { kind: 'decision', summary: '决定先核对网关', next_step: '核对网关', artifacts: ['v3'] }));
  await f.optIn();
  process.env.TSP_MEMORY_ENABLED = '1';
  const initial = data(await f.sleep(code)).thread.checkpoint;
  assert.equal(initial.source, 'model');
  assert.equal(f.requests.length, 1);
  data(await event('10', { kind: 'result', summary: '验收结束', completed: ['验收。'], next_step: '部署', artifacts: ['v2'] }));
  const repaired = data(await f.sleep(code)).thread.checkpoint;
  assert.deepEqual(repaired.pending, ['部署']);
  assert.deepEqual(repaired.completed, ['验收。']);
  assert.equal(repaired.next_step, '核对网关');
  assert.equal(repaired.summary, initial.summary);
  assert.equal(repaired.source, 'model');
  assert.deepEqual(repaired.artifacts, ['v1', 'v2', 'v3']);
  assert.equal(f.requests.length, 1);
  data(await event('08', { summary: '更早的对话', completed: ['部署'] }));
  assert.deepEqual(data(await f.sleep(code)).thread.checkpoint.pending, ['部署']);
  assert.equal(f.requests.length, 1);
});

test('a host-only thread uses its latest change count and project revision until it receives a decision', async t => {
  const f = await fixture(t);
  data(await f.bind(true));
  const activity = (n, options = {}) => f.post({ host: 'codex', activity_only: true, project_code: f.project.code,
    event_key: 'stop-' + n, occurred_at: '2025-07-14T10:00:0' + n + 'Z', summary: n + ' 项改动', ...options });
  const code = data(await activity(1)).thread.thread_code;
  data(await activity(2));
  assert.equal(data(await f.sleep(code)).thread.checkpoint.summary, '2 项改动');
  await f.query('UPDATE projects SET current_snapshot = 5 WHERE id = $1', [f.project.id]);
  data(await activity(5));
  assert.equal(data(await f.sleep(code)).thread.checkpoint.summary, '5 项改动');
  assert.equal(data(await f.call('GET', '/' + code)).changes.checkpoint_snapshot, 5);
  data(await activity(3));
  assert.equal(data(await f.sleep(code)).thread.checkpoint.summary, '5 项改动');
  data(await activity(4, { activity_only: false, kind: 'decision', summary: '按新方案实施' }));
  assert.equal(data(await f.sleep(code)).thread.checkpoint.summary, '按新方案实施');
  data(await activity(6));
  assert.equal(data(await f.sleep(code)).thread.checkpoint.summary, '按新方案实施');
  assert.deepEqual(f.requests, []);
});

test('unresolved tasks survive a full checkpoint, overflow is visible, and closing an item brings the next one forward', async t => {
  const f = await fixture(t);
  const tasks = Array.from({ length: 25 }, (_, i) => '待验证 ' + i);
  const code = data(await f.post({ pending: tasks.slice(0, 12) })).thread.thread_code;
  data(await f.sleep(code));
  data(await f.post({ event_key: 'more', pending: tasks.slice(12, 24) }));
  data(await f.post({ event_key: 'last', pending: tasks.slice(24) }));
  const full = data(await f.sleep(code)).thread.checkpoint;
  assert.deepEqual(full.pending, tasks.slice(0, 24));
  assert.equal(full.next_step, tasks[0]);
  assert.equal(full.pending_omitted, 1);
  data(await f.post({ event_key: 'close', completed: [tasks[0]] }));
  const after = data(await f.sleep(code)).thread.checkpoint;
  assert.deepEqual(after.pending, tasks.slice(1));
  assert.equal(after.next_step, tasks[1]);
  assert.ok(!after.pending_omitted);
});

test('automatic sleep waits for inactivity, requires both opt-ins and confines the model to one topic', async t => {
  const f = await fixture(t);
  const start = data(await f.post({ thread_key: 'private', summary: '第一主题', artifacts: ['local-only/path.ts'] }));
  assert.equal(await processNextAgentSleep(f.db), null);
  await f.makeIdle();
  process.env.TSP_AGENT_SLEEP_IDLE_MINUTES = '0';
  assert.equal(await processNextAgentSleep(f.db), null);
  process.env.TSP_AGENT_SLEEP_IDLE_MINUTES = '30';
  process.env.TSP_MEMORY_ENABLED = '1';
  assert.equal((await processNextAgentSleep(f.db)).thread.checkpoint.source, 'rules');
  assert.equal(await processNextAgentSleep(f.db), null);
  assert.equal(f.requests.length, 0);
  await f.optIn();
  process.env.TSP_MEMORY_ENABLED = '0';
  data(await f.post({ thread_key: 'private', event_key: 'again', summary: '第一主题的后续' }));
  assert.equal(data(await f.sleep(start.thread.thread_code)).thread.checkpoint.source, 'rules');
  assert.equal(f.requests.length, 0);
  process.env.TSP_MEMORY_ENABLED = '1';
  const second = data(await f.post({ thread_key: 'second', summary: '第二主题', artifacts: ['local-only/path.ts'], pending: ['人工核对'] }));
  await f.makeIdle();
  const a = await Promise.all([processNextAgentSleep(f.db), processNextAgentSleep(f.db)]);
  assert.equal(a.filter(Boolean).length, 1);
  const result = a.find(Boolean);
  assert.equal(result.thread.thread_code, second.thread.thread_code);
  assert.equal(result.thread.checkpoint.source, 'model');
  assert.equal(result.thread.checkpoint.summary, '模型整理后的进度');
  assert.deepEqual(result.thread.checkpoint.lessons, ['第二主题']);
  assert.deepEqual(result.thread.checkpoint.pending, ['人工核对']);
  assert.deepEqual(result.thread.checkpoint.artifacts, ['local-only/path.ts']);
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].url, 'http://127.0.0.1:3425/v1/chat/completions');
  const sent = JSON.stringify(f.requests[0].body.messages);
  assert.match(sent, /第二主题/);
  assert.doesNotMatch(sent, /第一主题|local-only|journal-owner|人工核对/);
  assert.equal(await processNextAgentSleep(f.db), null);
  const secret = data(await f.post({ thread_key: 'sensitive', summary: 'api_key=local-secret' }));
  assert.equal(data(await f.sleep(secret.thread.thread_code)).thread.checkpoint.source, 'rules');
  assert.equal(f.requests.length, 1);
  f.model(() => ({ summary: '无效的来源', lesson_ids: [99] }));
  const bad = data(await f.post({ thread_key: 'invalid', summary: '安全退回本地' }));
  const fallback = data(await f.sleep(bad.thread.thread_code));
  assert.equal(fallback.thread.checkpoint.source, 'rules');
  assert.equal(fallback.thread.checkpoint.summary, '安全退回本地');
  assert.equal(data(await f.sleep(bad.thread.thread_code)).processed, false);
  assert.equal(f.requests.length, 2);
});

test('in-flight model completion cannot overwrite a newer event or resurrect a forgotten topic', async t => {
  const f = await fixture(t);
  process.env.TSP_MEMORY_ENABLED = '1';
  await f.optIn();
  const code = data(await f.post({})).thread.thread_code;
  async function race(action) {
    const started = Promise.withResolvers();
    const response = Promise.withResolvers();
    f.model(() => { started.resolve(); return response.promise; });
    const pending = f.sleep(code).then(value => value);
    await Promise.race([started.promise, pending.then(result => { throw new Error(result.body); })]);
    try {
      assert.equal((await f.sleep(code)).statusCode, 409);
      await action();
    } finally {
      response.resolve({ summary: '不应被接纳的过期结果' });
    }
    return pending;
  }
  const superseded = data(await race(() => f.post({ event_key: 'later', summary: '更新后的进展' }).then(data)));
  assert.equal(superseded.processed, false);
  assert.equal(superseded.thread.sleep_pending, true);
  assert.equal(superseded.thread.checkpoint, null);
  assert.equal(superseded.thread.summary, '更新后的进展');
  assert.equal((await race(() => f.call('DELETE', '/' + code).then(data))).statusCode, 404);
  assert.equal((await f.query('SELECT id FROM agent_work_checkpoints')).length, 0);
  assert.equal((await f.query('SELECT id FROM agent_work_events')).length, 0);
});

test('automatic host activity preserves manual intent, closed status, pending steps, and avoids model charges', async t => {
  const f = await fixture(t);
  const code = data(await f.post({ kind: 'pause', title: '结算页', summary: '已复现地址错误', next_step: '查选择器', pending: ['查选择器'] })).thread.thread_code;
  await f.optIn();
  process.env.TSP_MEMORY_ENABLED = '1';
  const activity = { title: 'Codex 回合', event_key: 'auto-1', activity_only: true, host: 'codex', summary: '本轮完成', artifacts: ['git:123'] };
  assert.equal((await f.post({ ...activity, kind: 'reopen' })).statusCode, 400);
  assert.equal((await f.post({ ...activity, completed: ['不允许'] })).statusCode, 400);
  const a = data(await f.post(activity));
  assert.equal(a.thread.title, '结算页');
  assert.equal(a.thread.summary, '已复现地址错误');
  assert.equal(a.thread.status, 'paused');
  assert.equal(a.thread.host, 'codex');
  assert.equal(a.event.activity_only, true);
  const checkpoint = data(await f.sleep(code)).thread.checkpoint;
  assert.deepEqual(checkpoint.pending, ['查选择器']);
  assert.deepEqual(checkpoint.artifacts, ['git:123']);
  assert.equal(checkpoint.next_step, '查选择器');
  assert.equal(f.requests.length, 1);
  assert.doesNotMatch(JSON.stringify(f.requests[0].body), /本轮完成/);
  data(await f.post({ ...activity, event_key: 'auto-2', artifacts: ['git:456'] }));
  const refreshed = data(await f.sleep(code)).thread.checkpoint;
  assert.deepEqual(refreshed.artifacts, ['git:123', 'git:456']);
  assert.equal(refreshed.summary, checkpoint.summary);
  assert.equal(f.requests.length, 1);
  data(await f.post({ title: '结算页', event_key: 'close', kind: 'complete', summary: '验收完成' }));
  const done = data(await f.post({ ...activity, event_key: 'auto-3' })).thread;
  assert.equal(done.status, 'done');
  assert.equal(done.summary, '验收完成');
});

test('spring-forward local days do not include adjacent activity, and expired leases can be reclaimed', async t => {
  const f = await fixture(t);
  for (const [thread_key, occurred_at] of [
    ['before', '2025-03-09T04:59:59Z'], ['start', '2025-03-09T05:00:00Z'],
    ['end', '2025-03-10T03:59:59Z'], ['after', '2025-03-10T04:00:00Z'],
  ]) data(await f.post({ thread_key, occurred_at }));
  const day = data(await f.call('GET', '?day=2025-03-09&timezone=America%2FNew_York'));
  assert.deepEqual(day.threads.map(thread => thread.thread_key), ['end', 'start']);
  await f.makeIdle();
  await f.query("UPDATE agent_work_threads SET sleep_token = 'lease', lease_until = now() + interval '1 minute'");
  assert.equal(await processNextAgentSleep(f.db), null);
  await f.query("UPDATE agent_work_threads SET lease_until = now() - interval '1 second' WHERE thread_key = 'start'");
  assert.equal((await processNextAgentSleep(f.db)).thread.thread_key, 'start');
  assert.equal(await processNextAgentSleep(f.db), null);
});

test('a burst is processed in bounded batches, and delayed host metadata never outranks decisions', async t => {
  const f = await fixture(t);
  const base = Date.parse('2025-05-10T16:00:00Z');
  const event = (n, fields = {}) => f.post({
    occurred_at: new Date(base + n * 1000).toISOString(), event_key: 'step-' + n, title: '主题 ' + n,
    summary: '第 ' + n + ' 步', ...fields,
  });
  const code = data(await event(1, { pending: ['检查日志'], next_step: '检查日志' })).thread.thread_code;
  for (let n = 2; n <= 65; n++) data(await event(n, { activity_only: true }));
  const partial = data(await f.sleep(code));
  assert.equal(partial.thread.checkpoint.event_count, 64);
  assert.equal(partial.thread.sleep_pending, true);
  assert.equal(partial.thread.checkpoint.next_step, '检查日志');
  const finished = data(await f.sleep(code));
  assert.equal(finished.thread.checkpoint.event_count, 65);
  assert.equal(finished.thread.sleep_pending, false);
  assert.equal(finished.thread.checkpoint.summary, '第 1 步');
  // A manual update delayed by the network happened after the last real note, before the latest heartbeat.
  const delayed = data(await event(50.5, { kind: 'pause', pending: ['跑回归'] }));
  assert.equal(delayed.thread.status, 'paused');
  assert.equal(delayed.thread.title, '主题 50.5');
  assert.equal(delayed.thread.summary, '第 50.5 步');
  assert.equal(delayed.thread.last_event_at, new Date(base + 65000).toISOString());
  const older = data(await event(0, { kind: 'complete' }));
  assert.equal(older.thread.status, 'paused');
  const state = data(await f.sleep(code)).thread;
  assert.deepEqual(state.checkpoint.pending, ['检查日志', '跑回归']);
  assert.equal(state.checkpoint.event_count, 67);
  assert.equal(state.checkpoint.summary, '第 50.5 步');
  assert.equal(data(await f.sleep(code)).processed, false);
  assert.deepEqual(f.requests, []);
});

test('project access is checked again before a delayed model result can be persisted', async t => {
  const f = await fixture(t);
  data(await f.bind(true));
  await f.optIn();
  process.env.TSP_MEMORY_ENABLED = '1';
  const code = data(await f.post({ project_code: f.project.code })).thread.thread_code;
  f.model(async () => {
    data(await f.bind(false));
    return { summary: '该结果不可写入' };
  });
  assert.equal((await f.sleep(code)).statusCode, 404);
  assert.equal((await f.query('SELECT id FROM agent_work_checkpoints')).length, 0);
  assert.equal((await f.call('GET', '/' + code)).statusCode, 404);
  await f.makeIdle();
  assert.equal(await processNextAgentSleep(f.db), null);
  assert.equal(f.requests.length, 1);
});

async function crossProject(t) {
  const f = await fixture(t);
  const created_at = new Date().toISOString();
  const second = await insertProject(f.db, { name: 'Other', member_policy: 'private', team_id: f.project.team_id,
    owner_principal_id: f.project.owner_principal_id, created_by: f.project.created_by, created_at });
  await insertProjectMember(f.db, { project_id: second.id, principal_id: f.owner.id, role: 'member', display_name: f.owner.display_name, created_at });
  data(await f.bind(true));
  data(await f.bind(true, second));
  const checkpoint = async input => {
    const code = data(await f.post(input)).thread.thread_code;
    data(await f.sleep(code));
    return code;
  };
  const detail = async (code, suffix = '') => data(await f.call('GET', '/' + code + suffix));
  return { ...f, second, checkpoint, detail };
}

test('cross-project suggestions are live, minimal, scoped to an owner and agent, and only available in all-work detail', async t => {
  const f = await crossProject(t);
  const artifacts = ['git:' + 'ab'.repeat(20)];
  const project_code = f.project.code;
  const original = await f.checkpoint({ project_code, artifacts, thread_key: 'web:random', summary: 'Source notes' });
  const peer = { project_code: f.second.code, artifacts: [artifacts[0].toUpperCase().replace('GIT:', 'git:')],
    thread_key: 'codex:random', title: 'Shared revision', summary: 'Private peer details' };
  const linked = data(await f.post(peer)).thread.thread_code;
  const personal = await f.checkpoint({ artifacts, thread_key: 'personal' });
  await f.checkpoint({ project_code, artifacts, thread_key: 'same-project' });
  assert.deepEqual((await f.detail(original)).related, []);
  data(await f.sleep(linked));
  data(await f.bind(true, f.second, f.other));
  const otherCall = (path, payload) => f.app.inject({ method: 'POST', url: '/agents/' + f.other.code + '/work/' + path,
    headers: { authorization: 'Bearer owner' }, payload });
  const other = data(await otherCall('events', { ...peer, event_key: 'step', title: 'Other agent' }));
  data(await otherCall('sleep', { thread_code: other.thread.thread_code }));
  const expected = [{ thread_code: linked, title: peer.title, project_code: f.second.code, reason: 'git' }];
  const view = await f.detail(original);
  assert.deepEqual(view.related, expected);
  assert.doesNotMatch(JSON.stringify(view), /Private peer details|Other agent|codex:random/);
  assert.equal('related' in await f.detail(original, '?project=' + project_code), false);
  assert.equal('related' in await f.detail(personal, '?scope=personal'), false);
  assert.equal('related' in await f.detail(personal), false);
  assert.equal((await f.call('GET', '/' + original, undefined, 'admin')).statusCode, 404);
  data(await f.post({ ...peer, event_key: 'changed' }));
  assert.deepEqual((await f.detail(original)).related, []);
  data(await f.sleep(linked));
  assert.deepEqual((await f.detail(original)).related, expected);
  data(await f.bind(false, f.second));
  assert.deepEqual((await f.detail(original)).related, []);
  data(await f.bind(true, f.second));
  await f.query("UPDATE projects SET status = 'archived' WHERE id = $1", [f.second.id]);
  assert.deepEqual((await f.detail(original)).related, []);
  await f.query("UPDATE projects SET status = 'active' WHERE id = $1", [f.second.id]);
  assert.deepEqual((await f.detail(original)).related, expected);
  await f.query('DELETE FROM members WHERE principal_id = $1 AND project_id = $2', [f.owner.id, f.second.id]);
  assert.deepEqual((await f.detail(original)).related, []);
  assert.equal((await f.call('GET', '/' + linked)).statusCode, 404);
  await f.query('UPDATE registered_agents SET revoked_at = now() WHERE id = $1', [f.agent.id]);
  assert.equal((await f.call('GET', '/' + original)).statusCode, 404);
  assert.deepEqual(f.requests, []);
});

test('only explicit work links or full nonzero Git references match, returning four most recent suggestions at most', async t => {
  const f = await crossProject(t);
  const first = f.project.code;
  const second = f.second.code;
  const artifacts = ['git:abcde12', 'git:' + '0'.repeat(40), 'git:' + 'f'.repeat(41), 'README.md'];
  for (const thread_key of ['thread', 'web:identical-key', 'codex:identical-key', 'link:abc']) {
    const source = await f.checkpoint({ project_code: first, thread_key, artifacts });
    await f.checkpoint({ project_code: second, thread_key, artifacts });
    assert.deepEqual((await f.detail(source)).related, []);
  }
  const thread_key = 'link:design-system/2026';
  const git = ['git:' + 'c1'.repeat(32)];
  const source = await f.checkpoint({ project_code: first, thread_key, artifacts: git });
  const sibling = await f.checkpoint({ project_code: second, thread_key });
  assert.equal((await f.detail(source)).related[0].reason, 'thread_key');
  data(await f.call('DELETE', '/' + sibling));
  assert.deepEqual((await f.detail(source)).related, []);
  const codes = [];
  for (let i = 1; i <= 5; i++) {
    codes.push(await f.checkpoint({ project_code: second, thread_key: 'topic-' + i,
      occurred_at: '2025-07-0' + i + 'T12:00:00Z', artifacts: git }));
  }
  const related = (await f.detail(source)).related;
  assert.deepEqual(related.map(r => r.thread_code), codes.slice(1).reverse());
  assert.ok(related.every(r => r.reason === 'git'));
  data(await f.post({ project_code: first, thread_key, event_key: 'new' }));
  assert.deepEqual((await f.detail(source)).related, []);
  assert.deepEqual(f.requests, []);
});
