import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const projectA = 'A'.repeat(20), projectB = 'B'.repeat(20), forbidden = 'C'.repeat(20);
const sourceA = 'S'.repeat(20), sourceB = 'T'.repeat(20);
const personalAccount = { source: 'N'.repeat(20), revisionSource: 'V'.repeat(20), revision: 1,
  text: 'Account preference only', status: 'active', applicability: 'account', projectCode: projectA,
  provenance: {}, projection: { status: 'pending', operation: 'upsert', cleanupPending: true }, history: [{ text: 'PRIVATE-HISTORY-SENTINEL' }] };
const personalProject = { ...personalAccount, source: 'W'.repeat(20), revisionSource: 'X'.repeat(20),
  text: 'FOREIGN-PROJECT-PREFERENCE-SENTINEL', applicability: 'project', projectCode: projectB };
const personalOriginProject = { ...personalProject, source: 'H'.repeat(20), revisionSource: 'J'.repeat(20),
  text: 'ORIGIN-PROJECT-ONLY-SENTINEL', projectCode: projectA };
const personalWithdrawn = { ...personalAccount, source: 'K'.repeat(20), revisionSource: 'M'.repeat(20),
  text: 'WITHDRAWN-PRIVATE-SENTINEL', status: 'withdrawn' };
const personalOtherAccount = { ...personalAccount, source: 'P'.repeat(20), revisionSource: 'Q'.repeat(20), text: 'OTHER-ACCOUNT-PRIVATE-SENTINEL' };
const parseContent = reply => {
  assert.ok(reply.result && !reply.result.isError, JSON.stringify(reply));
  return reply.result.content.filter(block => block.type === 'text').map(block => JSON.parse(block.text));
};
const toolError = (reply, pattern) => {
  assert.equal(reply.result?.isError, true, JSON.stringify(reply));
  assert.match(reply.result.content.map(block => block.text).join('\n'), pattern);
};

