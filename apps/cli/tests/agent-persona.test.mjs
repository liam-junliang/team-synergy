import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const agent = 'A'.repeat(20), project = 'P'.repeat(20), thread = 'B'.repeat(20), member = 'C'.repeat(20);
const run = { agent_code: agent, handle: '@echo', display_name: '阿澈', persona: '先说依据', revision: 3,
  agreements: ['不要自动发布'], skills: ['editor'], project_code: project, project_bound: true,
  sleep_model_enabled: false, unread_inbox_count: 1 };
const item = { thread_code: thread, title: '接入设计', thread_key: 'onboarding', project_code: project, status: 'paused',
  last_event_at: '2026-12-13T12:00:00Z', event_count: 3, summary: '本机已验证', host: 'codex', sleep_pending: false,
  checkpoint: { summary: '验证过本机接入', completed: ['加载人格'], pending: ['换设备验证'], artifacts: ['intro.md'],
    next_step: '复测接续', lessons: [], superseded: [], source: 'rules', event_count: 3, created_at: '2026-12-13T12:00:00Z' } };

async function fixture(t, bound = true) {
  const root = mkdtempSync(path.join(tmpdir(), 'tsp-persona-'));
  const cwd = path.join(root, 'workspace'), home = path.join(root, 'home'), codex = path.join(root, 'harness');
  for (const dir of [cwd, home, codex]) mkdirSync(dir);
  t.after(() => { assert.equal(path.dirname(root), path.resolve(tmpdir())); rmSync(root, { recursive: true, force: true }); });
  const runtime = { ...run, ...(!bound && { project_code: null, project_bound: false }) };
  const requests = [], events = [], skills = new Map(), topics = [{ ...item, project_code: runtime.project_code }];
  const pages = new Map();
  let revoked = false;
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, 'http://fixture.invalid'), route = url.pathname, auth = req.headers.authorization;
    const body = raw ? JSON.parse(raw) : undefined;
    requests.push({ route, method: req.method, auth, body, params: Object.fromEntries(url.searchParams),
      portraitCount: req.headers['x-tsp-portrait-count'] });
    const ok = data => res.end(JSON.stringify({ ok: true, data }));
    const failure = () => res.writeHead(403).end(JSON.stringify({ ok: false, error: { code: 'access_denied', message: 'unavailable' } }));
    if (revoked) return failure();
    if (route === '/agents/' + agent + '/heartbeat' || route.startsWith('/agents/tools/')) {
      return auth === 'Bearer derived-test' ? ok({ delivered: true }) : failure();
    }
    if (auth !== 'Bearer member-test') return failure();
    if (route === '/agents') return ok([{ ...runtime, owner_user_code: member, revoked_at: null }]);
    if (route === '/agents/' + agent + '/runtime') return ok(runtime);
    if (route.startsWith('/agents/' + agent + '/skills/')) return ok(skills.get(route.split('/').at(-1)));
    if (route === '/agents/sessions/derive') return ok({ session_token: 'derived-test', agent: { agent_code: agent } });
    if (route === '/agents/' + agent + '/work') return ok(pages.get(url.searchParams.get('cursor')) ?? { threads: topics, has_more: false });
    if (route === '/agents/' + agent + '/work/' + thread) return ok({
      thread: topics[0], events, has_more: false,
      changes: { project_changed: true, current_snapshot: 9, checkpoint_snapshot: 7, new_events: 0 },
    });
    if (route === '/agents/' + agent + '/work/events') return ok({ thread: topics[0], event: { ...body, event_code: 'E'.repeat(20) }, duplicate: false });
    if (route === '/auth/whoami') return ok({ user_code: member });
    if (route === '/projects/' + project) return ok({ project_code: project, status: 'active' });
    return failure();
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => server.close());
  const api = 'http://127.0.0.1:' + server.address().port;
  const env = { ...process.env, HOME: root, USERPROFILE: root, TSP_API_URL: api, TSP_HOME: home, CODEX_HOME: codex };
  for (const key of Object.keys(env)) if (/^GIT_/iu.test(key)) delete env[key];
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = path.join(root, 'fixture.gitconfig');
  for (const key of ['TSP_DEVICE_TOKEN', 'TSP_TOKEN', 'TSP_PRINCIPAL_CODE', 'TSP_DEVICE_SESSION_CODE', 'TSP_AGENT_SESSION_TOKEN',
    'TSP_AGENT_CODE', 'TSP_AGENT_HANDLE', 'TSP_MEMORY_REQUIRE_TURN', 'TSP_MEMORY_TASK_ID', 'TSP_MEMORY_TASK_NEEDS']) delete env[key];
  function bind(code) {
    mkdirSync(path.join(cwd, '.agent'), { recursive: true });
    writeFileSync(path.join(cwd, '.agent', 'bound-project.yaml'), 'project_code: ' + code + '\napi_url: ' + api + '\nbound_at: now\n');
  }
  function login(userCode) {
    writeFileSync(path.join(home, 'auth.json'), JSON.stringify({ api_url: api, device_token: 'member-test', user_code: userCode,
      device_code: 'D'.repeat(20), device_name: 'fixture' }));
  }
  if (bound) bind(project);
  login(member);
  const hooksFile = path.join(codex, 'hooks.json');
  const existing = { type: 'command', command: 'another-hook' };
  writeFileSync(hooksFile, JSON.stringify({ other: 'preserved', hooks: { SessionStart: [{ hooks: [existing] }] } }));
  const hooks = () => JSON.parse(readFileSync(hooksFile, 'utf8'));
  async function execute(args, input = '', overrides = {}) {
    const child = spawn(process.execPath, [cli, ...args], { cwd, windowsHide: true, env: { ...env, ...overrides } });
    let out = '', err = '';
    child.stdout.setEncoding('utf8').on('data', x => out += x);
    child.stderr.setEncoding('utf8').on('data', x => err += x);
    child.stdin.end(input);
    const [code] = await once(child, 'close');
    assert.doesNotMatch(out + err, /member-test|derived-test|private-transcript|do-not-upload/);
    return { code, out, err };
  }
  async function command(args, success = true) {
    const result = await execute(['agent', ...args]);
    assert.equal(result.code, success ? 0 : 1, result.out + result.err);
    const envelope = JSON.parse(result.out);
    return success ? envelope.data : envelope.error;
  }
  async function mcp(frames, flags = [], overrides = {}) {
    const lines = [{ method: 'initialize', params: { protocolVersion: '2025-11-25' } }, ...frames].map((frame, id) =>
      JSON.stringify({ jsonrpc: '2.0', id, ...frame })).join('\n') + '\n';
    const result = await execute(['mcp', ...flags], lines, overrides);
    assert.equal(result.code, 0, result.err);
    return result.out.trim().split('\n').map(line => JSON.parse(line));
  }
  async function hook(key, data) {
    const result = await execute(['agent', 'codex-hook', '--scope', key], JSON.stringify({
      cwd, session_id: 'private-session', transcript_path: 'private-transcript', ...data,
    }));
    assert.equal(result.code, 0, result.err);
    return JSON.parse(result.out);
  }
  return { root, cwd, home, env, hooks, hooksFile, hook, bind, login, runtime, requests, topics, pages, events, skills, execute, command, mcp,
    revoke: () => { revoked = true; } };
}

