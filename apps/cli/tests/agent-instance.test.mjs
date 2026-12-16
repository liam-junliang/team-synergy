import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const cli = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const project = 'P'.repeat(20), user = 'B'.repeat(20);
const hosts = { codex: '@luke', dsh: '@mia' };
const agents = Object.values(hosts).map((handle, i) => ({
  handle, agent_code: (i ? 'M' : 'K').repeat(20), display_name: handle.slice(1), owner_user_code: user,
  revision: 2, persona: '', agreements: [], skills: [], project_code: project, project_bound: true,
  sleep_model_enabled: false, unread_inbox_count: 0,
}));

async function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'instance-'));
  const home = path.join(root, 'member'), cwd = path.join(root, 'same-workspace');
  const codex = path.join(root, 'codex'), dsh = path.join(root, 'dsh'), web = path.join(dsh, 'profiles', 'web');
  for (const dir of [home, cwd, codex, web]) mkdirSync(dir, { recursive: true });
  const children = new Set();
  const disposers = [];
  function launch(command, args) {
    const child = spawn(command, args, { env, cwd, windowsHide: true });
    children.add(child);
    child.once('close', () => children.delete(child));
    return child;
  }
  t.after(async () => {
    for (const dispose of disposers) await dispose();
    await Promise.all([...children].map(async child => {
      const closed = once(child, 'close');
      child.stdin.end();
      const force = setTimeout(() => child.kill(), 2000);
      await closed;
      clearTimeout(force);
    }));
    server.closeAllConnections();
    server.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  });
  const requests = [];
  let member = 'fixture-device-secret';
  const state = { project: 'active' };
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const route = req.url.split('?')[0], body = raw && JSON.parse(raw);
    const client = agents.find(row => req.headers.authorization === 'Bearer fixture-derived-' + row.handle);
    requests.push({ route, body, agent: client?.handle });
    const ok = data => res.end(JSON.stringify({ ok: true, data }));
    const fail = () => res.writeHead(403).end(JSON.stringify({ ok: false, error: { code: 'access_denied', message: 'denied' } }));
    if (route === '/auth/device/start') return ok({ device_code: 'temporary', user_code: 'FIXTURE', expires_in: 40, interval: 1 });
    if (route === '/auth/device/token') return ok({ device_token: member, user_code: user, device_name: 'workstation',
      device_code: 'D'.repeat(20), session_code: 'S'.repeat(20) });
    if (client) {
      if (state.revoked) return res.writeHead(401).end(JSON.stringify({ ok: false, error: { code: 'unauthorized', message: 'expired' } }));
      if (route === '/agents/' + client.agent_code + '/heartbeat') return ok({ online: true });
      if (route.startsWith('/agents/tools/')) return ok({ handle: client.handle, items: [], has_more: false, inbound_policy: 'auto_readonly' });
      return fail();
    }
    if (req.headers.authorization !== 'Bearer ' + member) return fail();
    if (route === '/auth/whoami') return ok({ user_code: user });
    if (route === '/projects/' + project) return ok({ project_code: project, status: state.project });
    if (route === '/agents') return ok(agents);
    const runtime = agents.find(row => route === '/agents/' + row.agent_code + '/runtime');
    if (runtime) return ok({ ...runtime, ...state.runtime });
    if (route === '/agents/sessions/derive') {
      const agent = agents.find(row => row.handle === body.handle);
      return agent ? ok({ session_token: 'fixture-derived-' + agent.handle, agent,
        scope: state.omitScope ? undefined : state.broadenScope ? { ...body.scope, private_chat: true } : body.scope,
        ...(state.ttl && { expires_at: new Date(Date.now() + state.ttl).toISOString() }),
        capabilities: { automatic_only: true, include_private: true } }) : fail();
    }
    return fail();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const api = 'http://127.0.0.1:' + server.address().port;
  function login(token, session = 'S') {
    member = token;
    writeFileSync(path.join(home, 'auth.json'), JSON.stringify({ api_url: api, device_token: member,
      user_code: user, device_code: 'D'.repeat(20), session_code: session.repeat(20), device_name: 'workstation' }));
  }
  login(member);
  const env = { ...process.env, TSP_HOME: home, HOME: root, USERPROFILE: root, DSH_HOME: dsh, CODEX_HOME: codex };
  for (const key of Object.keys(env)) if (/^(TSP_(AGENT_|API_URL|TOKEN|DEVICE_|PRINCIPAL_)|GIT_)/u.test(key)) delete env[key];
  const file = path.join(codex, 'servers.json'), patch = path.join(web, 'cordis.patch.yml');
  const runtime = path.join(root, 'host.mjs');
  writeFileSync(runtime, [
    "import { existsSync, readFileSync, writeFileSync } from 'node:fs';",
    "const [cmd,method,name,...rest] = process.argv.slice(2);",
    "if(cmd==='--version'){console.log('dsh 0.2.2-rc.5');process.exit(0)}",
    "if(cmd==='--profile'){console.log('team_synergy_local');process.exit(0)}",
    "const file=process.env.CODEX_HOME+'/servers.json';",
    "const servers=existsSync(file)?JSON.parse(readFileSync(file)):[];",
    "if(method==='list')console.log(JSON.stringify(servers));",
    "else if(method==='get')console.log(JSON.stringify(servers.find(s=>s.name===name)));",
    "else if(method==='remove')writeFileSync(file,JSON.stringify(servers.filter(s=>s.name!==name)));",
    "else if(method==='add'){const [,env,,command,...args]=rest;",
    "writeFileSync(file,JSON.stringify([...servers.filter(s=>s.name!==name),{name,enabled:true,transport:{command,args,env:{TSP_HOME:env.slice(9)}}}]))}",
    "else process.exit(1);",
  ].join('\n'));
  const cmd = async (args, success = true, input = '') => {
    const child = launch(process.execPath, [cli, ...args]);
    let out = '', err = '';
    child.stdout.on('data', data => { out += data; }); child.stderr.on('data', data => { err += data; });
    child.stdin.end(input);
    const [status] = await once(child, 'close');
    assert.doesNotMatch(out + err, /fixture-device|fixture-derived/);
    assert.equal(status, success ? 0 : 1, out + err);
    const result = JSON.parse(out);
    return args[1] === 'codex-hook' ? result : success ? result.data : result.error;
  };
  const connect = (host, flags = [], success = true) => cmd(['agent', 'connect', '--agent', hosts[host],
    '--harness', host, '--runtime', runtime, '--project', project, '--api', api, ...flags], success);
  const source = host => host === 'codex' ? JSON.parse(readFileSync(file))[0].transport
    : host === 'antigravity' ? JSON.parse(readFileSync(path.join(root, '.gemini', 'config', 'mcp_config.json'))).mcpServers.team_synergy_local
    : JSON.parse(readFileSync(patch)).flatMap(x => x.insert ?? []).find(x => x.config?.serverName === 'team_synergy_local').config;
  async function start(host, expectedError) {
    const { command, args } = source(host);
    const child = launch(command, args);
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    let err = '', id = 0;
    child.stderr.on('data', data => { err += data; });
    async function rpc(method, params) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n');
      const line = (await lines.next()).value;
      assert.ok(line, err); assert.doesNotMatch(line, /fixture-derived|fixture-device/);
      return JSON.parse(line);
    }
    const init = await rpc('initialize', { protocolVersion: '2025-11-25', clientInfo: { name: host, version: 'test' } });
    if (expectedError) {
      assert.equal(init.error?.message, expectedError);
      assert.equal((await rpc('tools/list', {})).error?.code, -32002);
      child.stdin.end();
      return;
    }
    assert.ok(init.result, JSON.stringify(init.error));
    const tool = (name, args = {}) => rpc('tools/call', { name, arguments: args });
    tool.close = async () => { const closed = once(child, 'close'); child.stdin.end(); await closed; };
    return tool;
  }
  return { cwd, cmd, connect, login, start, source, file, patch, requests, runtime, home, api, web, disposers, env, state };
}
const result = frame => JSON.parse(frame.result.content[0].text);