async function fixture(t, { auth = true, bound, detail, onDetail } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'tsp-mcp-connection-'));
  const cwd = path.join(root, 'unbound-startup'), account = path.join(root, 'account');
  mkdirSync(cwd); mkdirSync(account);
  const requests = [], children = new Set();
  const personalRecords = [personalAccount, personalProject, personalOriginProject, personalWithdrawn]
    .map(row => ({ actor: 'member', row })).concat({ actor: 'another-member', row: personalOtherAccount });
  const ownedPersonal = () => personalRecords.filter(entry => entry.actor === 'member').map(entry => entry.row);
  const personalEvidence = code => ownedPersonal().filter(row => row.status === 'active' && (row.applicability === 'account' || row.projectCode === code))
    .map(row => ({ source: row.revisionSource, scope: 'personal', state: 'preference', text: row.text, sourceRevision: row.revision }));
  const rows = {
    [projectA]: { source: sourceA, scope: 'project', state: 'confirmed', text: 'Alpha-only shared memory' },
    [projectB]: { source: sourceB, scope: 'project', state: 'discussed', text: 'Beta-only shared memory' },
  };
  const server = createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    let raw = ''; for await (const part of req) raw += part;
    const url = new URL(req.url, 'http://fixture.invalid');
    const body = raw ? JSON.parse(raw) : undefined;
    requests.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body });
    const answer = data => res.end(JSON.stringify({ ok: true, data }));
    if (req.headers.authorization === 'Bearer environment-token') {
      if (url.pathname === '/auth/whoami') return answer({ user_code: 'other-user', account: 'other-user' });
      if (url.pathname === '/projects') return answer([{ project_code: projectB, name: 'Environment project' }]);
    }
    if (!['Bearer device-token-1', 'Bearer device-token-2'].includes(req.headers.authorization)) {
      res.statusCode = 401; res.end(JSON.stringify({ ok: false, error: { code: 'login_required', message: 'Login required' } })); return;
    }
    if (url.pathname === '/skills/platform/reader') {
      answer(url.searchParams.has('skill') ? { skill_code: sourceA, revision: 1, scope_type: 'platform', content: 'Platform-only guide' }
        : { items: [{ skill_code: sourceA, revision: 1, scope_type: 'platform' }], total: 1, nextOffset: null }); return;
    }
    if (url.pathname === '/auth/whoami') { answer({ user_code: 'member', account: 'member', display_name: 'Member', status: 'active' }); return; }
    if (url.pathname === '/auth/password-change') return answer({ user_code: 'member', revoked_devices: 0 });
    if (url.pathname === '/auth/logout') return answer({ logged_out: true, device_code: 'device' });
    if (url.pathname === '/memory/personal') {
      const origin = url.searchParams.get('projectCode'), status = url.searchParams.get('status') ?? 'active';
      answer({ items: ownedPersonal().filter(row => (!origin || row.projectCode === origin) && (status === 'all' || row.status === status)), truncated: false }); return;
    }
    if (url.pathname === '/memory/personal/applicable') {
      const owned = ownedPersonal().filter(row => !body.source || row.source === body.source);
      const items = owned.filter(row => row.status === 'active' && (row.applicability === 'account' || row.projectCode === body.projectCode))
        .map(({ history: _history, ...item }) => item);
      if (body.source && owned.length && !items.length) {
        res.end(JSON.stringify({ ok: false, error: { code: 'memory_scope_mismatch', message: 'Scope mismatch' } })); return;
      }
      if (owned.length) {
        answer({ projectCode: body.projectCode ?? null, currentSourcesVerified: true, items, truncated: false }); return;
      }
    }
    if (url.pathname.startsWith('/memory/personal/')) {
      const row = ownedPersonal().find(row => url.pathname === '/memory/personal/' + row.source);
      if (row) { answer(row); return; }
    }
    if (url.pathname === '/projects') {
      answer([{ project_code: projectA, name: 'Alpha', team_code: 'D'.repeat(20), status: 'active', role: 'viewer' },
        { project_code: projectB, name: 'Beta', team_code: 'D'.repeat(20), status: 'active' }]); return;
    }
    const match = url.pathname.match(/^\/projects\/([^/]+)(.*)$/u);
    if (match && [projectA, projectB].includes(match[1])) {
      const code = match[1], suffix = match[2];
      if (suffix === '') {
        onDetail?.();
        answer(detail ?? { project_code: code, name: code === projectA ? 'Alpha' : 'Beta', status: 'active' });
        return;
      }
      if (suffix === '/code-understanding/context') {
        answer({ project_code: code, repositories: [{ code: 'R'.repeat(20), name: code === projectA ? 'alpha-repo' : 'beta-repo' }], runs: [] }); return;
      }
      if (suffix === '/memory/binding') { answer({}); return; }
      if (suffix === '/memory/capture-preflight') { answer({ serviceEnabled: true, allowed: true, reason: null }); return; }
      if (suffix === '/memory/brief') { answer(body.scope === 'personal' ? personalEvidence(code) : [rows[code]]); return; }
      if (suffix === '/memory/sources') { answer([rows[code], ...personalEvidence(code)].filter(row => body.sources.includes(row.source))); return; }
      if (suffix === '/materials/list') { answer({ project_code: code, items: [{ title: code === projectA ? 'Alpha guide' : 'Beta guide' }] }); return; }
    }
    res.statusCode = 403;
    res.end(JSON.stringify({ ok: false, error: { code: 'project_forbidden', message: 'Project unavailable' } }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const api = 'http://127.0.0.1:' + server.address().port;
  function writeAuth(token = 'device-token-1') {
    writeFileSync(path.join(account, 'auth.json'), JSON.stringify({ api_url: api, device_token: token,
      device_code: 'device', user_code: 'member', device_name: 'test' }));
  }
  function bind(code) {
    mkdirSync(path.join(cwd, '.agent'), { recursive: true });
    writeFileSync(path.join(cwd, '.agent', 'bound-project.yaml'),
      `project_code: ${code}\napi_url: ${api}\nbound_at: test\n`);
  }
  if (auth) writeAuth();
  if (bound) bind(bound);
  const env = { ...process.env, HOME: root, USERPROFILE: root, TSP_HOME: account, TSP_API_URL: api,
    TSP_DEVICE_TOKEN: '', TSP_TOKEN: '', TSP_PRINCIPAL_CODE: '', TSP_AGENT_SESSION_TOKEN: '', TSP_ARGV_JSON: '' };
  delete env.TSP_MEMORY_SESSION; delete env.TSP_MEMORY_CONTEXT_MODE;
  t.after(async () => {
    const closing = [...children].map(child => once(child, 'close'));
    for (const child of children) { child.stdin.end(); child.kill(); }
    await Promise.allSettled(closing);
    await new Promise(resolve => server.close(resolve));
    assert.equal(path.dirname(root), path.resolve(tmpdir()));
    assert.ok(path.basename(root).startsWith('tsp-mcp-connection-'));
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  async function command(args, overrides) {
    const child = spawn(process.execPath, [cli, ...args], { cwd, env: { ...env, ...overrides }, windowsHide: true });
    children.add(child);
    let out = '', err = '';
    child.stdout.setEncoding('utf8').on('data', data => out += data);
    child.stderr.setEncoding('utf8').on('data', data => err += data);
    const closing = once(child, 'close'); child.stdin.end();
    const [code] = await closing; children.delete(child);
    return { code, out, err, json: () => JSON.parse(out) };
  }
  async function mcp(flags = [], alias = false, overrides) {
    const child = spawn(process.execPath, [cli, ...(alias ? ['memory', 'mcp'] : ['mcp']), ...flags],
      { cwd, env: { ...env, ...overrides }, windowsHide: true });
    children.add(child);
    const pending = new Map(); let nextId = 0, err = '';
    child.stderr.setEncoding('utf8').on('data', data => err += data);
    const lines = createInterface({ input: child.stdout });
    lines.on('line', line => {
      let frame; try { frame = JSON.parse(line); } catch { return; }
      const waiter = pending.get(frame.id);
      if (waiter) { pending.delete(frame.id); clearTimeout(waiter.timer); waiter.resolve(frame); }
    });
    child.on('close', code => {
      children.delete(child);
      for (const waiter of pending.values()) { clearTimeout(waiter.timer); waiter.reject(new Error(`MCP exited ${code}: ${err}`)); }
      pending.clear();
    });
    function rpc(method, params = {}) {
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(id); reject(new Error(`MCP ${method} timeout: ${err}`)); }, 5000);
        pending.set(id, { resolve, reject, timer });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    }
    const initialized = await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    assert.ok(initialized.result?.capabilities?.tools);
    return { rpc, call: (name, args) => rpc('tools/call', { name, arguments: args }), close: () => child.stdin.end() };
  }
  return { cwd, account, requests, api, command, mcp, writeAuth, bind,
    assertUnbound: () => assert.equal(existsSync(path.join(cwd, '.agent')), false) };
}

test('first use of tsp and tsp tools shows a runnable read-only path without login or internal errors', async t => {
  const f = await fixture(t, { auth: false });
  for (const prefix of [[], ['tools']]) {
    const bare = await f.command(prefix);
    assert.equal(bare.code, 0, bare.out + bare.err);
    const help = await f.command([...prefix, '--help']);
    assert.equal(bare.out, help.out);
    assert.match(help.out, /^ +tsp auth login --api API_URL --web WEB_URL$/m);
    assert.match(help.out, /tsp tools call get_connection_context/);
    assert.match(help.out, /tsp project list/);
    assert.match(help.out, /tsp tools call get_project_delivery_brief --project CODE/);
    assert.match(help.out, /stdio/);
    assert.doesNotMatch(bare.out + bare.err, /internal_error/);
  }
  const unknown = await f.command(['tools', 'not-a-command']);
  assert.notEqual(unknown.code, 0);
  assert.equal(unknown.json().ok, false);
  assert.equal(f.requests.length, 0);
  f.assertUnbound();
});

test('delivery brief errors retain their codes and explain project selection, permissions and stdio limits', async t => {
  const f = await fixture(t);
  const name = 'get_project_delivery_brief';
  for (const flags of [[], ['--project', 'CODE']]) {
    const reply = await f.command(['tools', 'call', name, ...flags]);
    const { error } = reply.json();
    assert.equal(error.code, 'agent_invalid_input');
    assert.match(error.message, /tsp project list.*--project CODE/);
  }
  const local = await f.mcp();
  const missing = await local.call(name, { projectCode: projectA });
  assert.equal(missing.error.code, -32602);
  assert.match(missing.error.message, /stdio.*HTTP Connector.*tsp tools call get_project_delivery_brief/);
  assert.equal(f.requests.length, 0);
  const denied = await f.command(['tools', 'call', name, '--project', forbidden]);
  assert.equal(denied.json().error.code, 'project_forbidden');
  assert.match(denied.json().error.message, /tsp project list/);
  assert.deepEqual(f.requests.map(request => request.path), ['/agent/workspace-actions/' + name]);
  f.assertUnbound();
});

test('first read for local stdio uses its current knowledge tools and never assumes a project', async t => {
  const f = await fixture(t);
  for (const fixed of [false, true]) {
    const client = await f.mcp(fixed ? ['--read-only', '--project', projectA, '--lock-project', '--require-memory-turn'] : []);
    const ctx = parseContent(await client.call('get_connection_context', {}))[0];
    assert.equal(ctx.firstRead.name, fixed ? 'list_project_materials' : 'list_projects');
    const local = (await client.rpc('tools/list')).result.tools;
    assert.ok(local.some(tool => tool.name === ctx.firstRead.name && tool.annotations.readOnlyHint));
    assert.ok(!local.some(tool => tool.name === 'get_project_delivery_brief'));
    const [result] = parseContent(await client.call(ctx.firstRead.name, ctx.firstRead.arguments));
    assert.match(JSON.stringify(result), fixed ? /Alpha guide/ : /Alpha/);
    assert.match(ctx.nextStep, /stdio/);
    assert.match(ctx.nextStep, /HTTP Connector/);
  }
  f.assertUnbound();
});

test('context checks the default project and explains how to recover from revoked or archived access', async t => {
  const f = await fixture(t);
  for (const locked of [false, true]) {
    const client = await f.mcp(['--project', forbidden, ...(locked ? ['--read-only', '--lock-project'] : [])]);
    const [ctx] = parseContent(await client.call('get_connection_context', {}));
    assert.equal(ctx.connected, true);
    assert.equal(ctx.defaultProjectIssue, 'project_forbidden');
    assert.equal(ctx.projectCode, null);
    assert.doesNotMatch(ctx.nextStep, /list_project_materials/);
    if (locked) {
      assert.equal(ctx.firstRead, undefined);
      assert.match(ctx.nextStep, /重启/);
      toolError(await client.call('list_project_materials', { projectCode: projectA }), /agent_project_scope_mismatch/);
    } else {
      assert.equal(ctx.firstRead.name, 'list_projects');
      const [result] = parseContent(await client.call(ctx.firstRead.name, ctx.firstRead.arguments));
      assert.match(JSON.stringify(result), /Alpha/);
    }
  }
  const archived = await fixture(t, { bound: projectB, detail: { project_code: projectB, status: 'archived' } });
  const [ctx] = parseContent(await (await archived.mcp()).call('get_connection_context', {}));
  assert.equal(ctx.defaultProjectIssue, 'project_archived');
  assert.equal(ctx.projectCode, null);
  assert.equal(ctx.firstRead.name, 'list_projects');
  assert.equal(f.requests.some(r => r.path.includes('/materials/')), false);
});

test('context pins a workspace before recommending its first read and rejects silent replacement', async t => {
  const f = await fixture(t, { bound: projectA }), client = await f.mcp();
  const [first] = parseContent(await client.call('get_connection_context', {}));
  assert.equal(first.projectCode, projectA);
  f.bind(projectB);
  toolError(await client.call('get_connection_context', {}), /memory_binding_changed/);
  toolError(await client.call(first.firstRead.name, first.firstRead.arguments), /memory_binding_changed/);
  assert.equal(f.requests.some(r => r.path.includes(projectB)), false);
  assert.match(JSON.stringify(parseContent(await client.call('list_project_materials', { projectCode: projectA }))), /Alpha guide/);
});

test('context rechecks the same project after the request and rejects an unrelated project response', async t => {
  const wrong = await fixture(t, { bound: projectA, detail: { project_code: projectB, status: 'active' } });
  toolError(await (await wrong.mcp()).call('get_connection_context', {}), /api_bad_response/);
  const moved = await fixture(t, { bound: projectA, onDetail: () => moved.bind(projectB) });
  toolError(await (await moved.mcp()).call('get_connection_context', {}), /memory_binding_changed/);
});

test('interactive tools reject conflicting CLI credentials before any profile read or write reaches the server', async t => {
  const f = await fixture(t);
  const override = { TSP_DEVICE_TOKEN: 'environment-token', TSP_TOKEN: 'device-token-1' };
  assert.equal((await f.command(['auth', 'whoami'], override)).json().data.user_code, 'other-user');
  assert.equal((await f.command(['project', 'list'], override)).json().data[0].name, 'Environment project');
  const before = f.requests.length;
  const results = [];
  for (const [args, env = override] of [
    [['tools', 'call', 'get_connection_context']],
    [['tools', 'call', 'list_projects'], { TSP_TOKEN: 'environment-token' }],
    [['tools', 'call', 'get_project_delivery_brief', '--project', projectA]],
    [['tools', 'call', 'update_project', '--project', projectA, '--input', '{"name":"Renamed"}']],
    [['docs', 'index', '--project', projectA], { TSP_PRINCIPAL_CODE: 'other-user' }],
    [['agent', 'connect', '--harness', 'opencode', '--host-home', f.account, '--project', projectA]],
    [['memory', 'search', 'example']],
    [['memory', 'personal', 'withdraw', personalAccount.source, '--expected-revision', '1']],
  ]) {
    const result = await f.command(args, env);
    assert.doesNotMatch(result.out + result.err, /environment-token|device-token-1/);
    results.push([args.slice(0, 3).join(' '), result.code, result.json().error]);
  }
  assert.deepEqual(f.requests.slice(before).map(r => r.path), []);
  for (const [label, code, error] of results) {
    assert.equal(code, 1, label);
    assert.equal(error?.code, 'auth_profile_mismatch', label);
    assert.match(error.message, /TSP_HOME/, label);
  }
  assert.equal(existsSync(path.join(f.account, 'opencode.json')), false);
  assert.equal((await f.command(['tools', 'call', 'search_tools'], override)).code, 0);
  const pinned = await f.mcp([], false, override);
  assert.equal(parseContent(await pinned.call('get_connection_context', {}))[0].account.userCode, 'member');
  assert.equal(parseContent(await pinned.call('list_platform_skills', {}))[0].items.length, 1);
  f.assertUnbound();
});

test('interactive tools keep matching overrides and environment-only CLI commands keep working', async t => {
  const f = await fixture(t);
  const same = { TSP_DEVICE_TOKEN: ' device-token-1 ', TSP_TOKEN: 'environment-token', TSP_PRINCIPAL_CODE: 'member' };
  const profile = await f.command(['tools', 'call', 'get_connection_context'], same);
  assert.equal(JSON.parse(profile.json().data.content[0].text).account.userCode, 'member');
  const matching = (await f.command(['doctor', '--offline'], same)).json().data;
  assert.equal(matching.auth.device_profile_present, true);
  assert.ok(!matching.issues.some(issue => ['agent_login_required', 'auth_profile_mismatch'].includes(issue.code)));
  const conflict = await f.command(['doctor', '--offline'], { TSP_TOKEN: 'environment-token' });
  assert.equal(conflict.json().data.healthy, true);
  assert.ok(conflict.json().data.issues.some(issue => issue.code === 'auth_profile_mismatch' && issue.hint.includes('TSP_HOME')));
  assert.doesNotMatch(conflict.out + conflict.err, /environment-token|device-token-1/);
  const materials = await f.command(['docs', 'index', '--project', projectA], { TSP_TOKEN: 'device-token-1' });
  assert.match(materials.out, /Alpha guide/);
  const noProfile = await fixture(t, { auth: false });
  const env = { TSP_TOKEN: 'environment-token' };
  assert.equal((await noProfile.command(['auth', 'status'], env)).json().data.credential_source, 'TSP_TOKEN');
  assert.equal((await noProfile.command(['project', 'list'], env)).json().data[0].name, 'Environment project');
  const missing = await noProfile.command(['tools', 'call', 'get_connection_context'], env);
  const context = JSON.parse(missing.json().data.content[0].text);
  assert.equal(context.loginRequired, true);
  assert.match(context.nextStep, /设备登录档案.*--web WEB_URL/);
  const offline = await noProfile.command(['doctor', '--offline'], env);
  const check = offline.json().data;
  assert.equal(check.healthy, true);
  assert.equal(check.auth.logged_in, true);
  assert.equal(check.auth.device_profile_present, false);
  assert.equal(check.auth.credential_source, 'TSP_TOKEN');
  assert.ok(check.issues.some(issue => issue.code === 'agent_login_required' && issue.severity === 'warn'
    && issue.hint.includes('--web WEB_URL')));
  assert.doesNotMatch(offline.out + offline.err, /environment-token/);
  assert.equal(noProfile.requests.length, 2);
});

test('profile changes cannot log out or change the password of a different CLI account', async t => {
  const f = await fixture(t);
  const config = path.join(f.account, 'auth.json');
  const original = readFileSync(config, 'utf8');
  const replies = [
    await f.command(['auth', 'passwd', '--current', 'old-password', '--new', 'new-password'], { TSP_TOKEN: 'environment-token' }),
    await f.command(['auth', 'logout'], { TSP_DEVICE_TOKEN: 'environment-token' }),
    await f.command(['auth', 'logout'], { TSP_API_URL: f.api + '/other-api' }),
  ];
  assert.deepEqual(f.requests.map(r => r.path), []);
  assert.equal(readFileSync(config, 'utf8'), original);
  for (const reply of replies) {
    assert.equal(reply.json().error.code, 'auth_profile_mismatch');
    assert.doesNotMatch(reply.out + reply.err, /environment-token|device-token-1|old-password|new-password/);
  }
  const matching = { TSP_TOKEN: 'device-token-1', TSP_API_URL: f.api + '/' };
  const change = await f.command(['auth', 'passwd', '--current', 'old-password', '--new', 'new-password'], matching);
  assert.equal(change.json().data.user_code, 'member');
  assert.equal((await f.command(['auth', 'logout'])).json().data.logged_out, true);
  assert.equal(existsSync(config), false);
});

test('unbound and unauthenticated MCP initializes, discovers tools and provides login guidance without filesystem writes', async t => {
  const f = await fixture(t, { auth: false });
  const client = await f.mcp();
  const tools = (await client.rpc('tools/list')).result.tools;
  for (const name of ['get_connection_context', 'list_projects', 'read_code_catalog']) assert.ok(tools.some(tool => tool.name === name), name);
  assert.equal(tools.find(tool => tool.name === 'get_connection_context').annotations.readOnlyHint, true);
  toolError(await client.call('list_platform_skills', {}), /login_required/u);
  const context = parseContent(await client.call('get_connection_context', {}));
  assert.match(JSON.stringify(context), /login|登录/iu);
  assert.match(context[0].nextStep, /设备登录档案.*tsp auth login --api API_URL --web WEB_URL/);
  const offline = (await f.command(['doctor', '--offline'])).json().data;
  assert.equal(offline.healthy, false);
  assert.ok(offline.issues.some(issue => issue.code === 'auth_not_logged_in' && issue.hint.includes('--web WEB_URL')));
  assert.ok(!offline.issues.some(issue => issue.code === 'agent_login_required'));
  const whoami = await f.command(['auth', 'whoami']);
  assert.equal(whoami.json().error.code, 'auth_not_logged_in');
  assert.match(whoami.json().error.message, /--web WEB_URL/);
  assert.equal(context[0].firstRead, undefined);
  assert.equal(f.requests.length, 0);
  f.assertUnbound();
});

test('stdio search_tools discovers only the current session and reuses its exact schema without login', async t => {
  const f = await fixture(t, { auth: false });
  const client = await f.mcp(['--read-only', '--require-memory-turn', '--lock-project', '--project', projectA]);
  const tools = (await client.rpc('tools/list')).result.tools;
  const search = async args => parseContent(await client.call('search_tools', args))[0];
  const modules = (await search({})).modules;
  assert.equal(modules.reduce((sum, item) => sum + item.toolCount, 0), tools.length);
  assert.deepEqual((await search({ access: 'write' })).modules, []);
  for (const query of ['my tasks', '分身', '查看收件箱', '回复消息']) {
    assert.deepEqual((await search({ query })).tools, [], query);
  }
  for (const name of ['create_team', 'edit_personal_memory', 'read_memory_document', 'request_code_analysis']) {
    assert.deepEqual((await search({ query: name, includeSchema: true })).tools, [], name);
  }
  for (const name of ['query_local_code', 'search_memory']) {
    const result = await search({ query: name, module: name === 'query_local_code' ? 'code' : 'memory', includeSchema: true });
    assert.deepEqual(result.tools[0].inputSchema, tools.find(tool => tool.name === name).inputSchema);
  }
  for (const args of [{ projectCode: projectB }, { includeSchema: true, query: 'memory' }, { limit: 21 }]) {
    assert.equal((await client.call('search_tools', args)).error.code, -32602);
  }
  assert.equal(f.requests.length, 0);
  f.assertUnbound();
});

test('CLI tool discovery pages the installed workspace catalog and opts into individual schemas and governance', async t => {
  const f = await fixture(t, { auth: false });
  const command = async (...args) => {
    const result = await f.command(['tools', ...args]);
    assert.equal(result.code, 0, result.out + result.err);
    return result.json().data;
  };
  const local = await command('search', 'query_local_code', '--module', 'code', '--access', 'read', '--schema');
  assert.ok(local.tools[0].inputSchema.required.includes('run'));
  const page = await command('search', '--module', 'requirements', '--offset', '20', '--limit', '20');
  assert.equal(page.tools.length, page.total - 20);
  assert.ok(page.tools.length > 0 && page.tools.every(tool => !tool.inputSchema));
  assert.equal(page.nextOffset, null);
  const workspace = await command('call', 'search_tools', '--input', JSON.stringify({ query: 'create_team', includeSchema: true }));
  assert.deepEqual(workspace.tools[0].inputSchema.required, ['name']);
  const mine = await command('search', 'my tasks', '--access', 'read');
  assert.equal(mine.tools[0]?.name, 'get_project_delivery_brief');
  assert.deepEqual((await command('search', '分身收件箱')).tools, []);
  const managed = await command('search', 'edit_personal_memory', '--allow-personal-management', '--access', 'write');
  assert.equal(managed.tools[0].name, 'edit_personal_memory');
  assert.equal(f.requests.length, 0);
  f.assertUnbound();
});

test('authenticated unbound discovery lists authorized projects without selecting or binding one', async t => {
  const f = await fixture(t), client = await f.mcp();
  const context = parseContent(await client.call('get_connection_context', {}));
  assert.match(JSON.stringify(context), /member/u);
  assert.doesNotMatch(JSON.stringify(context), /device-token-1/u);
  const projects = parseContent(await client.call('list_projects', { query: 'Alpha', limit: 1 }));
  assert.match(JSON.stringify(projects), /Alpha/u); assert.doesNotMatch(JSON.stringify(projects), /Beta/u);
  toolError(await client.call('read_code_catalog', {}), /project_selection_required/u);
  assert.ok(f.requests.some(request => request.path === '/projects'));
  assert.equal(f.requests.some(request => request.path.includes('/code-understanding/')), false);
  f.assertUnbound();
});

test('list_projects pages after matching the query and locked scope, without binding a project', async t => {
  const f = await fixture(t), client = await f.mcp();
  const list = async (connection, args) => parseContent(await connection.call('list_projects', args))[0];
  const first = await list(client, { limit: 1 });
  assert.equal(first.nextOffset, 1);
  assert.equal(first.items[0].role, 'viewer');
  const last = await list(client, { offset: first.nextOffset, limit: 1 });
  assert.equal(last.nextOffset, null);
  assert.equal(last.truncated, false);
  assert.equal(last.items[0].projectCode, projectB);
  const filtered = await list(client, { query: 'Beta', limit: 1 });
  assert.deepEqual(filtered.items, last.items);
  assert.equal(filtered.total, 1);
  const locked = await f.mcp(['--lock-project', '--project', projectB]);
  assert.deepEqual((await list(locked, { limit: 1 })).items, last.items);
  const beyond = await list(locked, { offset: 1 });
  assert.equal(beyond.total, 1);
  assert.deepEqual(beyond.items, []);
  for (const args of [{ offset: -1 }, { limit: 0 }, { query: ' ' }, { principal: 'other' }]) {
    assert.equal((await client.call('list_projects', args)).error.code, -32602);
  }
  assert.equal(f.requests.length, 5);
  f.assertUnbound();
});

test('CLI preserves the stdio tool schemas and also lists the HTTP Connector workspace actions', async t => {
  const f = await fixture(t), client = await f.mcp();
  const listed = await f.command(['tools', 'list']); assert.equal(listed.code, 0, listed.err);
  const legacy = (await client.rpc('tools/list')).result.tools;
  const legacyNames = new Set(legacy.map(tool => tool.name));
  assert.deepEqual(legacy, listed.json().data.filter(tool => legacyNames.has(tool.name)));
  assert.ok(listed.json().data.some(tool => tool.name === 'create_project' && tool.inputSchema.required.includes('team_code')));
  const projectTool = listed.json().data.find(tool => tool.name === 'read_code_catalog');
  assert.ok(projectTool.inputSchema.properties.projectCode);
  assert.equal(projectTool.inputSchema.required?.includes('projectCode') ?? false, false);
  const managed = await f.command(['tools', 'list', '--allow-personal-management']);
  const managedClient = await f.mcp(['--allow-personal-management']);
  const managedLegacy = (await managedClient.rpc('tools/list')).result.tools;
  const managedLegacyNames = new Set(managedLegacy.map(tool => tool.name));
  assert.deepEqual(managedLegacy, managed.json().data.filter(tool => managedLegacyNames.has(tool.name)));
  f.assertUnbound();
});

test('per-call projects are isolated and never become an implicit default', async t => {
  const f = await fixture(t), client = await f.mcp();
  assert.match(JSON.stringify(parseContent(await client.call('read_code_catalog', { projectCode: projectA }))), /alpha-repo/u);
  assert.match(JSON.stringify(parseContent(await client.call('read_code_catalog', { projectCode: projectB }))), /beta-repo/u);
  assert.match(JSON.stringify(parseContent(await client.call('read_code_catalog', { projectCode: projectA }))), /alpha-repo/u);
  toolError(await client.call('read_code_catalog', {}), /project_selection_required/u);
  assert.deepEqual(f.requests.filter(request => request.path.endsWith('/code-understanding/context')).map(request => request.path),
    [projectA, projectB, projectA].map(code => `/projects/${code}/code-understanding/context`));
  f.assertUnbound();
});

test('missing, malformed and unauthorized projects fail closed while the MCP connection stays usable', async t => {
  const f = await fixture(t), client = await f.mcp();
  toolError(await client.call('read_code_catalog', {}), /project_selection_required/u);
  const before = f.requests.length;
  const invalid = await client.call('read_code_catalog', { projectCode: '../../private' });
  assert.ok(invalid.error || invalid.result?.isError, JSON.stringify(invalid));
  assert.equal(f.requests.length, before, 'invalid project input must fail before HTTP');
  toolError(await client.call('read_code_catalog', { projectCode: forbidden }), /project_forbidden/u);
  assert.match(JSON.stringify(parseContent(await client.call('read_code_catalog', { projectCode: projectA }))), /alpha-repo/u);
  f.assertUnbound();
});

test('startup --project works from an unbound cwd for both MCP entry points', async t => {
  const f = await fixture(t);
  for (const alias of [false, true]) {
    const client = await f.mcp(['--project', projectA], alias);
    assert.match(JSON.stringify(parseContent(await client.call('read_code_catalog', {}))), /alpha-repo/u);
    assert.match(JSON.stringify(parseContent(await client.call('read_code_catalog', { projectCode: projectB }))), /beta-repo/u);
    assert.match(JSON.stringify(parseContent(await client.call('read_code_catalog', {}))), /alpha-repo/u);
    client.close();
  }
  f.assertUnbound();
});

test('CLI explicit project flag and common projectCode input share MCP semantics and reject conflicts', async t => {
  const f = await fixture(t);
  const flag = await f.command(['tools', 'call', 'read_code_catalog', '--project', projectA]);
  assert.equal(flag.code, 0, flag.err); assert.match(flag.out, /alpha-repo/u);
  const input = await f.command(['tools', 'call', 'read_code_catalog', '--input', JSON.stringify({ projectCode: projectB })]);
  assert.equal(input.code, 0, input.err); assert.match(input.out, /beta-repo/u);
  const before = f.requests.length;
  const conflicting = await f.command(['tools', 'call', 'read_code_catalog', '--project', projectA,
    '--input', JSON.stringify({ projectCode: projectB })]);
  assert.notEqual(conflicting.code, 0); assert.equal(f.requests.length, before);
  f.assertUnbound();
});

test('account credential changes invalidate an already authenticated MCP connection', async t => {
  const f = await fixture(t), client = await f.mcp();
  parseContent(await client.call('read_code_catalog', { projectCode: projectA }));
  f.writeAuth('device-token-2');
  toolError(await client.call('read_code_catalog', { projectCode: projectA }), /memory_binding_changed/u);
  toolError(await client.call('list_projects', {}), /memory_binding_changed/u);
});

test('existing workspace defaults remain compatible and reject silent binding changes', async t => {
  const f = await fixture(t, { bound: projectA }), client = await f.mcp();
  parseContent(await client.call('read_code_catalog', {}));
  f.bind(projectB);
  toolError(await client.call('read_code_catalog', {}), /memory_binding_changed/u);
  assert.equal(f.requests.some(request => request.path === `/projects/${projectB}/code-understanding/context`), false);
});

test('CLI binding changes cannot silently retarget a running MCP session', async t => {
  const f = await fixture(t, { bound: projectA }), client = await f.mcp();
  const brief = async connection => parseContent(await connection.call('read_memory_brief', { scope: 'project' }));
  assert.match(JSON.stringify(await brief(client)), /Alpha-only/u);
  assert.equal((await f.command(['project', 'bind', projectB])).json().error.code, 'project_binding_conflict');
  assert.match(JSON.stringify(await brief(client)), /Alpha-only/u);
  assert.equal((await f.command(['project', 'bind', projectB, '--replace', projectA])).json().ok, true);
  toolError(await client.call('read_memory_brief', { scope: 'project' }), /memory_binding_changed/u);
  const fresh = JSON.stringify(await brief(await f.mcp()));
  assert.match(fresh, /Beta-only/u);
  assert.doesNotMatch(fresh, /Alpha-only/u);
});

test('memory receipts cannot cross per-call project boundaries', async t => {
  const f = await fixture(t), client = await f.mcp();
  const alpha = parseContent(await client.call('read_memory_brief', { scope: 'project', projectCode: projectA }));
  const receipt = alpha.find(block => typeof block?.context_receipt === 'string')?.context_receipt;
  assert.ok(receipt);
  const beta = parseContent(await client.call('read_memory_brief', { scope: 'project', projectCode: projectB }));
  assert.match(JSON.stringify(beta), /Beta-only/u); assert.doesNotMatch(JSON.stringify(beta), /Alpha-only/u);
  toolError(await client.call('read_memory_brief', { scope: 'project', projectCode: projectB, context_receipt: receipt }), /memory_context_mismatch/u);
  const continued = parseContent(await client.call('read_memory_brief', { scope: 'project', projectCode: projectA, context_receipt: receipt }));
  assert.ok(continued.some(block => block.unchanged_sources?.some(source => source.source === sourceA)));
  f.assertUnbound();
});

test('account-wide personal reads work unbound while project preferences and historical text stay excluded', async t => {
  const f = await fixture(t), client = await f.mcp();
  const listed = parseContent(await client.call('list_personal_memories', {}));
  assert.match(JSON.stringify(listed), /Account preference only/u);
  assert.doesNotMatch(JSON.stringify(listed), /FOREIGN-PROJECT-PREFERENCE-SENTINEL|ORIGIN-PROJECT-ONLY-SENTINEL|PRIVATE-HISTORY-SENTINEL|WITHDRAWN-PRIVATE-SENTINEL|OTHER-ACCOUNT-PRIVATE-SENTINEL/u);
  const read = parseContent(await client.call('read_personal_memory', { source: personalAccount.source }));
  assert.match(JSON.stringify(read), /Account preference only/u);
  assert.doesNotMatch(JSON.stringify(read), /PRIVATE-HISTORY-SENTINEL/u);
  toolError(await client.call('read_personal_memory', { source: personalProject.source }), /memory_scope_mismatch|project_selection_required/u);
  assert.equal(f.requests.some(request => request.path.startsWith('/projects/')), false);
  f.assertUnbound();
});

test('selected project personal lists include cross-origin account preferences and only its own project preferences', async t => {
  const f = await fixture(t), client = await f.mcp();
  const [listed] = parseContent(await client.call('list_personal_memories', { projectCode: projectB }));
  assert.deepEqual(listed.items.map(row => row.source), [personalAccount.source, personalProject.source]);
  assert.doesNotMatch(JSON.stringify(listed), /ORIGIN-PROJECT-ONLY-SENTINEL|PRIVATE-HISTORY-SENTINEL|WITHDRAWN-PRIVATE-SENTINEL|OTHER-ACCOUNT-PRIVATE-SENTINEL/u);
  const [known] = parseContent(await client.call('read_personal_memory', { projectCode: projectB, source: personalAccount.source }));
  const [brief] = parseContent(await client.call('read_memory_brief', { projectCode: projectB, scope: 'personal' }));
  assert.deepEqual(listed.items.map(row => ({ source: row.revisionSource, text: row.text })), brief.map(row => ({ source: row.source, text: row.text })));
  assert.equal(listed.items[0].revisionSource, known.revisionSource);
  toolError(await client.call('read_personal_memory', { projectCode: projectB, source: personalOriginProject.source }), /memory_scope_mismatch/u);
  toolError(await client.call('read_personal_memory', { projectCode: projectB, source: personalOtherAccount.source }), /project_forbidden/u);
  const sourceRequests = f.requests.filter(request => request.path === `/projects/${projectB}/memory/sources`);
  assert.deepEqual(sourceRequests[0].body.sources, [personalAccount.revisionSource, personalProject.revisionSource]);
  assert.ok(sourceRequests.every(request => request.body.scope === 'personal'));
  assert.equal(f.requests.some(request => request.path === '/memory/personal'), false);
  assert.deepEqual(f.requests.find(request => request.path === '/memory/personal/applicable').body, { projectCode: projectB });
  f.assertUnbound();
});

test('global built-in tools use account authentication without resolving even a malformed startup project', async t => {
  const f = await fixture(t), client = await f.mcp(['--project', 'invalid-project']);
  const tools = (await client.rpc('tools/list')).result.tools;
  assert.equal('projectCode' in tools.find(tool => tool.name === 'list_platform_skills').inputSchema.properties, false);
  const [catalog] = parseContent(await client.call('list_platform_skills', {}));
  assert.equal(catalog.items[0].scope_type, 'platform');
  const input = { skill: sourceA, revision: 1 };
  const cliRead = (await f.command(['tools', 'call', 'read_platform_skill', '--input', JSON.stringify(input)])).json();
  assert.deepEqual(parseContent(await client.call('read_platform_skill', input)), [JSON.parse(cliRead.data.content[0].text)]);
  assert.ok(f.requests.every(request => request.path === '/skills/platform/reader'));
  f.assertUnbound();
  f.writeAuth('device-token-2');
  toolError(await client.call('list_platform_skills', {}), /memory_binding_changed/u);
});


test('read-only MCP cannot discover or invoke mutations or override its selected project', async t => {
  const f = await fixture(t, { bound: projectB });
  const client = await f.mcp(['--read-only', '--project', projectA, '--lock-project']);
  const available = (await client.rpc('tools/list')).result.tools;
  assert.ok(available.length > 0);
  assert.ok(available.every(tool => tool.annotations.readOnlyHint === true));
  assert.equal(available.some(tool => ['request_code_analysis', 'edit_personal_memory', 'withdraw_personal_memory'].includes(tool.name)), false);
  for (const name of ['request_code_analysis', 'edit_personal_memory', 'withdraw_personal_memory']) {
    const denied = await client.call(name, { projectCode: projectA });
    assert.equal(denied.error?.code, -32602);
    assert.match(denied.error.message, /Unknown or disabled tool/u);
  }
  toolError(await client.call('list_project_materials', { projectCode: projectB }), /agent_project_scope_mismatch/u);
  assert.equal(f.requests.length, 0);
  const projects = parseContent(await client.call('list_projects', {}))[0];
  assert.deepEqual(projects.items.map(row => row.projectCode), [projectA]);
  const materials = parseContent(await client.call('list_project_materials', {}))[0];
  assert.equal(materials.project_code, projectA);
  const auth = await f.command(['mcp', '--read-only', '--allow-personal-management']);
  assert.notEqual(auth.code, 0);
  assert.match(auth.err, /agent_options_conflict/u);
});

test('one-click OpenCode connection is interactive, idempotent and preserves unrelated settings and binding', async t => {
  const f = await fixture(t, { bound: projectB });
  const home = path.join(f.account, 'opencode-fixture');
  mkdirSync(home);
  const file = path.join(home, 'opencode.json');
  const before = { $schema: 'https://opencode.ai/config.json', mcp: { foreign: { type: 'remote', url: 'https://example.test' } }, plugin: ['external'] };
  writeFileSync(file, JSON.stringify(before));
  const args = ['agent', 'connect', '--harness', 'opencode', '--host-home', home, '--project', projectA];
  const first = await f.command(args);
  assert.equal(first.code, 0, first.out || first.err);
  const { nextStep, tryPrompt, ...connection } = first.json().data;
  assert.deepEqual(f.requests.map(r => r.path), ['/auth/whoami', '/projects/' + projectA], 'configuration only verifies the selected project');
  assert.match(nextStep, /重启/);
  assert.match(nextStep, /HTTP Connector/);
  assert.match(tryPrompt, /team_synergy_local.*get_connection_context.*list_project_materials/);
  assert.deepEqual(connection, {
    harness: 'opencode', projectCode: projectA, workspace: f.cwd, serverName: 'team_synergy_local',
    status: 'configured', access: 'interactive', capture: 'not_requested', restartRequired: true,
  });
  const current = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(existsSync(path.join(f.cwd, 'opencode.json')), false);
  assert.deepEqual(current.mcp.foreign, before.mcp.foreign);
  assert.deepEqual(current.plugin, before.plugin);
  assert.deepEqual(current.mcp.team_synergy_local.command.slice(-4), ['mcp', '--project', projectA, '--lock-project']);
  assert.deepEqual(current.mcp.team_synergy_local.environment, { TSP_HOME: f.account });
  const client = await f.mcp(current.mcp.team_synergy_local.command.slice(3));
  const catalog = (await client.rpc('tools/list')).result.tools;
  assert.ok(catalog.some(tool => tool.name === 'request_code_analysis' && tool.annotations.readOnlyHint === false));
  assert.ok(catalog.some(tool => tool.name === 'read_personal_memory' && tool.annotations.readOnlyHint === true));
  assert.ok(!catalog.some(tool => ['edit_personal_memory', 'withdraw_personal_memory'].includes(tool.name)));
  assert.equal(existsSync(path.join(f.account, 'memory-harness')), false);
  assert.match(readFileSync(path.join(f.cwd, '.agent', 'bound-project.yaml'), 'utf8'), new RegExp(projectB, 'u'));
  const second = await f.command(args);
  assert.equal(second.code, 0, second.out || second.err);
  assert.equal(second.json().data.status, 'unchanged');
  assert.doesNotMatch(second.json().data.nextStep, /^请先重启/);
  assert.equal(second.json().data.tryPrompt, tryPrompt);
  const dirty = readFileSync(file, 'utf8');
  const different = await f.command([...args.slice(0, -1), projectB]);
  assert.equal(different.json().error.code, 'agent_mcp_conflict');
  assert.equal(readFileSync(file, 'utf8'), dirty);
  assert.ok(f.requests.every(request => request.method === 'GET'));
});

test('one-click OpenCode connection persists the strict memory option for the host process', async t => {
  const f = await fixture(t, { bound: projectA });
  const home = path.join(f.account, 'opencode-strict-fixture');
  mkdirSync(home);
  const command = await f.command(['agent', 'connect', '--harness', 'opencode', '--host-home', home, '--project', projectA, '--require-memory-turn']);
  assert.equal(command.code, 0, command.out || command.err);
  const config = JSON.parse(readFileSync(path.join(home, 'opencode.json'), 'utf8'));
  const flags = config.mcp.team_synergy_local.command;
  assert.deepEqual(flags.slice(-5), ['mcp', '--project', projectA, '--lock-project', '--require-memory-turn']);
  const client = await f.mcp(flags.slice(3));
  const tools = (await client.rpc('tools/list')).result.tools;
  assert.ok(!tools.some(tool => tool.name === 'list_personal_memories'));
  assert.ok(tools.find(tool => tool.name === 'search_memory').inputSchema.required.includes('goal'));
});

test('one-click capture rejects a conflicting binding or unsupported Claude Code before changing any settings', async t => {
  const f = await fixture(t, { bound: projectB });
  const args = ['agent', 'connect', '--project', projectA, '--capture', '--harness'];
  for (const [harness, errorCode] of [['opencode', 'agent_capture_workspace_mismatch'], ['claudecode', 'agent_capture_unsupported']]) {
    const result = await f.command([...args, harness]);
    assert.notEqual(result.code, 0);
    assert.equal(result.json().error.code, errorCode);
  }
  assert.equal(existsSync(path.join(f.cwd, 'opencode.json')), false);
  assert.equal(existsSync(path.join(f.account, 'memory-harness')), false);
  assert.ok(f.requests.every(request => request.method === 'GET'));
});

test('one-click DSH preserves existing patch entries and registers its local stdio service', async t => {
  const f = await fixture(t);
  const home = path.join(f.account, 'dsh-fixture');
  mkdirSync(home);
  const patchFile = path.join(home, 'cordis.patch.yml'), runtime = path.join(home, 'dsh-fixture.mjs');
  const existing = { insert: [{ id: 'configured-before', name: 'other-plugin' }] };
  writeFileSync(patchFile, JSON.stringify([existing]));
  writeFileSync(runtime, "console.log('dsh 0.2.1-rc.2');\n");
  const args = ['agent', 'connect', '--harness', 'dsh', '--project', projectA, '--host-home', home, '--runtime', runtime];
  const first = await f.command(args);
  assert.equal(first.code, 0, first.out || first.err);
  const [foreign, own] = JSON.parse(readFileSync(patchFile, 'utf8'));
  assert.deepEqual(foreign, existing);
  assert.equal(own.insert[0].name, '@deepseek-ai/dsh-mcp-client');
  assert.deepEqual(own.insert[0].config.args.slice(-4), ['mcp', '--project', projectA, '--lock-project']);
  const repeated = await f.command(args);
  assert.equal(repeated.json().data.status, 'unchanged');
  f.assertUnbound();
});


test('one-click Codex uses the native registration command without changing Hooks', async t => {
  const f = await fixture(t);
  const home = path.join(f.account, 'codex-fixture');
  mkdirSync(home);
  const runtime = path.join(home, 'codex-fixture.mjs'), hooks = path.join(home, 'hooks.json');
  const hookBytes = '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"preserve"}]}]}}';
  writeFileSync(hooks, hookBytes);
  writeFileSync(runtime, [
    "import { readFileSync, writeFileSync } from 'node:fs';",
    "import path from 'node:path';",
    "const file = path.join(process.env.CODEX_HOME, 'servers.json');",
    "const [, method, ...args] = process.argv.slice(2);",
    "let servers; try { servers = JSON.parse(readFileSync(file, 'utf8')); } catch { servers = [{ name: 'unrelated' }]; }",
    "if (method === 'list') console.log(JSON.stringify(servers));",
    "else if (method === 'get') console.log(JSON.stringify(servers.find(row => row.name === args[0])));",
    "else if (method === 'add') {",
    "  const [name, envFlag, env, separator, command, ...mcpArgs] = args;",
    "  if (envFlag !== '--env' || !env.startsWith('TSP_HOME=') || separator !== '--') process.exit(1);",
    "  servers.push({ name, enabled: true, transport: { type: 'stdio', command, args: mcpArgs, env: { TSP_HOME: env.slice('TSP_HOME='.length) } } });",
    "  writeFileSync(file, JSON.stringify(servers));",
    "} else process.exit(1);",
  ].join('\n'));
  const args = ['agent', 'connect', '--harness', 'codex', '--project', projectA, '--host-home', home, '--runtime', runtime, '--read-only'];
  const first = await f.command(args);
  assert.equal(first.code, 0, first.out || first.err);
  assert.equal(first.json().data.access, 'read-only');
  assert.deepEqual(JSON.parse(readFileSync(path.join(home, 'servers.json'), 'utf8')).map(row => row.name), ['unrelated', 'team_synergy_local']);
  assert.equal(readFileSync(hooks, 'utf8'), hookBytes);
  assert.equal((await f.command(args)).json().data.restartRequired, false);
  f.assertUnbound();
});

test('explicit DSH capture and its local MCP coexist and do not enqueue any conversation', async t => {
  const f = await fixture(t, { bound: projectA });
  const home = path.join(f.account, 'dsh-opt-in-fixture');
  mkdirSync(home);
  const patchFile = path.join(home, 'cordis.patch.yml'), runtime = path.join(home, 'dsh-fixture.mjs');
  writeFileSync(runtime, "console.log('dsh 0.2.1-rc.2');\n");
  const args = ['agent', 'connect', '--harness', 'dsh', '--project', projectA, '--host-home', home, '--runtime', runtime, '--capture'];
  const first = await f.command(args);
  assert.equal(first.code, 0, first.out || first.err);
  assert.equal(first.json().data.capture, 'configured');
  const patch = JSON.parse(readFileSync(patchFile, 'utf8'));
  assert.equal(patch.length, 2);
  assert.match(patch[0].insert[0].id, /^tsp-memory-auto-/u);
  assert.equal(patch[1].insert[0].id, 'tsp-agent-local');
  const repeated = await f.command(args);
  assert.equal(repeated.code, 0, repeated.out || repeated.err);
  assert.equal(repeated.json().data.capture, 'unchanged');
  assert.equal(repeated.json().data.status, 'unchanged');
  assert.deepEqual(JSON.parse(readFileSync(patchFile, 'utf8')), patch);
  assert.ok(f.requests.every(request => request.method === 'GET'));
});