test('a selection is pinned to account, API, device and workspace and never caches persona text', async t => {
  const f = await fixture(t);
  assert.equal((await f.command(['use', 'echo'])).agent_code, agent);
  assert.equal((await f.command(['current'])).persona, '先说依据');
  f.runtime.persona = '先说反例';
  assert.equal((await f.command(['current'])).persona, '先说反例');
  const runtime = f.requests.find(r => r.route.endsWith('/runtime'));
  assert.equal(runtime.params.project, project);
  assert.equal(runtime.portraitCount, '8');
  f.runtime.portrait = 7;
  assert.equal((await f.command(['current'])).portrait, 7);
  for (const file of readdirSync(f.home, { recursive: true }).filter(name => name.endsWith('.json') && name !== 'auth.json')) {
    assert.doesNotMatch(readFileSync(path.join(f.home, file), 'utf8'), /先说依据|不要自动发布|member-test/);
  }
  f.login('Z'.repeat(20));
  assert.equal((await f.command(['current'], false)).code, 'agent_not_selected');
  f.login(member); f.bind('Q'.repeat(20));
  assert.equal((await f.command(['current'], false)).code, 'agent_not_selected');
  f.bind(project); f.revoke();
  assert.equal((await f.command(['current'], false)).code, 'access_denied');
  await f.command(['clear']);
  assert.equal((await f.command(['current'], false)).code, 'agent_not_selected');
});

test('history disambiguates yesterday, checks current changes, and keeps checkpoint scope fixed', async t => {
  const f = await fixture(t);
  await f.command(['use', '@echo']);
  f.topics.push({ ...item, thread_code: 'T'.repeat(20), title: '另一个主题' });
  const choices = await f.command(['resume', '--timezone', 'Asia/Singapore']);
  assert.equal(choices.selection_required, true);
  assert.equal(choices.threads.length, 2);
  assert.equal(choices.next_cursor, null);
  assert.match(choices.guidance, /thread_code/);
  const list = f.requests.find(r => r.route.endsWith('/work'));
  assert.equal(list.params.project, project);
  assert.equal(list.params.day, 'yesterday');
  assert.equal(list.params.timezone, 'Asia/Singapore');
  assert.ok(!f.requests.some(r => r.route.endsWith('/work/' + thread)));
  f.topics.pop();
  const resumed = await f.command(['resume']);
  assert.equal(resumed.changes.project_changed, true);
  assert.equal(resumed.local_git, undefined);
  assert.match(resumed.guidance, /核对 Git 版本/);
  assert.deepEqual(resumed.thread.checkpoint.pending, ['换设备验证']);
  assert.equal(resumed.thread.checkpoint.pending_count, 1);
  await f.command(['checkpoint', '--thread', 'onboarding', '--title', '接入设计', '--summary', '本机已验证',
    '--next', '跨设备验证', '--artifact', 'intro.md', '--event', 'test-event']);
  const body = f.requests.find(r => r.route.endsWith('/events')).body;
  assert.deepEqual(body, { project_code: project, event_key: 'test-event', thread_key: 'onboarding', title: '接入设计',
    summary: '本机已验证', next_step: '跨设备验证', host: 'cli', kind: 'checkpoint', artifacts: ['intro.md'] });
  f.runtime.project_bound = false;
  assert.equal((await f.command(['history'], false)).code, 'agent_project_unbound');
  assert.equal(f.requests.filter(r => r.route.endsWith('/work')).length, 2);
});