test('device login on first connect is reused by another host without pasting a token', async t => {
  const f = await fixture(t);
  rmSync(path.join(f.home, 'auth.json'));
  await f.connect('codex', ['--no-browser', '--agent-code', agents[0].agent_code]);
  await f.connect('dsh', ['--no-browser', '--agent-code', agents[1].agent_code]);
  assert.equal(f.requests.filter(row => row.route === '/auth/device/start').length, 1);
  assert.equal(f.requests.filter(row => row.route === '/auth/device/token').length, 1);
});

test('two tabs can share a host, resume after expiry, and do not re-authorize a revoked session', async t => {
  const f = await fixture(t);
  await f.connect('codex');
  const first = await f.start('codex');
  f.state.ttl = 1200;
  const luke = await f.start('codex');
  await first.close();
  assert.equal(result(await luke('get_connection_context')).online, true);
  const count = () => f.requests.filter(row => row.route.endsWith('/derive')).length;
  assert.equal(count(), 2);
  await delay(1300);
  assert.equal(result(await luke('list_project_agents')).handle, '@luke');
  assert.equal(count(), 3);
  f.state.revoked = true;
  assert.ok((await luke('list_project_agents')).result.isError);
  await delay(1300);
  assert.ok((await luke('list_project_agents')).result.isError);
  assert.equal(count(), 3);
});

