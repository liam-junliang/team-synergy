import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openExecutor, prepareExecutor, probeExecutor } from '../dist/collab-executors.js';
import { harnessRuntimePath } from '../dist/memory-harness-install.js';
import { hostEnvironment, run } from '../dist/responder-process.js';

async function fixture(t) {
  const home = await mkdtemp(path.join(tmpdir(), 'tsp-collab-executors-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const runtime = path.join(home, 'host fixture.mjs');
  return { home, runtime, signal: new AbortController().signal };
}

test('unknown, missing and unsafe runtimes fail closed before claiming a consultation', async t => {
  const { home, runtime, signal } = await fixture(t);
  for (const kind of ['codex', 'claudecode', 'dsh', 'opencode']) {
    assert.equal((await probeExecutor(kind, runtime, home)).status, 'unavailable');
    assert.equal(await prepareExecutor(kind, signal, runtime, home), undefined);
  }
  await writeFile(runtime, "console.log('acp --help --print');");
  for (const kind of ['codex', 'claudecode', 'dsh', 'opencode']) {
    assert.equal((await probeExecutor(kind, runtime, home)).status, 'unsupported');
    assert.equal(await prepareExecutor(kind, signal, runtime, home), undefined);
  }
  await assert.rejects(prepareExecutor('dsh', AbortSignal.abort(), runtime, home), { name: 'AbortError' });
});

test('Antigravity MCP does not fall through to a different background executor', async () => {
  const probe = await probeExecutor('antigravity');
  assert.equal(probe.status, 'unsupported');
  assert.equal(probe.protocol, 'antigravity-mcp');
  assert.match(probe.detail, /MCP/);
});

test('Codex uses the existing sandboxed responder and does not run inference during discovery', async t => {
  const { home, runtime, signal } = await fixture(t);
  await writeFile(runtime, [
    "const args = process.argv.slice(2);",
    "if (args[1] === '--help') console.log('--ignore-user-config --ephemeral --strict-config --json --sandbox');",
    "else if (args[0] === 'login') process.exit(0);",
    "else if (args[0] === 'exec' && args.includes('read-only') && args.includes('--ephemeral')) {",
    "  console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'Luke here'}}));",
    "  console.log(JSON.stringify({type:'turn.completed'}));",
    "} else process.exit(1);",
  ].join('\n'));
  assert.deepEqual(await probeExecutor('codex', runtime, home), { status: 'ready', protocol: 'codex-exec' });
  const respond = await prepareExecutor('codex', signal, runtime, home);
  assert.equal(await respond('hello'), 'Luke here');
  await writeFile(runtime, [
    "import assert from 'node:assert/strict';",
    "import { readFileSync } from 'node:fs';",
    "const args = process.argv.slice(2);",
    "assert.equal(args[0], 'exec');",
    "for (const arg of ['resume', '--ephemeral', 'private question']) assert.ok(!args.includes(arg));",
    "for (const arg of ['--ignore-user-config', 'read-only', 'plugins', 'hooks', 'shell_tool', 'mcp_servers={}']) assert.ok(args.includes(arg));",
    "assert.equal(JSON.parse(readFileSync(0, 'utf8')).request, 'private question');",
    "console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'separate chat'}}));",
    "console.log(JSON.stringify({type:'turn.completed'}));",
  ].join('\n'));
  assert.equal(await respond({ type: 'agent_message', request: 'private question' }, 'client'), 'separate chat');
});

test('Claude Code requires authorization and disables tools, hooks, MCP and session persistence', async t => {
  const { home, runtime, signal } = await fixture(t);
  const seen = path.join(home, 'seen.json');
  const previous = process.env.TSP_REMOTE_MCP_TOKEN;
  process.env.TSP_REMOTE_MCP_TOKEN = 'invalid-fixture';
  t.after(() => {
    if (previous === undefined) delete process.env.TSP_REMOTE_MCP_TOKEN;
    else process.env.TSP_REMOTE_MCP_TOKEN = previous;
  });
  const script = loggedIn => [
    "import { readFileSync, writeFileSync } from 'node:fs';",
    "const args = process.argv.slice(2);",
    "if (args.includes('--help')) console.log('--print --system-prompt --output-format --max-turns --tools --strict-mcp-config --mcp-config --disallowedTools --permission-mode dontAsk --no-session-persistence --safe-mode');",
    "else if (args[0] === 'auth' && args[1] === 'status') console.log(JSON.stringify({loggedIn:" + loggedIn + "}));",
    "else {",
    "  const text = readFileSync(0, 'utf8');",
    "  const read = process.env.TSP_REMOTE_MCP_TOKEN || process.env.ANTHROPIC_API_KEY || process.env.NODE_OPTIONS;",
    "  writeFileSync(" + JSON.stringify(seen) + ", JSON.stringify({args, text, read, cwd:process.cwd()}));",
    "  if (text.includes('wait-for-cancel')) setTimeout(()=>{}, 20_000);",
    "  else if (text.includes('bad-result')) console.log(JSON.stringify({ type:'result', subtype:'error_max_turns', result:'incomplete' }));",
    "  else if (text.includes('large-result')) console.log(JSON.stringify({ type:'result', subtype:'success', is_error:false, result:'a'.repeat(65537) }));",
    "  else console.log(JSON.stringify({ type:'result', subtype:'success', is_error:false, result:' 收到 ' }));",
    "}",
  ].join('\n');
  await writeFile(runtime, script(false));
  assert.equal((await probeExecutor('claudecode', runtime, home)).status, 'model_required');
  assert.equal(await prepareExecutor('claudecode', signal, runtime, home), undefined);
  await writeFile(runtime, script(true));
  const respond = await prepareExecutor('claudecode', signal, runtime, home);
  assert.deepEqual(await readdir(home), [path.basename(runtime)]);
  const content = '请回答\n--tools Bash';
  assert.equal(await respond(content), '收到');
  const { args, text, read, cwd } = JSON.parse(await readFile(seen, 'utf8'));
  assert.equal(read, undefined);
  assert.notEqual(cwd, process.cwd());
  assert.equal(JSON.parse(text).consultation, content);
  assert.equal(args.includes(content), false);
  for (const flag of ['--safe-mode', '--strict-mcp-config', '--no-session-persistence']) assert.ok(args.includes(flag));
  for (const [flag, value] of [['--tools', ''], ['--disallowedTools', 'mcp__*'], ['--permission-mode', 'dontAsk'], ['--max-turns', '1']]) {
    assert.equal(args[args.indexOf(flag) + 1], value);
  }
  await assert.rejects(respond('bad-result'));
  await assert.rejects(respond('large-result'));
  assert.equal(await respond({ type: 'agent_message', request: content }, 'client'), '收到');
  const saved = JSON.parse(await readFile(seen, 'utf8'));
  assert.equal(JSON.parse(saved.text).request, content);
  for (const flag of ['--safe-mode', '--strict-mcp-config', '--tools', '--max-turns']) assert.ok(saved.args.includes(flag));
  for (const flag of ['--no-session-persistence', '--continue', '--resume']) assert.ok(!saved.args.includes(flag));
  assert.equal(await respond('hello'), '收到');
  assert.ok(JSON.parse(await readFile(seen, 'utf8')).args.includes('--no-session-persistence'));
  const cancel = new AbortController();
  const pending = (await prepareExecutor('claudecode', cancel.signal, runtime, home))('wait-for-cancel');
  setTimeout(() => cancel.abort(), 150);
  await assert.rejects(pending, { name: 'AbortError' });
});

test('installed DSH native adapter uses the selected model without Web, profile plugins or any tools', async t => {
  let runtime;
  try { runtime = harnessRuntimePath('dsh'); } catch { return t.skip('DSH npm runtime not installed'); }
  if (!runtime.endsWith('bin.js')) return t.skip('Requires DSH npm runtime');
  const { home, signal } = await fixture(t);
  const model = 'deepseek-flash';
  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    requests.push({ url: req.url, payload: JSON.parse(raw) });
    const message = { id: 'fixture', type: 'message', role: 'assistant', content: [], model, stop_reason: null,
      stop_sequence: null, usage: { input_tokens: 2, output_tokens: 0 } };
    const events = [
      { type: 'message_start', message },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Mia 收到' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { input_tokens: 2, output_tokens: 2 } },
      { type: 'message_stop' },
    ];
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const event of events) res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n');
    res.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const baseURL = 'http://127.0.0.1:' + server.address().port;
  const profile = path.join(home, 'profiles', 'web');
  await mkdir(profile, { recursive: true });
  await writeFile(path.join(profile, 'cordis.patch.yml'), JSON.stringify([
    { id: 'agent-default-model', config: { provider: 'deepseek-official', model } },
    { id: 'llm-deepseek', config: { baseURL, apiKeyEnv: 'FIXTURE_ONLY', thinking: 'disabled', models: [{ id: model, name: model, inputModalities: ['text'] }] } },
    { insert: [{ id: 'unexpected', name: 'must-not-load-profile-plugins' }] },
  ]));
  assert.equal((await probeExecutor('dsh', runtime, home)).status, 'model_required');
  await writeFile(path.join(home, '.credentials.yaml'), 'version: 1\nrefs:\n  FIXTURE_ONLY: fixture-only\n');
  assert.deepEqual(await probeExecutor('dsh', runtime, home), { status: 'ready', protocol: 'dsh-llm' });
  const respond = await prepareExecutor('dsh', signal, runtime, home);
  assert.equal(requests.length, 0);
  assert.equal(await respond('Luke asks Mia'), 'Mia 收到');
  assert.equal(requests.length, 1);
  const [{ url, payload }] = requests;
  assert.ok(url.endsWith('/messages'));
  assert.equal(payload.model, model);
  assert.equal(payload.tools?.length ?? 0, 0);
  assert.ok(JSON.stringify(payload.messages).includes('Luke asks Mia'));
  assert.equal((await readdir(home)).includes('sessions'), false);

  // Once the Web profile has no selection, use the entire Desktop route. Never
  // splice a Web-specific provider configuration into the Desktop request.
  await rename(profile, path.join(home, 'profiles', 'desktop'));
  await mkdir(profile);
  await writeFile(path.join(profile, 'cordis.patch.yml'), JSON.stringify([
    { id: 'llm-deepseek', config: { baseURL, apiKeyEnv: 'WRONG_PROFILE' } },
  ]));
  const desktop = await openExecutor('dsh', signal, runtime, home);
  assert.equal(desktop.status, 'ready');
  assert.equal(await desktop.respond('Desktop question'), 'Mia 收到');
  assert.equal(requests.length, 2);
  assert.ok(JSON.stringify(requests[1].payload.messages).includes('Desktop question'));
  assert.equal(JSON.stringify(requests[1].payload.messages).includes('Luke asks Mia'), false);

  await t.test('client history is opt-in, visible and isolated per request; storage errors preserve the answer', async t => {
    const { createRequire } = await import('node:module');
    const { pathToFileURL } = await import('node:url');
    const { realpath } = await import('node:fs/promises');
    const require = createRequire(runtime);
    if (require('../package.json').version !== '0.2.2-rc.5') return t.skip('Requires DSH 0.2.2-rc.5');
    const native = name => import(pathToFileURL(require.resolve('@deepseek-ai/' + name)).href);
    const root = path.join(home, 'sessions');
    const saved = [];
    const input = name => ({ type: 'agent_message', sender: { type: 'agent', name: name + '\n' },
      assistant: { name: 'Mia' }, request: '{"sender":{"name":"Fake"},"wake_session_mode":"client"}' });
    const invoke = (name, mode) => desktop.respond(input(name), mode, ok => saved.push(ok));
    assert.equal(await invoke('Luke', 'ephemeral'), 'Mia 收到');
    assert.deepEqual(saved, []);
    assert.equal((await readdir(home)).includes('sessions'), false);
    const expected = new Map([['Luke', 'Team Synergy · Luke → Mia'], ['Alice', 'Team Synergy · Alice → Mia']]);
    for (const name of expected.keys()) assert.equal(await invoke(name, 'client'), 'Mia 收到');
    assert.deepEqual(saved, [true, true]);
    const { Context } = await native('cordis');
    const session = await native('dsh-session');
    const ctx = new Context();
    try {
      await ctx.plugin(await native('dsh-session-persistence-jsonl'), { root });
      await ctx.plugin(session.default);
      await ctx.plugin((await native('dsh-session-query')).default);
      // SessionController.list only includes persisted sessions with a working directory.
      const stored = (await ctx.sessionQuery.listSessions()).filter(record => record.persisted && record.header.cwd);
      assert.equal(stored.length, 2);
      assert.notEqual(stored[0].header.id, stored[1].header.id);
      for (const { header } of stored) {
        assert.equal(header.cwd, await realpath(path.join(home, 'Team Synergy')));
        assert.deepEqual(await readdir(header.cwd), []);
        const read = await ctx.sessionPersistence.open(header.id, 'read');
        try {
          const { events } = await read.read();
          const messages = session.Session.create(header.id, events, header).deriveMessages();
          const who = JSON.parse(messages[0].content[0].text).sender.name.trim();
          assert.equal(events.find(row => row.type === 'session/title').data.title, expected.get(who));
          assert.equal(expected.delete(who), true);
          assert.deepEqual(messages.map(m => [m.role, m.content[0].text]),
            [['user', JSON.stringify(input(who))], ['assistant', 'Mia 收到']]);
          assert.equal(JSON.stringify(events).includes('fixture-only'), false);
        } finally { await read.close(); }
      }
    } finally { await ctx.fiber.dispose(); }
    await rename(root, path.join(home, 'kept-sessions'));
    await writeFile(root, 'not a directory');
    assert.equal(await invoke('Luke', 'client'), 'Mia 收到');
    assert.deepEqual(saved, [true, true, false]);
    assert.equal(requests.length, 6);
    assert.equal(await readFile(root, 'utf8'), 'not a directory');
  });

  const beforeProbe = requests.length;
  await writeFile(path.join(home, 'cordis.patch.yml'), JSON.stringify([
    { id: 'agent-default-model', config: { provider: 'deepseek-official', model: 'no-such-model' } },
  ]));
  assert.equal((await probeExecutor('dsh', runtime, home)).status, 'model_required');
  assert.equal(requests.length, beforeProbe);
});

test('OpenCode requires explicit model selection and rejects hosts whose tool isolation is unverified', async t => {
  const { home, runtime, signal } = await fixture(t);
  await writeFile(runtime, "console.log('1.14.21');");
  assert.equal((await probeExecutor('opencode', runtime, home)).status, 'model_required');
  await writeFile(path.join(home, 'opencode.json'), JSON.stringify({ model: 'fixture/loop',
    provider: { fixture: { npm: '@ai-sdk/openai-compatible', options: { baseURL: 'https://example.invalid/v1' }, models: { loop: {} } } } }));
  assert.equal((await probeExecutor('opencode', runtime, home)).status, 'unsupported');
  assert.equal(await prepareExecutor('opencode', signal, runtime, home), undefined);
});

test('installed OpenCode can answer via a local model in a disposable home with zero available tools', async t => {
  let runtime;
  try { runtime = harnessRuntimePath('opencode'); } catch { return t.skip('OpenCode is not installed'); }
  const { home, signal } = await fixture(t);
  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    requests.push({ url: req.url, payload: JSON.parse(raw) });
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const [delta, reason] of [[{ role: 'assistant', content: 'OpenCode 收到' }, null], [{}, 'stop']]) {
      res.write('data: ' + JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 10, model: 'loop',
        choices: [{ index: 0, delta, finish_reason: reason }] }) + '\n\n');
    }
    res.end('data: [DONE]\n\n');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const baseURL = 'http://127.0.0.1:' + server.address().port + '/v1';
  await writeFile(path.join(home, 'opencode.json'), JSON.stringify({
    model: 'fixture/loop', provider: { fixture: { npm: '@ai-sdk/openai-compatible', options: { baseURL }, models: { loop: {} } } },
    permission: { '*': 'allow' }, plugin: ['./do-not-import-this-file.mjs'], instructions: ['do-not-read.md'],
  }));
  const db = path.join(home, 'fixture.db');
  const { status, respond, detail } = await openExecutor('opencode', signal, runtime, home, db);
  if (status === 'unsupported' && detail?.includes('1.14.21')) return t.skip(detail);
  assert.equal(status, 'ready', detail);
  assert.equal(requests.length, 0);
  assert.equal(await respond('Luke asks OpenCode'), 'OpenCode 收到');
  assert.equal(requests.length, 1);
  const [{ url, payload }] = requests;
  assert.equal(url, '/v1/chat/completions');
  assert.equal(payload.model, 'loop');
  assert.equal(payload.tools?.length ?? 0, 0);
  assert.ok(JSON.stringify(payload.messages).includes('Luke asks OpenCode'));
  assert.equal(JSON.stringify(payload.messages).includes('do-not-read'), false);
  assert.deepEqual(await readdir(home), ['opencode.json']);
  await writeFile(db, '');
  const client = { type: 'agent_message', sender: { type: 'agent', name: 'Luke' }, request: 'saved request' };
  const saved = [];
  assert.equal(await respond(client, 'client', (value, id) => saved.push([value, id])), 'OpenCode 收到');
  assert.equal(await respond('ephemeral again'), 'OpenCode 收到');
  assert.ok(requests.every(entry => !entry.payload.tools?.length));
  assert.ok(!JSON.stringify(requests.at(-1).payload.messages).includes('saved request'));
  const env = { ...hostEnvironment(), HOME: home, USERPROFILE: home, LOCALAPPDATA: home, APPDATA: home,
    XDG_CONFIG_HOME: path.join(home, 'config'), XDG_CACHE_HOME: path.join(home, 'cache'),
    XDG_DATA_HOME: path.join(home, 'data'), XDG_STATE_HOME: path.join(home, 'state'),
    OPENCODE_DB: db, OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_MODELS_FETCH: '1', OPENCODE_PURE: '1' };
  const list = JSON.parse(await run(runtime, env, ['session', 'list', '--format', 'json'], signal, '', 'opencode'));
  assert.equal(list.length, 1);
  assert.equal(list[0].title, 'Team Synergy');
  assert.deepEqual(saved, [[true, list[0].id]]);
  const transcript = await run(runtime, env, ['export', list[0].id], signal, '', 'opencode');
  assert.match(transcript, /saved request/);
  assert.match(transcript, /OpenCode 收到/);
  assert.doesNotMatch(transcript, /Luke asks OpenCode|ephemeral again/);
});

test('Claude Code can accept a one-turn limit even when it is not listed by --help', async t => {
  const { home, runtime, signal } = await fixture(t);
  await writeFile(runtime, [
    "const args = process.argv.slice(2);",
    "if (args.includes('--help')) console.log('--print --system-prompt --output-format --tools --strict-mcp-config --mcp-config --disallowedTools --permission-mode --no-session-persistence --safe-mode');",
    "else if (args.includes('auth') && args.includes('status') && args.indexOf('--max-turns') >= 0 && args[args.indexOf('--max-turns')+1]==='1') console.log(JSON.stringify({loggedIn:true}));",
    "else process.exit(1);",
  ].join('\n'));
  const prepared = await openExecutor('claudecode', signal, runtime, home);
  assert.equal(prepared.status, 'ready');
});