test('project-free work is explicitly scoped to private topics', async t => {
  const f = await fixture(t, false);
  await f.command(['use', 'echo']);
  await f.command(['history']);
  assert.equal(f.requests.find(r => r.route.endsWith('/work')).params.scope, 'personal');
  f.topics[0].checkpoint = null;
  const event = { kind: 'progress', occurred_at: '2026-12-13T12:00:00Z', completed: [], pending: ['整理材料'],
    artifacts: ['intro.md'], next_step: '校对格式', summary: '未整理进度', ignored: 'do-not-upload' };
  f.events.push({ ...event, activity_only: true, summary: '通用结束事件' }, event);
  const resumed = await f.command(['resume', thread]);
  assert.deepEqual(resumed.events[0].pending, ['整理材料']);
  assert.equal(resumed.events[0].summary, '未整理进度');
  assert.equal(resumed.events[0].next_step, '校对格式');
  assert.equal(f.requests.at(-1).params.scope, 'personal');
  f.topics[0].project_code = project;
  assert.equal((await f.command(['resume', thread], false)).code, 'agent_work_scope_mismatch');
});

test('Codex startup is bounded, recording is opt-in, and hooks preserve existing user configuration', async t => {
  const f = await fixture(t), original = f.hooks().hooks.SessionStart[0];
  const keyOf = () => f.hooks().hooks.SessionStart[1].hooks[0].command.match(/[a-f0-9]{64}/u)[0];
  const start = { hook_event_name: 'SessionStart', source: 'startup' };
  const stop = { hook_event_name: 'Stop', stop_hook_active: false, turn_id: 'private-turn', last_assistant_message: 'do-not-upload' };
  await f.command(['use', 'echo', '--codex']);
  assert.equal(f.hooks().hooks.Stop, undefined);
  const noLog = await f.hook(keyOf(), start);
  assert.match(noLog.hookSpecificOutput.additionalContext, /先说依据/);
  assert.doesNotMatch(noLog.hookSpecificOutput.additionalContext, /thread_key/);
  assert.deepEqual(await f.hook(keyOf(), stop), {});
  await f.command(['use', 'echo', '--codex', '--record-work']);
  const key = keyOf(), hooks = f.hooks().hooks;
  await f.command(['use', 'echo', '--codex', '--record-work']);
  assert.deepEqual(f.hooks().hooks, hooks);
  assert.equal(hooks.SessionStart.length, 2);
  assert.equal(hooks.Stop.length, 1);
  assert.match(hooks.SessionStart[1].hooks[0].commandWindows, /^& '/);
  assert.equal(hooks.UserPromptSubmit, undefined);
  f.runtime.persona = '摘要'.repeat(750) + '超出预算';
  for (const source of ['resume', 'compact']) {
    const { hookSpecificOutput } = await f.hook(key, { ...start, source });
    assert.equal(hookSpecificOutput.hookEventName, 'SessionStart');
    assert.match(hookSpecificOutput.additionalContext, /不要自动发布/);
    assert.match(hookSpecificOutput.additionalContext, /记忆和旧授权/);
    assert.match(hookSpecificOutput.additionalContext, /thread_key/);
    assert.doesNotMatch(hookSpecificOutput.additionalContext, /超出预算|private-session/);
  }
  assert.deepEqual(await f.hook(key, { ...start, cwd: f.home }), {});
  assert.deepEqual(await f.hook(key, { ...stop, stop_hook_active: true }), {});
  assert.deepEqual(await f.hook(key, { ...stop, session_id: 'other' }), {});
  assert.equal(f.requests.filter(r => r.route.endsWith('/events')).length, 0);
  assert.deepEqual(await f.hook(key, stop), {});
  assert.deepEqual(await f.hook(key, stop), {});
  const writes = f.requests.filter(r => r.route.endsWith('/events'));
  assert.equal(writes.length, 1);
  assert.equal(writes[0].body.host, 'codex');
  assert.equal(writes[0].body.activity_only, true);
  assert.equal(writes[0].body.project_code, project);
  assert.doesNotMatch(JSON.stringify(writes), /private-transcript|private-session|private-turn|do-not-upload/);
  f.revoke();
  assert.equal((await f.hook(key, start)).hookSpecificOutput, undefined);
  assert.equal((await f.command(['clear'])).cleared, true);
  assert.deepEqual(f.hooks().hooks.SessionStart, [original]);
  assert.deepEqual(f.hooks().hooks.Stop, []);
  assert.equal(f.hooks().other, 'preserved');
});

test('clearing a selection leaves user edits intact and disables stale hook commands', async t => {
  const f = await fixture(t);
  await f.command(['use', 'echo', '--codex']);
  const config = f.hooks(), entry = config.hooks.SessionStart[1].hooks[0];
  const oldKey = entry.command.match(/[a-f0-9]{64}/u)[0];
  entry.timeout = 20;
  writeFileSync(f.hooksFile, JSON.stringify(config));
  const cleared = await f.command(['clear']);
  assert.ok(cleared.cleared && cleared.hook_cleanup_required);
  assert.deepEqual(f.hooks(), config);
  assert.equal((await f.command(['current'], false)).code, 'agent_not_selected');
  await f.command(['use', 'echo', '--codex']);
  assert.deepEqual(await f.hook(oldKey, { hook_event_name: 'SessionStart', source: 'startup' }), {});
});

const call = (name, args = {}) => ({ method: 'tools/call', params: { name, arguments: args } });
const list = { method: 'tools/list' };
const names = frame => frame.result.tools.map(tool => tool.name);
const payload = frame => JSON.parse(frame.result.content[0].text);

test('CLI history can reach the ninth topic on servers that use the last thread as the cursor', async t => {
  const f = await fixture(t);
  const subjects = Array.from({ length: 8 }, (_, i) => ({ ...item, thread_code: String(i + 1).repeat(20) }));
  const cursor = subjects.at(-1).thread_code;
  f.pages.set(null, { threads: subjects, has_more: true });
  f.pages.set(cursor, { threads: f.topics, has_more: false });
  await f.command(['use', 'echo']);
  const filters = ['--day', '2026-12-13', '--timezone', 'Asia/Singapore'];
  const first = await f.command(['resume', ...filters]);
  assert.equal(first.selection_required, true);
  assert.equal(first.next_cursor, cursor);
  assert.ok(first.guidance.includes('tsp agent history'));
  assert.ok(first.guidance.includes('--cursor ' + cursor));
  const last = await f.command(['history', ...filters, '--cursor', first.next_cursor]);
  assert.equal(last.threads.length, 1);
  assert.equal(last.threads[0].thread_code, thread);
  assert.equal(last.next_cursor, null);
  assert.equal(last.has_more, false);
  assert.deepEqual(f.requests.at(-1).params, {
    day: '2026-12-13', timezone: 'Asia/Singapore', project, limit: '8', cursor,
  });
  assert.ok(!f.requests.some(r => r.route.endsWith('/work/' + thread)));
  assert.equal((await f.command(['resume', last.threads[0].thread_code])).thread.thread_code, thread);
  assert.equal((await f.command(['history', '--cursor', 'bad'], false)).code, 'agent_invalid_input');
});

test('history rejects invalid and repeated next cursors instead of suggesting an endless page', async t => {
  const f = await fixture(t);
  await f.command(['use', 'echo']);
  const cursor = 'K'.repeat(20);
  f.pages.set(null, { threads: f.topics, has_more: true, next_cursor: 'bad' });
  f.pages.set(cursor, { threads: f.topics, has_more: true, next_cursor: cursor });
  assert.equal((await f.command(['resume'], false)).code, 'agent_work_page_invalid');
  assert.equal((await f.command(['history', '--cursor', cursor], false)).code, 'agent_work_page_invalid');
  assert.ok(!f.requests.some(r => r.route.endsWith('/work/' + thread)));
});

test('MCP preserves the server cursor and requires a choice even when only one candidate appears on a page', async t => {
  const f = await fixture(t, false);
  const cursor = 'K'.repeat(20);
  f.pages.set(null, { threads: [{ ...f.topics[0], thread_code: 'X'.repeat(20) }], has_more: true, next_cursor: cursor });
  f.pages.set(cursor, { threads: f.topics, has_more: false, next_cursor: null });
  await f.command(['use', 'echo']);
  const filters = { day: 'yesterday', timezone: 'Asia/Singapore' };
  const [, tools, resume, first, last, invalid, invalidCursor] = await f.mcp([
    list, call('resume_agent_work', filters), call('list_agent_work', { ...filters, limit: 100 }),
    call('list_agent_work', { ...filters, cursor }), call('resume_agent_work', { ...filters, cursor }),
    call('list_agent_work', { cursor: 'bad' }),
  ], ['--read-only']);
  const schema = name => tools.result.tools.find(tool => tool.name === name).inputSchema.properties;
  assert.ok(schema('list_agent_work').cursor);
  assert.equal(schema('resume_agent_work').cursor, undefined);
  assert.equal(payload(resume).selection_required, true);
  assert.equal(payload(resume).next_cursor, cursor);
  assert.match(payload(resume).guidance, /list_agent_work/);
  assert.equal(payload(first).next_cursor, cursor);
  assert.equal(payload(last).next_cursor, null);
  assert.equal(payload(last).threads[0].thread_code, thread);
  assert.equal(invalid.error.code, -32602);
  assert.equal(invalidCursor.error.code, -32602);
  const expected = { ...filters, scope: 'personal', limit: '8' };
  assert.deepEqual(f.requests.filter(r => r.route.includes('/work')).map(r => r.params), [expected, expected, { ...expected, cursor }]);
  f.topics[0].checkpoint = { ...item.checkpoint, pending: Array.from({ length: 24 }, (_, i) => '待办' + i), pending_omitted: 6 };
  const [, chosen] = await f.mcp([call('resume_agent_work', { thread_code: thread })]);
  assert.equal(payload(chosen).thread.thread_code, thread);
  assert.equal(payload(chosen).thread.checkpoint.pending_count, 30);
  assert.equal(payload(chosen).thread.checkpoint.pending.length, 4);
  assert.equal(payload(chosen).truncated, true);
});

function initRepository(f, cwd = f.cwd) {
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgSign=false', ...args], { cwd, env: f.env, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '--quiet', '--template=', '--initial-branch=main');
  const filename = 'do-not-upload.txt';
  const edit = text => writeFileSync(path.join(cwd, filename), text);
  const commit = text => {
    edit(text);
    git('add', '--', filename);
    git('commit', '--quiet', '-m', 'Give the temporary work journal a known revision');
    return git('rev-parse', 'HEAD');
  };
  return { commit, edit };
}

test('Stop runs Git only for a locally bound project with current sharing, never for a temporary --project', async t => {
  for (const bound of [false, true]) {
    const f = await fixture(t, bound);
    const head = initRepository(f).commit('do-not-upload local data');
    Object.assign(f.runtime, { project_code: project, project_bound: true });
    f.topics[0].project_code = project;
    await f.command(['use', 'echo', '--codex', '--record-work', '--project', project]);
    const key = f.hooks().hooks.SessionStart[1].hooks[0].command.match(/[a-f0-9]{64}/u)[0];
    await f.hook(key, { hook_event_name: 'SessionStart', source: 'startup' });
    const stop = { hook_event_name: 'Stop', stop_hook_active: false };
    f.env.GIT_TRACE2_EVENT = path.join(f.root, 'git-events.json');
    assert.deepEqual(await f.hook(key, { ...stop, turn_id: 'one' }), {});
    assert.equal(existsSync(f.env.GIT_TRACE2_EVENT), bound);
    const activity = f.requests.find(r => r.route.endsWith('/events')).body;
    assert.equal(activity.project_code, project);
    assert.equal(activity.activity_only, true);
    assert.deepEqual(activity.artifacts, bound ? ['git:' + head] : undefined);
    assert.equal(activity.summary.includes('已跟踪改动'), bound);
    if (bound) {
      f.runtime.project_bound = false;
      f.env.GIT_TRACE2_EVENT = path.join(f.root, 'git-after-revocation.json');
      await f.hook(key, { ...stop, turn_id: 'two' });
      assert.equal(existsSync(f.env.GIT_TRACE2_EVENT), false);
      assert.equal(f.requests.filter(r => r.route.endsWith('/events')).length, 1);
    }
  }
});

test('resume compares the current Git root with recent evidence without posting a new event or disclosing files', async t => {
  const f = await fixture(t);
  const repo = initRepository(f);
  const before = repo.commit('do-not-upload initial');
  writeFileSync(path.join(f.cwd, 'do-not-upload-untracked'), 'do-not-upload secret');
  await f.command(['use', 'echo']);
  f.topics[0].checkpoint = { ...item.checkpoint, artifacts: ['git:' + 'f'.repeat(64), 'git:' + before, 'docs.md'] };
  const first = await f.command(['resume']);
  assert.equal(first.local_git.head, before);
  assert.equal(first.local_git.head_changed, false);
  assert.equal(first.local_git.tracked_changes, 0);
  assert.equal(first.local_git.recorded_from, 'checkpoint');
  const current = repo.commit('do-not-upload new revision');
  repo.edit('do-not-upload local change');
  const index = path.join(f.cwd, '.git', 'index');
  const oldIndex = readFileSync(index);
  const event = { kind: 'progress', host: 'codex', activity_only: true, summary: '已结束', completed: [], pending: [],
    next_step: '', occurred_at: '2026-12-13T13:00:00Z' };
  const invalid = ['git:HEAD~1', 'git:' + before.slice(0, 10), 'git:' + '0'.repeat(40), 'git:' + before + ' extra'];
  f.topics[0].checkpoint = { ...item.checkpoint, artifacts: ['git:' + current] };
  f.events.push({ ...event, artifacts: invalid }, { ...event, artifacts: ['git:' + before] },
    { ...event, activity_only: false, summary: '人工进度', artifacts: ['git:' + current] });
  const [, frame] = await f.mcp([call('resume_agent_work', { thread_code: thread })], ['--read-only']);
  const resumed = payload(frame);
  assert.equal(resumed.events[0].summary, '人工进度');
  assert.equal(resumed.local_git.head, current);
  assert.equal(resumed.local_git.recorded_head, before);
  assert.equal(resumed.local_git.recorded_from, 'event');
  assert.equal(resumed.local_git.head_changed, true);
  assert.equal(resumed.local_git.tracked_changes, 1);
  assert.match(resumed.local_git.guidance, /核对差异/);
  assert.deepEqual(readFileSync(index), oldIndex);
  f.topics[0].checkpoint = null;
  f.events.splice(1);
  const missing = await f.command(['resume', thread]);
  assert.equal(missing.local_git.head_changed, null);
  assert.equal(missing.local_git.recorded_head, null);
  assert.ok(f.requests.every(request => request.method === 'GET'));
  assert.doesNotMatch(JSON.stringify(f.requests), new RegExp(before + '|' + current + '|do-not-upload'));
});

test('resume does not inspect an enclosing repository, a personal topic or a project selected without a workspace binding', async t => {
  const nested = await fixture(t);
  initRepository(nested, nested.root).commit('parent repository');
  await nested.command(['use', 'echo']);
  assert.equal((await nested.command(['resume', thread])).local_git, undefined);
  const f = await fixture(t, false);
  initRepository(f).commit('unbound project');
  await f.command(['use', 'echo']);
  assert.equal((await f.command(['resume', thread])).local_git, undefined);
  Object.assign(f.runtime, { project_code: project, project_bound: true });
  f.topics[0].project_code = project;
  await f.command(['use', 'echo', '--project', project]);
  assert.equal((await f.command(['resume', thread])).local_git, undefined);
});

test('workspace MCP combines discovery and persona, with isolated owner and collaboration calls', async t => {
  const f = await fixture(t);
  await f.command(['use', 'echo', '--record-work']);
  const checkpoint = { thread_key: 'setup', event_key: 'one', title: '本机', summary: '接续已验证' };
  const [init, tools, runtime, discovery, resumed, saved, collaboration, invalid, invalidWork] = await f.mcp([
    list, call('get_agent_runtime'), call('search_tools', { query: 'resume_agent_work', includeSchema: true }),
    call('resume_agent_work'), call('record_agent_checkpoint', checkpoint), call('list_project_agents'),
    call('list_project_agents', { projectCode: 'Q'.repeat(20) }), call('record_agent_checkpoint', { ...checkpoint, project_code: project }),
  ]);
  assert.match(init.result.instructions, /get_agent_runtime/);
  assert.doesNotMatch(init.result.instructions, /先说依据/);
  for (const name of ['search_tools', 'get_connection_context', 'get_agent_runtime', 'list_agent_work', 'resume_agent_work',
    'record_agent_checkpoint', 'list_project_agents', 'poll_agent_inbox']) assert.ok(names(tools).includes(name), name);
  assert.equal(new Set(names(tools)).size, names(tools).length);
  assert.deepEqual(payload(runtime), run);
  assert.match(JSON.stringify(payload(discovery)), /thread_code/);
  assert.equal(payload(resumed).thread.thread_code, thread);
  assert.equal(payload(saved).event_key, checkpoint.event_key);
  assert.equal(payload(collaboration).delivered, true);
  assert.equal(invalid.error.code, -32602);
  assert.equal(invalidWork.error.code, -32602);
  assert.equal(f.requests.filter(r => r.route.endsWith('/events')).length, 1);
  assert.deepEqual(f.requests.filter(r => r.auth === 'Bearer derived-test').map(r => r.route), [
    '/agents/' + agent + '/heartbeat', '/agents/tools/list_project_agents',
  ]);
  assert.equal(f.requests.at(-1).body.projectCode, project);
  assert.equal(f.requests.find(r => r.route.endsWith('/events')).body.host, 'mcp');
});

test('CLI and MCP use the selected workspace Agent for project sessions, rejecting identity overrides', async t => {
  const f = await fixture(t);
  const name = 'agent_collaboration';
  const command = { action: 'start', title: 'Cross-client work', member_agent_codes: [member], idempotency_key: 'launch' };
  const cli = ['tools', 'call', name, '--input', JSON.stringify({ command })];
  const find = async () => JSON.parse((await f.execute(['tools', 'search', name, '--schema'])).out).data.tools;
  assert.deepEqual(await find(), []);
  assert.equal(JSON.parse((await f.execute(cli)).out).error.code, 'agent_not_selected');
  await f.command(['use', 'echo']);
  assert.deepEqual((await find())[0].inputSchema.required, ['command']);
  assert.ok(!f.requests.some(row => row.route.endsWith('/derive')));
  assert.equal(JSON.parse((await f.execute(cli)).out).data.structuredContent.delivered, true);
  const [, search, read, spoof, foreign, privateCall] = await f.mcp([
    call('search_tools', { query: name, module: 'tasks', includeSchema: true }),
    call(name, { command: { action: 'list', offset: 5 } }),
    call(name, { command: { ...command, initiator_agent_code: member } }),
    call(name, { projectCode: 'Q'.repeat(20), command }),
    call(name, { command, visibility: 'private' }),
  ]);
  assert.deepEqual(payload(search).tools[0].inputSchema.required, ['command']);
  assert.equal(payload(read).delivered, true);
  for (const result of [spoof, foreign, privateCall]) assert.equal(result.error.code, -32602);
  assert.deepEqual(f.requests.filter(row => row.route === '/agents/tools/' + name).map(row => [row.auth, row.body]), [
    ['Bearer derived-test', { projectCode: project, command }],
    ['Bearer derived-test', { projectCode: project, command: { action: 'list', offset: 5 } }],
  ]);
});

test('MCP never upgrades scoped credentials, configured read-only access, or disabled work writes', async t => {
  const f = await fixture(t);
  await f.command(['use', 'echo']);
  const [, unapproved] = await f.mcp([list]);
  assert.ok(!names(unapproved).includes('record_agent_checkpoint'));
  await f.command(['use', 'echo', '--record-work']);
  const [, readOnly] = await f.mcp([list], ['--read-only']);
  assert.ok(names(readOnly).includes('list_agent_work'));
  for (const tool of ['send_agent_message', 'poll_agent_inbox', 'agent_collaboration', 'record_agent_checkpoint'])
    assert.ok(!names(readOnly).includes(tool));
  assert.ok(!f.requests.some(r => r.route.endsWith('/derive')));
  const scoped = { TSP_AGENT_SESSION_TOKEN: 'derived-test', TSP_AGENT_CODE: agent, TSP_AGENT_HANDLE: 'echo' };
  const [, exclusive] = await f.mcp([list], [], scoped);
  assert.deepEqual(names(exclusive).sort(), ['list_project_agents', 'poll_agent_inbox', 'reply_agent_task', 'send_agent_message']);
  const result = await f.execute(['agent', 'current'], '', scoped);
  assert.equal(JSON.parse(result.out).error.code, 'agent_credentials_scoped');
});

test('selected skills expose only bounded metadata at startup and fetch a pinned SKILL.md on demand', async t => {
  const f = await fixture(t);
  const skills = Array.from({ length: 10 }, (_, i) => ({ code: String(i).repeat(20), name: 'verify-' + i,
    description: '检查交付情况'.repeat(30) + '超出清单预算', revision: 2, scope_type: 'project', project_code: project }));
  const [first] = skills;
  f.runtime.equipped_skills = skills;
  f.skills.set(first.code, { ...first, content: '甲🙂乙，先验证', hidden: 'do-not-upload' });
  await f.command(['use', 'echo', '--codex']);
  const key = f.hooks().hooks.SessionStart[1].hooks[0].command.match(/[a-f0-9]{64}/u)[0];
  const start = await f.hook(key, { hook_event_name: 'SessionStart', source: 'startup' });
  assert.match(start.hookSpecificOutput.additionalContext, /verify-0/);
  assert.match(start.hookSpecificOutput.additionalContext, /get_agent_skill/);
  assert.doesNotMatch(start.hookSpecificOutput.additionalContext, /verify-9|超出清单预算|甲🙂/);
  const reads = () => f.requests.filter(r => r.route.includes('/skills/'));
  assert.equal(reads().length, 0);
  const page = await f.command(['skill', first.code, '--limit', '2']);
  assert.equal(page.content, '甲🙂');
  assert.equal(page.nextOffset, 2);
  assert.equal(reads()[0].params.project, project);
  const [, tools, runtime, more, skill, invalid] = await f.mcp([list,
    call('get_agent_runtime'), call('get_agent_runtime', { skill_offset: 8 }),
    call('get_agent_skill', { code: first.code, revision: page.revision, offset: page.nextOffset }),
    call('get_agent_skill', { code: first.code, revision: page.revision, project_code: project })], ['--read-only']);
  assert.ok(names(tools).includes('get_agent_skill'));
  assert.equal(payload(runtime).nextSkillOffset, 8);
  assert.equal(payload(more).equipped_skills.at(-1).name, 'verify-9');
  assert.equal(payload(skill).content, '乙，先验证');
  assert.equal(payload(skill).nextOffset, null);
  assert.equal(invalid.error.code, -32602);
  assert.equal((await f.command(['skill', first.code, '--revision', '3'], false)).code, 'agent_skill_not_equipped');
  assert.equal(reads().length, 2);
  f.skills.get(first.code).revision = 3;
  assert.equal((await f.command(['skill', first.code], false)).code, 'agent_skill_changed');
  f.runtime.equipped_skills = [];
  assert.equal((await f.command(['skill', first.code], false)).code, 'agent_skill_not_equipped');
  assert.equal(reads().length, 3);
});

test('project-free Agents load only equipped platform skills, never team or project metadata', async t => {
  const f = await fixture(t, false);
  const skill = { code: 'S'.repeat(20), name: 'writer', scope_type: 'platform', project_code: null, description: '写作', revision: 1 };
  f.runtime.equipped_skills = [skill];
  f.skills.set(skill.code, { ...skill, content: '用词准确' });
  await f.command(['use', 'echo']);
  assert.equal((await f.command(['skill', skill.code])).content, '用词准确');
  assert.deepEqual(f.requests.at(-1).params, {});
  f.runtime.equipped_skills = [{ ...skill, scope_type: 'team', project_code: project }];
  assert.equal((await f.command(['current'], false)).code, 'agent_selection_changed');
});

test('the actual owner API accepts selected skills and CLI checkpoints, resumes rules-only sleep, and enforces revoked sharing', {
  skip: !process.env.TSP_TEST_RUN_FILE && 'Run via scripts/run-tests.mjs with an isolated PostgreSQL database',
}, async t => {
  const { createHttpTestContext, insertUser, insertTeam } = await import('./http-test-helpers.mjs');
  const { schema } = await import('@team-synergy/persistence');
  const { hashToken, createSkillsUseCases } = await import('@team-synergy/application');
  const ctx = await createHttpTestContext(import.meta.url);
  t.after(() => ctx.cleanup());
  const { db, apiUrl, authHome, tmp } = ctx, date = new Date().toISOString();
  const user = await insertUser(db, { account: 'agent.owner', displayName: 'Owner', createdAt: date });
  const team = await insertTeam(db, { name: 'Work', createdAt: date });
  const [workspace] = await db.insert(schema.projects).values({ team_id: team.id, owner_principal_id: user.id,
    name: 'Work', member_policy: 'private', created_at: date }).returning();
  const token = 'persona-member-fixture';
  const [device] = await db.insert(schema.devices).values({ principal_id: user.id, device_name: 'CLI fixture',
    credential_hash: hashToken(token), created_at: date }).returning();
  mkdirSync(authHome, { recursive: true });
  writeFileSync(path.join(authHome, 'auth.json'), JSON.stringify({ api_url: apiUrl, user_code: user.code,
    device_name: 'CLI fixture', device_code: device.code, device_token: token }));
  async function api(method, route, body) {
    const response = await fetch(apiUrl + route, { method, headers: { authorization: 'Bearer ' + token,
      'content-type': 'application/json' }, body: JSON.stringify(body) });
    const result = await response.json();
    assert.ok(result.ok, result.error?.message);
    return result.data;
  }
  async function command(args, ok = true) {
    const result = await ctx.runCli(['agent', ...args], {}, { cwd: tmp });
    assert.equal(result.status, ok ? 0 : 1, result.out + result.err);
    const envelope = JSON.parse(result.out);
    return ok ? envelope.data : envelope.error;
  }
  const { agent: owner } = await api('POST', '/agents', { display_name: '阿澈', persona: '优先证据' });
  const binding = '/projects/' + workspace.code + '/agents/' + owner.agent_code + '/binding';
  const use = ['use', owner.handle, '--project', workspace.code, '--record-work'];
  assert.equal((await command(use, false)).code, 'agent_project_unbound');
  await api('PUT', binding, { enabled: true });
  assert.equal((await command(use)).agent_code, owner.agent_code);
  const current = await command(['current']);
  assert.equal(current.persona, '优先证据');
  const library = createSkillsUseCases(db), actor = { principalCode: user.code };
  const content = '---\nname: checks\ndescription: Check release\n---\n先核对本轮要求';
  const skill = await library.createSkill({ ...actor, input: { scope_type: 'project', scope_code: workspace.code,
    files: [{ path: 'SKILL.md', content_base64: Buffer.from(content).toString('base64') }] } });
  assert.ok(skill.ok, skill.error?.message);
  const code = skill.data.code;
  assert.ok((await library.publishSkill({ ...actor, code, revision: 1 })).ok);
  await api('PUT', '/agents/' + owner.agent_code + '/skills?project=' + workspace.code,
    { base_revision: current.revision, skills: [{ code, revision: 1 }] });
  assert.equal((await command(['skill', code, '--revision', '1'])).content, content);
  const checkpoint = ['checkpoint', '--thread', 'first-work', '--title', '本机接入', '--summary', '已核对项目',
    '--pending', '验证接续', '--event', 'first', '--next', '复核已授权的能力'];
  const saved = await command(checkpoint);
  assert.equal((await command(checkpoint)).duplicate, true);
  await api('POST', '/agents/' + owner.agent_code + '/work/sleep', { thread_code: saved.thread_code });
  const detail = await command(['resume', saved.thread_code]);
  assert.equal(detail.thread.checkpoint.source, 'rules');
  assert.deepEqual(detail.thread.checkpoint.pending, ['验证接续']);
  assert.equal(detail.thread.checkpoint.pending_count, 1);
  const other = await api('POST', '/agents/' + owner.agent_code + '/work/events', {
    thread_key: 'another-topic', event_key: 'step-1', title: '另一个主题', summary: '第二个话题', project_code: workspace.code,
  });
  const first = await command(['history', '--limit', '1']);
  assert.equal(first.next_cursor, first.threads[0].thread_code);
  const last = await command(['history', '--limit', '1', '--cursor', first.next_cursor]);
  assert.equal(last.next_cursor, null);
  assert.deepEqual([first.threads[0].thread_code, last.threads[0].thread_code].sort(),
    [saved.thread_code, other.thread.thread_code].sort());
  await api('PUT', binding, { enabled: false });
  assert.equal((await command(['resume', saved.thread_code], false)).code, 'agent_project_unbound');
  assert.equal((await command(['skill', code], false)).code, 'agent_skill_not_equipped');
});