test('one device login supports two different host identities in one workspace and their independent revocation', async t => {
  const f = await fixture(t);
  const [first, second] = await Promise.all([f.connect('codex'), f.connect('dsh', ['--private-chat'])]);
  assert.equal(first.status, 'configured');
  assert.equal(second.status, 'configured');
  assert.equal((await f.connect('codex')).status, 'unchanged');
  assert.equal(existsSync(path.join(f.cwd, '.agent')), false);
  assert.equal(existsSync(path.join(f.home, 'agent-choices')), false);
  assert.doesNotMatch(readFileSync(f.file, 'utf8') + readFileSync(f.patch, 'utf8'), /fixture-derived|fixture-device/);
  assert.equal((await f.cmd(['agent', 'current', '--harness', 'dsh'])).handle, '@mia');
  const [luke, mia] = await Promise.all([f.start('codex'), f.start('dsh')]);
  assert.equal(result(await luke('get_agent_runtime')).handle, '@luke');
  assert.equal(result(await mia('get_connection_context')).agentCode, agents[1].agent_code);
  const derived = f.requests.filter(x => x.route.endsWith('/derive')).map(x => x.body);
  assert.deepEqual(derived.map(body => body.harness_kind).sort(), ['codex', 'dsh']);
  for (const { scope, harness_kind: host } of derived) {
    assert.deepEqual(scope, { agent_code: agents.find(row => row.handle === hosts[host]).agent_code,
      project_code: project, private_chat: host === 'dsh', read_only: false });
  }
  assert.equal(result(await luke('list_project_agents')).handle, '@luke');
  assert.equal(result(await mia('list_project_agents')).handle, '@mia');
  const before = f.requests.length;
  const forbidden = await luke('poll_agent_inbox', { include_private: true });
  assert.ok(forbidden.error || forbidden.result.isError);
  assert.equal(f.requests.length, before);
  await mia('poll_agent_inbox', { recover_open: true });
  assert.equal(f.requests.at(-1).body.include_private, true);
  f.login('fixture-device-rotated');
  assert.equal(result(await luke('get_connection_context')).account.userCode, user);
  assert.equal(result(await mia('get_agent_runtime')).handle, '@mia');
  const doctor = await f.cmd(['agent', 'doctor', '--harness', 'codex']);
  assert.equal(doctor.agentCode, agents[0].agent_code);
  assert.equal(doctor.wake, 'disabled');
  assert.equal(doctor.online, true);
  assert.ok(doctor.lastToolCheck);
  f.state.project = 'archived';
  const archived = result(await luke('get_connection_context'));
  assert.equal(archived.projectCode, null);
  assert.equal(archived.defaultProjectIssue, 'project_archived');
  f.state.project = 'active';
  await f.cmd(['agent', 'disconnect', '--harness', 'codex']);
  assert.equal((await luke('list_project_agents')).result.isError, true);
  assert.equal(result(await mia('list_project_agents')).handle, '@mia');
  f.login('fixture-device-changed', 'Z');
  assert.equal((await mia('get_agent_runtime')).result.isError, true);
  assert.equal((await f.connect('dsh', ['--switch'])).status, 'configured');
  assert.equal((await mia('get_agent_runtime')).result.isError, true);
});

test('connect refuses unknown profiles, mismatched accounts and implicit permission expansion', async t => {
  const f = await fixture(t);
  assert.equal((await f.connect('dsh', ['--wake', '--read-only'], false)).code, 'agent_options_conflict');
  assert.equal((await f.connect('codex', ['--api', 'https://example.invalid/api'], false)).code, 'memory_api_mismatch');
  assert.equal((await f.connect('dsh', ['--agent', '@unknown'], false)).code, 'agent_not_found');
  assert.equal((await f.connect('dsh', ['--agent-code', agents[0].agent_code], false)).code, 'agent_mismatch');
  assert.equal(existsSync(f.patch), false);
  await f.connect('codex');
  assert.equal((await f.connect('codex', ['--agent', '@mia'], false)).code, 'agent_instance_conflict');
  assert.equal((await f.connect('codex', ['--private-chat'], false)).code, 'agent_instance_conflict');
  assert.equal((await f.cmd(['agent', 'current', '--harness', 'codex'])).handle, '@luke');
  assert.equal(f.requests.some(r => r.route.endsWith('/derive')), false);
});

test('one host can switch its managed binding and invoke the same scoped tools from the CLI', async t => {
  const f = await fixture(t);
  await f.connect('codex', ['--host-home', f.env.CODEX_HOME]);
  const discover = ['tools', 'search', 'agent_collaboration', '--schema', '--harness', 'codex', '--host-home', f.env.CODEX_HOME];
  assert.deepEqual((await f.cmd(discover)).tools[0].inputSchema.required, ['command']);
  assert.equal((await f.cmd([...discover, '--allow-personal-management'], false)).code, 'agent_options_conflict');
  assert.ok(!f.requests.some(row => row.route.endsWith('/derive')));
  const prior = await f.start('codex');
  const switched = await f.connect('codex', ['--switch', '--agent', '@mia', '--read-only', '--host-home', f.env.CODEX_HOME]);
  assert.ok(switched.doctor.includes(f.env.CODEX_HOME));
  assert.equal((await prior('get_agent_runtime')).result.isError, true);
  const current = await f.cmd(['agent', 'current', '--harness', 'codex']);
  assert.equal(current.handle, '@mia');
  assert.equal(current.harness, 'codex');
  assert.deepEqual((await f.cmd(discover)).tools, []);
  assert.ok(!(await f.cmd(['tools', 'list', '--harness', 'codex'])).some(tool => tool.name === 'agent_collaboration'));
  await f.cmd(['tools', 'call', 'agent_collaboration', '--harness', 'codex', '--input', '{"command":{"action":"list"}}'], false);
  const call = ['tools', 'call', 'list_project_agents', '--harness', 'codex'];
  assert.equal((await f.cmd(call)).structuredContent.handle, '@mia');
  assert.equal((await f.cmd([...call, '--project', 'A'.repeat(20)], false)).code, 'agent_options_conflict');
  await f.cmd(['tools', 'call', 'poll_agent_inbox', '--harness', 'codex'], false);
  for (const command of [['agent', 'current'], ['tools', 'call', 'get_connection_context'], ['tools', 'search'], ['tools', 'list']]) {
    assert.equal((await f.cmd([...command, '--host-home', f.env.CODEX_HOME], false)).code, 'agent_options_conflict');
  }
});

test('managed clients require the selected scope on every derived session before using it', async t => {
  const f = await fixture(t);
  await f.connect('codex', ['--read-only']);
  const call = ['tools', 'call', 'list_project_agents', '--harness', 'codex'];
  f.state.omitScope = true;
  assert.equal((await f.cmd(call, false)).code, 'agent_scope_unverified');
  f.state.omitScope = false;
  f.state.broadenScope = true;
  assert.equal((await f.cmd(call, false)).code, 'agent_scope_unverified');
  assert.equal(f.requests.some(item => item.route.endsWith('/heartbeat') || item.route.includes('/tools/')), false);
  assert.deepEqual(f.requests.find(item => item.route.endsWith('/derive')).body.scope, {
    agent_code: agents[0].agent_code, project_code: project, private_chat: false, read_only: true,
  });
  await f.start('codex', 'agent_scope_unverified');
  const diagnosis = await f.cmd(['agent', 'doctor', '--harness', 'codex']);
  assert.equal(diagnosis.online, false);
  assert.equal(diagnosis.connectionIssue, 'scope');
  assert.match(diagnosis.nextStep, /服务端/);
  f.state.broadenScope = false;
  const restored = await f.start('codex');
  const context = result(await restored('get_connection_context'));
  assert.equal(context.online, true);
  assert.equal(context.connectionIssue, null);
});

test('disconnect invalidates the selection even if an edited host configuration must stay untouched', async t => {
  const f = await fixture(t);
  await f.connect('codex');
  const luke = await f.start('codex');
  const servers = JSON.parse(readFileSync(f.file));
  servers[0].transport.command = 'custom';
  const custom = JSON.stringify(servers);
  writeFileSync(f.file, custom);
  const doctor = await f.cmd(['agent', 'doctor', '--harness', 'codex']);
  assert.equal(doctor.configured, false);
  assert.equal(doctor.configIssue, 'agent_mcp_conflict');
  const result = await f.cmd(['agent', 'disconnect', '--harness', 'codex']);
  assert.equal(result.disconnected, true);
  assert.equal(result.cleanupRequired, true);
  assert.equal(readFileSync(f.file, 'utf8'), custom);
  assert.equal((await luke('list_project_agents')).result.isError, true);
});

test('a managed Codex no longer injects a different workspace persona from a legacy hook', async t => {
  const f = await fixture(t);
  await f.cmd(['agent', 'use', '@luke', '--project', project, '--codex', '--record-work']);
  const config = JSON.parse(readFileSync(path.join(f.env.CODEX_HOME, 'hooks.json'), 'utf8'));
  const key = config.hooks.SessionStart[0].hooks[0].command.match(/[a-f0-9]{64}/u)[0];
  const hook = () => f.cmd(['agent', 'codex-hook', '--scope', key], true,
    JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'fixture-turn', cwd: f.cwd, source: 'startup' }));
  assert.match((await hook()).hookSpecificOutput.additionalContext, /record_agent_checkpoint/);
  await f.connect('codex');
  const context = (await hook()).hookSpecificOutput.additionalContext;
  assert.match(context, /@luke/);
  assert.doesNotMatch(context, /thread_key|record_agent_checkpoint/);
  await f.connect('codex', ['--switch', '--agent', '@mia']);
  assert.deepEqual(await hook(), {});
  assert.equal((await f.cmd(['agent', 'current'])).handle, '@luke');
});

test('a plain Codex project connection needs explicit migration and preserves custom settings', async t => {
  const f = await fixture(t);
  await f.cmd(['agent', 'connect', '--harness', 'codex', '--runtime', f.runtime, '--project', project]);
  const prior = readFileSync(f.file, 'utf8');
  assert.equal((await f.connect('codex', [], false)).code, 'agent_mcp_conflict');
  assert.equal(readFileSync(f.file, 'utf8'), prior);
  const [original] = JSON.parse(prior);
  for (const change of [{ tool_timeout_sec: 87 }, { transport: { ...original.transport, args: [...original.transport.args, '--read-only'] } }]) {
    const custom = JSON.stringify([{ ...original, ...change }]);
    writeFileSync(f.file, custom);
    assert.equal((await f.connect('codex', ['--switch'], false)).code, 'agent_mcp_conflict');
    assert.equal(readFileSync(f.file, 'utf8'), custom);
  }
  writeFileSync(f.file, prior);
  // The native host accepts the replacement but fails its first verification.
  const runtime = readFileSync(f.runtime, 'utf8');
  writeFileSync(f.runtime, runtime.replace("if(method==='list')",
    "if(method==='get' && servers[0]?.transport.args.includes('--instance') && !existsSync(file+'.once'))" +
    "{ writeFileSync(file+'.once','1'); process.exit(1); }\nif(method==='list')"));
  assert.equal((await f.connect('codex', ['--switch'], false)).code, 'agent_harness_command_failed');
  assert.equal(readFileSync(f.file, 'utf8'), prior);
  assert.equal((await f.cmd(['agent', 'current', '--harness', 'codex'], false)).code, 'agent_instance_missing');
  writeFileSync(f.runtime, runtime);
  assert.equal((await f.connect('codex', ['--switch'])).status, 'configured');
  assert.ok(f.source('codex').args.includes('--instance'));
  assert.equal((await f.connect('codex')).status, 'unchanged');
});

test('Antigravity shares a scoped MCP connection between CLI and IDE, with wake reserved for background ACP', async t => {
  const f = await fixture(t);
  const config = path.join(f.env.HOME, '.gemini', 'config'), file = path.join(config, 'mcp_config.json');
  const options = ['--harness', 'antigravity'];
  const args = ['agent', 'connect', ...options, '--agent', '@luke', '--project', project, '--api', f.api];
  for (const flag of ['--wake', '--capture']) {
    const error = await f.cmd([...args, flag], false);
    assert.equal(error.code, flag === '--capture' ? 'agent_capture_unsupported' : 'agent_executor_unsupported');
    assert.match(error.message, flag === '--capture' ? /Antigravity.*MCP/ : /Antigravity.*--background.*ACP/);
  }
  assert.equal((await f.cmd([...args, '--background', '--host-home', config], false)).code, 'agent_config_invalid');
  assert.equal(f.requests.length, 0);
  assert.equal(existsSync(config), false);
  f.state.runtime = { portrait: 7, wake_session_mode: 'client' };
  const original = { mcpServers: { other: { command: 'keep', disabled: true } }, extra: { keep: true } };
  mkdirSync(config, { recursive: true });
  writeFileSync(file, JSON.stringify(original));
  assert.equal((await f.cmd(args)).status, 'configured');
  assert.equal((await f.cmd(args)).status, 'unchanged');
  const source = f.source('antigravity');
  assert.equal(source.command, process.execPath);
  assert.deepEqual(source.args.slice(0, 3), [cli, 'mcp', '--instance']);
  assert.match(source.args[3], /^[a-f0-9]{64}$/);
  assert.deepEqual(source.env, { TSP_HOME: f.home });
  assert.doesNotMatch(readFileSync(file, 'utf8'), /fixture-derived|fixture-device/);
  assert.equal(existsSync(path.join(f.cwd, '.agents')), false);
  const current = await f.cmd(['agent', 'current', ...options]);
  assert.equal(current.harness, 'antigravity');
  assert.equal(current.portrait, 7);
  assert.equal(current.wake_session_mode, 'client');
  const client = await f.start('antigravity');
  assert.equal(result(await client('get_agent_runtime')).handle, '@luke');
  const derived = f.requests.find(row => row.route.endsWith('/derive')).body;
  assert.equal(derived.harness_kind, 'antigravity');
  assert.equal(derived.scope.agent_code, agents[0].agent_code);
  const health = await f.cmd(['agent', 'doctor', ...options]);
  assert.equal(health.configured, true);
  assert.equal(health.wake, 'disabled');
  assert.equal(health.online, true);
  await client.close();
  assert.equal((await f.cmd(['agent', 'disconnect', ...options])).cleanupRequired, false);
  assert.deepEqual(JSON.parse(readFileSync(file)), original);
  assert.equal((await f.cmd(['agent', 'current', ...options], false)).code, 'agent_instance_missing');
});

test('Antigravity rejects shadowing and user edits, and requires an explicit switch for a managed project', async t => {
  const f = await fixture(t);
  const host = path.join(f.env.HOME, 'alternative client'), file = path.join(host, 'mcp_config.json');
  const workspace = path.join(f.cwd, '.agents', 'mcp_config.json');
  const options = ['--harness', 'antigravity', '--host-home', host];
  const args = ['agent', 'connect', ...options, '--project', project, '--api', f.api];
  const bind = [...args, '--agent', '@mia'];
  mkdirSync(path.dirname(workspace));
  const override = JSON.stringify({ mcpServers: { team_synergy_local: { command: 'manual' } } });
  writeFileSync(workspace, override);
  assert.equal((await f.cmd(args, false)).code, 'agent_mcp_conflict');
  assert.equal(existsSync(file), false);
  assert.equal(readFileSync(workspace, 'utf8'), override);
  writeFileSync(workspace, '{"mcpServers":{}}');
  mkdirSync(host);
  for (const invalid of ['{"partial":', '{"mcpServers":[]}']) {
    writeFileSync(file, invalid);
    assert.equal((await f.cmd(args, false)).code, 'agent_config_invalid');
    assert.equal(readFileSync(file, 'utf8'), invalid);
  }
  writeFileSync(file, '{}');
  assert.equal((await f.cmd(args)).status, 'configured');
  const projectConfig = readFileSync(file, 'utf8');
  assert.deepEqual(JSON.parse(projectConfig).mcpServers.team_synergy_local.args.slice(1), ['mcp', '--project', project, '--lock-project']);
  assert.equal((await f.cmd(bind, false)).code, 'agent_mcp_conflict');
  assert.equal(readFileSync(file, 'utf8'), projectConfig);
  assert.equal((await f.cmd([...bind, '--switch'])).status, 'configured');
  const config = JSON.parse(readFileSync(file));
  config.mcpServers.team_synergy_local.disabled = true;
  const edited = JSON.stringify(config);
  writeFileSync(file, edited);
  assert.equal((await f.cmd([...bind, '--switch'], false)).code, 'agent_mcp_conflict');
  assert.equal((await f.cmd(['agent', 'doctor', ...options])).configIssue, 'agent_mcp_conflict');
  assert.equal((await f.cmd(['agent', 'disconnect', ...options])).cleanupRequired, true);
  assert.equal(readFileSync(file, 'utf8'), edited);
});

test('DSH Web keeps custom YAML and changes only its exact managed insert, with a preflight for stale clients', async t => {
  const f = await fixture(t);
  const before = '# unrelated settings\r\n- insert:\r\n    - id: another\r\n      name: unrelated\r\n      disabled: !!js "true"\r\n';
  writeFileSync(f.patch, before);
  const pkg = path.join(f.web, 'node_modules', '@deepseek-ai', 'dsh-mcp-client');
  mkdirSync(pkg, { recursive: true });
  writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ version: '0.2.1-rc.2' }));
  assert.equal((await f.connect('dsh', ['--wake'], false)).code, 'agent_dsh_version_mismatch');
  assert.equal(readFileSync(f.patch, 'utf8'), before);
  writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ version: '0.2.2-rc.5' }));
  assert.equal((await f.connect('dsh', ['--wake'])).status, 'configured');
  assert.equal((await f.connect('dsh', ['--wake'])).status, 'unchanged');
  assert.match(readFileSync(f.patch, 'utf8'), /tsp-agent-dsh-wake/u);
  await f.connect('dsh', ['--switch']);
  assert.doesNotMatch(readFileSync(f.patch, 'utf8'), /tsp-agent-dsh-wake/u);
  const prior = readFileSync(f.patch, 'utf8');
  const runtime = readFileSync(f.runtime, 'utf8');
  writeFileSync(f.runtime, runtime.replace("if(cmd==='--profile')",
    "if(cmd==='--profile' && readFileSync(" + JSON.stringify(f.patch) + ",'utf8').includes('tsp-agent-dsh-wake')) process.exit(1);\nif(cmd==='--profile')"));
  assert.equal((await f.connect('dsh', ['--switch', '--wake'], false)).code, 'agent_harness_command_failed');
  assert.equal(readFileSync(f.patch, 'utf8'), prior);
  writeFileSync(f.runtime, runtime);
  assert.equal((await f.cmd(['agent', 'doctor', '--harness', 'dsh'])).wake, 'disabled');
  await f.cmd(['agent', 'disconnect', '--harness', 'dsh']);
  assert.equal(readFileSync(f.patch, 'utf8'), before);
  assert.ok(f.requests.every(r => !r.route.includes('/agents/tools')));
});

test('DSH Web respects an explicitly disabled remote listener without evaluating dynamic settings', async t => {
  const f = await fixture(t);
  const source = readFileSync(f.runtime, 'utf8');
  const set = disabled => {
    const dump = ['# == team-synergy-collab-dsh', '- id: team-synergy-collab', '  name: team-synergy-collab-dsh',
      '  disabled: ' + disabled, '- id: another', '  disabled: true', '  name: team_synergy_local'].join('\n');
    writeFileSync(f.runtime, source.replace("console.log('team_synergy_local')", 'console.log(' + JSON.stringify(dump) + ')'));
  };
  for (const disabled of ['false', '!!js "true"']) {
    set(disabled);
    assert.equal((await f.connect('dsh', ['--wake'], false)).code, 'agent_dsh_wake_conflict');
    assert.equal(existsSync(f.patch), false);
  }
  set('true');
  assert.equal((await f.connect('dsh', ['--wake'])).status, 'configured');
  assert.ok((await f.cmd(['agent', 'doctor', '--harness', 'dsh'])).configured);
});

if (process.env.TSP_TEST_AGENT_PREVIOUS_SLOT) {
  test('packaged CLI upgrades recognize the previous launcher, preserve other settings and disconnect the selected host', async t => {
    const f = await fixture(t);
    const oldRoot = process.env.TSP_TEST_AGENT_PREVIOUS_SLOT;
    const oldNode = path.join(oldRoot, 'runtime', path.basename(process.execPath));
    const oldCli = path.join(oldRoot, 'apps', 'cli', 'dist', 'index.js');
    const replace = native => { native.command = oldNode; native.args[0] = oldCli; };
    await f.cmd(['agent', 'connect', '--harness', 'codex', '--runtime', f.runtime, '--project', project]);
    const codex = JSON.parse(readFileSync(f.file, 'utf8'));
    replace(codex[0].transport);
    writeFileSync(f.file, JSON.stringify(codex));
    assert.equal((await f.connect('codex', [], false)).code, 'agent_mcp_conflict');
    assert.equal((await f.connect('codex', ['--switch'])).status, 'configured');
    assert.equal(f.source('codex').command, process.execPath);
    await f.connect('dsh', ['--wake']);
    const current = readFileSync(f.patch, 'utf8');
    const entries = JSON.parse(current);
    const [mcp, plugin] = entries[0].insert;
    replace(mcp.config);
    plugin.name = pathToFileURL(path.join(path.dirname(oldCli), 'agent-dsh.js')).href;
    writeFileSync(f.patch, JSON.stringify(entries));
    assert.equal((await f.connect('dsh', ['--wake'], false)).code, 'agent_mcp_conflict');
    assert.equal((await f.connect('dsh', ['--wake', '--switch'])).status, 'configured');
    assert.deepEqual(JSON.parse(readFileSync(f.patch, 'utf8')), JSON.parse(current));
    const managed = JSON.parse(readFileSync(f.file, 'utf8'));
    replace(managed[0].transport);
    writeFileSync(f.file, JSON.stringify(managed));
    assert.equal((await f.cmd(['agent', 'disconnect', '--harness', 'codex'])).cleanupRequired, false);
    assert.equal((await f.cmd(['agent', 'doctor', '--harness', 'dsh'])).configured, true);
    writeFileSync(f.patch, JSON.stringify(entries));
    assert.equal((await f.cmd(['agent', 'disconnect', '--harness', 'dsh'])).cleanupRequired, false);
    assert.deepEqual(JSON.parse(readFileSync(f.patch, 'utf8')), []);

    // A manual plugin removal/addition in the previous slot is not the saved binding.
    for (const wake of [true, false]) {
      writeFileSync(f.patch, '[]');
      await f.connect('dsh', wake ? ['--wake'] : []);
      const edited = JSON.stringify([{ insert: wake ? [mcp] : [mcp, plugin] }]);
      writeFileSync(f.patch, edited);
      assert.equal((await f.cmd(['agent', 'disconnect', '--harness', 'dsh'])).cleanupRequired, true);
      assert.equal(readFileSync(f.patch, 'utf8'), edited);
    }
  });
}

if (process.env.TSP_TEST_AGENT_HOSTS === '1') {
  test('native Antigravity CLI reports the isolated global server as enabled before disconnect', async t => {
    const f = await fixture(t);
    const { harnessRuntimePath } = await import('../dist/memory-harness-install.js');
    let agy;
    try { agy = harnessRuntimePath('antigravity'); }
    catch (error) {
      if (error.code === 'memory_harness_runtime_missing') return t.skip('Antigravity CLI is not installed');
      throw error;
    }
    const options = ['--harness', 'antigravity'];
    const env = { HOME: f.env.HOME, USERPROFILE: f.env.HOME, APPDATA: f.env.HOME, LOCALAPPDATA: f.env.HOME,
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TMP: f.env.HOME, TEMP: f.env.HOME };
    const list = () => execFileSync(agy, ['mcp', 'list'], { env, cwd: f.cwd, encoding: 'utf8', windowsHide: true, timeout: 10_000 });
    await f.cmd(['agent', 'connect', ...options, '--project', project, '--api', f.api, '--agent', '@luke']);
    assert.match(list(), /team_synergy_local\s+stdio\s+enabled/);
    await f.cmd(['agent', 'disconnect', ...options]);
    assert.doesNotMatch(list(), /team_synergy_local/);
  });

  test('native Codex and DSH Web replace only recognized settings and disconnect cleanly', { timeout: 240_000 }, async t => {
    const f = await fixture(t);
    for (const host of ['codex', 'dsh']) {
      await t.test(host, async () => {
        const base = ['agent', 'connect', '--harness', host, '--project', project, '--api', f.api];
        const args = [...base, '--agent', hosts[host]];
        if (host === 'codex') {
          assert.equal((await f.cmd(base)).status, 'configured');
          assert.equal((await f.cmd(args, false)).code, 'agent_mcp_conflict');
          assert.equal((await f.cmd([...args, '--switch'])).status, 'configured');
        } else {
          writeFileSync(f.patch, '- insert:\n    - id: team-synergy-collab\n      name: team-synergy-collab-dsh\n      disabled: true\n');
          assert.equal((await f.cmd(args)).status, 'configured');
        }
        assert.equal((await f.cmd(args)).status, 'unchanged');
        assert.equal((await f.cmd([...args, '--wake', '--switch'])).status, 'configured');
        const health = await f.cmd(['agent', 'doctor', '--harness', host]);
        assert.equal(health.configured, true);
        assert.equal(health.online, false);
        assert.equal(health.wake, 'unverified');
        assert.equal((await f.cmd(['agent', 'disconnect', '--harness', host])).cleanupRequired, false);
        assert.equal((await f.cmd(['agent', 'current', '--harness', host], false)).code, 'agent_instance_missing');
        if (host === 'dsh') {
          assert.doesNotMatch(readFileSync(f.patch, 'utf8'), /team_synergy_local|tsp-agent-dsh-wake/u);
          assert.match(readFileSync(f.patch, 'utf8'), /team-synergy-collab-dsh\n      disabled: true/u);
        }
      });
    }
  });
}
