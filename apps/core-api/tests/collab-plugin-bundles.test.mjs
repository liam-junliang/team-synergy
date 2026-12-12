import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, verify } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { before, after, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { gunzipSync, inflateRawSync } from 'node:zlib';
import { inspectPluginArchive } from '../dist/plugin-archive-inspection.js';
import { readCollabPlugin } from '../dist/bundled-plugins.js';
import { buildCollabPlugins } from '../scripts/build-collab-plugins.mjs';

const plugin = 'team-synergy-collab';
const keys = generateKeyPairSync('ed25519');
const archives = new Map();
let directory;
let manifest;
let dsh;

function unzip(bytes) {
  const entries = new Map();
  for (let offset = 0; bytes.readUInt32LE(offset) === 0x04034b50;) {
    const start = offset + 30;
    const nameEnd = start + bytes.readUInt16LE(offset + 26);
    const body = nameEnd + bytes.readUInt16LE(offset + 28);
    const end = body + bytes.readUInt32LE(offset + 18);
    entries.set(bytes.toString('utf8', start, nameEnd), inflateRawSync(bytes.subarray(body, end)));
    offset = end;
  }
  return entries;
}

function untar(bytes) {
  const entries = new Map();
  const tar = gunzipSync(bytes);
  for (let offset = 0; tar[offset];) {
    const header = tar.subarray(offset, offset + 512);
    const field = (start, end) => header.toString('utf8', start, end).split('\0')[0];
    const name = [field(345, 500), field(0, 100)].filter(Boolean).join('/');
    const size = Number.parseInt(field(124, 136), 8);
    const start = offset + 512;
    entries.set(name, tar.subarray(start, start + size));
    offset = start + Math.ceil(size / 512) * 512;
  }
  return entries;
}

const json = (entries, name) => JSON.parse(entries.get(name));
const body = (entries, name) => entries.get(name).toString('utf8');

before(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'tsp-collab-bundles-'));
  manifest = await buildCollabPlugins(path.join(directory, 'first'), { signingKey: keys.privateKey });
  for (const artifact of manifest.artifacts) {
    const bytes = await readFile(path.join(directory, 'first', artifact.filename));
    const entries = artifact.host === 'dsh' ? untar(bytes) : unzip(bytes);
    archives.set(artifact.host, { bytes, entries });
    const extracted = path.join(directory, artifact.host);
    for (const [name, data] of entries) {
      const file = path.join(extracted, name);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, data);
    }
  }
  dsh = await import(pathToFileURL(path.join(directory, 'dsh/package/index.mjs')).href);
});

after(async () => { if (directory) await rm(directory, { recursive: true, force: true }); });

test('archives and signed release manifest rebuild byte for byte and pass the upload inspector', async () => {
  const second = path.join(directory, 'second');
  await buildCollabPlugins(second, { signingKey: keys.privateKey });
  const firstManifest = await readFile(path.join(directory, 'first/manifest.json'));
  assert.deepEqual(firstManifest, await readFile(path.join(second, 'manifest.json')));
  const { signature, ...signed } = JSON.parse(firstManifest);
  assert.equal(signature.algorithm, 'ed25519');
  const signedBytes = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');
  const signatureBytes = Buffer.from(signature.value, 'base64');
  assert.ok(verify(null, signedBytes(signed), keys.publicKey, signatureBytes));
  assert.equal(verify(null, signedBytes({ ...signed, version: '1.0.1' }), keys.publicKey, signatureBytes), false);
  assert.equal(signed.schema_version, 1);
  assert.equal(signed.plugin, plugin);
  assert.equal(signed.version, '1.0.0');
  assert.deepEqual(signed.artifacts.map(({ host }) => host), ['codex', 'claudecode', 'dsh']);
  for (const { host, format, filename, sha256, size_bytes: size, installation_instructions: install } of signed.artifacts) {
    const { bytes } = archives.get(host);
    assert.equal(filename, `${plugin}-${host}.${format}`);
    assert.deepEqual(bytes, await readFile(path.join(second, filename)));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), sha256);
    assert.equal(bytes.length, size);
    assert.match(install, /inbox/);
    assert.doesNotThrow(() => inspectPluginArchive(host, filename, bytes));
  }
});

test('distribution rejects missing archives, byte-count drift, same-size corruption, and invalid manifest targets', async () => {
  const output = path.join(directory, 'integrity');
  const release = await buildCollabPlugins(output, { signingKey: keys.privateKey });
  const bundleUrl = pathToFileURL(output + path.sep);
  assert.deepEqual((await readCollabPlugin(bundleUrl)).manifest, release);
  const artifact = release.artifacts[0];
  const filename = path.join(output, artifact.filename);
  const original = await readFile(filename);
  const invalid = () => assert.rejects(readCollabPlugin(bundleUrl), { code: 'plugin_bundle_unavailable' });
  await rm(filename);
  await invalid();
  await writeFile(filename, Buffer.from(original).fill(0, 0, 1));
  await invalid();
  await writeFile(filename, original);
  for (const replacement of [
    { ...artifact, size_bytes: artifact.size_bytes + 1 },
    { ...artifact, filename: '../manifest.json' },
    { ...artifact, format: 'tgz' },
    release.artifacts[1],
  ]) {
    await writeFile(path.join(output, 'manifest.json'), JSON.stringify({ ...release, artifacts: [replacement, ...release.artifacts.slice(1)] }));
    await invalid();
  }
});

test('native archives contain compatible manifests, restricted responders, hooks, and the shared skill', () => {
  for (const [host, { entries }] of archives) {
    const root = `${plugin}-${host}/`;
    const content = host === 'dsh' ? 'package/' : `${root}plugins/${plugin}/`;
    assert.match(body(entries, `${content}skills/${plugin}/SKILL.md`), /^---\nname: team-synergy-collab\nversion: 1\.0\.0\ndescription:/);
    assert.match(body(entries, `${content}skills/${plugin}/references/protocol-and-inbox.md`), /`Upstream Drift`|sourceCitation/);
    assert.match(body(entries, `${content}LICENSE`), /^MIT License/);
    if (host === 'dsh') {
      const pkg = json(entries, `${content}package.json`);
      assert.equal(pkg.name, `${plugin}-dsh`);
      assert.equal(pkg.version, manifest.version);
      assert.equal(pkg.type, 'module');
      assert.equal(pkg.main, 'index.mjs');
      assert.equal(pkg.engines.dsh, '>=0.2.2-rc.5 <0.3.0');
      assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml');
      const patch = body(entries, `${content}cordis.patch.yml`);
      for (const required of ['@deepseek-ai/dsh-mcp-client', 'streamable-http', '/api/mcp', 'team-synergy-collab-dsh']) {
        assert.ok(patch.includes(required));
      }
      continue;
    }
    const codex = host === 'codex';
    const market = json(entries, `${root}${codex ? '.agents/plugins' : '.claude-plugin'}/marketplace.json`);
    assert.equal(codex ? market.plugins[0].source.path : market.plugins[0].source, `./plugins/${plugin}`);
    const native = json(entries, `${content}${codex ? '.codex-plugin' : '.claude-plugin'}/plugin.json`);
    assert.equal(native.name, plugin);
    assert.equal(native.version, manifest.version);
    const { team_synergy_collab: mcp } = json(entries, `${content}.mcp.json`).mcpServers;
    assert.equal(mcp.type, codex ? 'streamable-http' : 'http');
    assert.equal(mcp.url, '${TSP_REMOTE_MCP_URL}');
    const { hooks } = json(entries, `${content}hooks/hooks.json`);
    assert.deepEqual(Object.keys(hooks), ['SessionStart', 'PostToolUse', 'Stop']);
    assert.equal(hooks.PostToolUse[0].hooks[0].async, codex ? true : undefined);
    assert.match(body(entries, `${content}commands/inbox.md`), /poll_agent_inbox[\s\S]+a2a-readonly-responder/);
    const agent = body(entries, `${content}agents/a2a-readonly-responder.md`);
    assert.match(agent, /reply_agent_task/);
    if (codex) {
      const profile = body(entries, `${content}agents/a2a-readonly-responder.toml`);
      assert.match(profile, /name = "a2a-readonly-responder"[\s\S]+shell_tool = false/);
    } else {
      const [, tools] = /^tools: \[(.*)\]$/m.exec(agent);
      assert.ok(tools.includes('mcp__plugin_team-synergy-collab_team_synergy_collab__reply_agent_task'));
      assert.doesNotMatch(tools, /Bash|Write|Edit|send_agent_message|\*/);
    }
  }
});

function consultation(taskId) {
  return { a2a_task_code: taskId, task_kind: 'readonly_consult', gate_status: 'not_required', state: 'submitted',
    messages: [{ kind: 'agent_message', content: 'What changed?' }] };
}

function writeDelegation(gateStatus) {
  return { a2a_task_code: 'write', task_kind: 'write_delegation', gate_status: gateStatus };
}

test('DSH auto_readonly replies in a fresh session and leaves writes for the user even after approval', async () => {
  const calls = [];
  const spawned = [];
  const notices = [];
  const main = Object.freeze({ transcript: Object.freeze(['Current coding turn']) });
  let gate = 'pending';
  let failReply = true;
  const runtime = new dsh.CollabDshRuntime({ inboundPolicy: 'auto_readonly',
    async callTool(name, args) {
      calls.push({ name, args });
      if (name === 'poll_agent_inbox') return { items: gate === 'pending'
        ? [writeDelegation(gate), consultation('read')] : [writeDelegation(gate)] };
      if (failReply) throw new Error('reply lost');
    },
    async spawnIsolatedReadonlySession(item) {
      const session = { transcript: [item.messages[0].content] };
      spawned.push(session);
      return { content: 'Contract r3. sourceCitation: spec-r3' };
    },
    notify: notice => notices.push(notice),
  });
  await assert.rejects(runtime.poll(), /reply lost/);
  failReply = false;
  gate = 'approved';
  assert.deepEqual(await runtime.inbox(), [{ id: 'write', taskId: 'write', kind: 'write_delegation', gate: 'approved' }]);
  assert.deepEqual(main.transcript, ['Current coding turn']);
  assert.deepEqual(spawned, [{ transcript: ['What changed?'] }]);
  assert.equal(notices.length, 2);
  assert.deepEqual(calls.filter(({ name }) => name === 'reply_agent_task').map(({ args }) => args),
    Array(2).fill({ a2a_task_code: 'read', content: 'Contract r3. sourceCitation: spec-r3' }));
});

test('DSH inbox_only queues consultations and writes for /inbox', async () => {
  const runtime = new dsh.CollabDshRuntime({ inboundPolicy: 'auto_readonly',
    async callTool(name) {
      assert.equal(name, 'poll_agent_inbox');
      return { inbound_policy: 'inbox_only', items: [consultation('queued'), writeDelegation('pending')] };
    },
    spawnIsolatedReadonlySession: () => assert.fail('inbox_only must never spawn'),
  });
  assert.deepEqual((await runtime.inbox()).map(({ taskId }) => taskId), ['queued', 'write']);
});

async function serve(t, handler) {
  const server = createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  return `http://127.0.0.1:${server.address().port}`;
}

async function rpc(request, response, handle) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const { id, params } = JSON.parse(Buffer.concat(chunks));
  const result = await handle(params.name, params.arguments, request);
  response.writeHead(200, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify({ jsonrpc: '2.0', id, result: { structuredContent: result } }));
}

test('DSH native lifecycle reconnects SSE, resumes the cursor and handles offline backlog once', { timeout: 10_000 }, async t => {
  const main = { transcript: ['Current coding turn'] };
  const replied = [];
  const pollCursors = [];
  const eventCursors = [];
  const registered = [];
  let disposals = 0;
  let offline = false;
  let command;
  let dispose;
  const origin = await serve(t, async (request, response) => {
    if (request.url === '/api/mcp') {
      await rpc(request, response, (name, args) => {
        if (name === 'reply_agent_task') {
          replied.push(args);
          return {};
        }
        pollCursors.push(args.cursor);
        if (!args.cursor) return { items: [consultation('first')], nextCursor: 'page-1' };
        if (offline && args.cursor === 'page-1') {
          return { items: [consultation('first'), consultation('offline'), writeDelegation('pending')], nextCursor: 'page-2' };
        }
        return { items: [] };
      });
      return;
    }
    eventCursors.push(request.headers['last-event-id']);
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write('id: event-1\r\ndata: {}\r\n\r\n');
    if (eventCursors.length === 1) {
      setTimeout(() => { offline = true; response.end(); }, 50);
    }
  });
  const old = process.env.TSP_REMOTE_MCP_TOKEN;
  process.env.TSP_REMOTE_MCP_TOKEN = 'fixture-token';
  t.after(() => {
    if (old === undefined) delete process.env.TSP_REMOTE_MCP_TOKEN;
    else process.env.TSP_REMOTE_MCP_TOKEN = old;
  });
  const runtime = await dsh.apply({
    agents: { async create(options) {
      assert.equal(options.seed, undefined);
      assert.equal(options.meta.parentSession, undefined);
      let event;
      const child = {
        session: {}, followup: message => assert.match(message.content[0].text, /What changed\?/),
        whenIdle() {
          event(child.session, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Revision r3' }] } } });
          event(child.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
        },
      };
      options.setup({
        tools: {
          restrict: ({ allow }) => assert.ok(allow.every(name => !/write|reply|send/.test(name))),
          guard: fn => assert.ok(fn({ agent: child, name: 'write_file' })),
        },
        on: (name, handler) => { assert.equal(name, 'session/event'); event = handler; },
      }, child);
      registered.push(options.sessionId);
      return { agent: child, async dispose() { disposals++; } };
    } },
    commands: { register: definition => { command = definition; } },
    skills: { async registerProvider(factory) { assert.equal((await factory().list())[0].name, plugin); } },
    logger: { info() {} },
    on: (event, handler) => { assert.equal(event, 'dispose'); dispose = handler; },
  }, { mcpUrl: `${origin}/api/mcp`, inboxSseUrl: `${origin}/inbox/stream`, inboundPolicy: 'confirm_write' });
  t.after(dispose);
  while (eventCursors.length < 2) await delay(20, undefined, { signal: t.signal });
  assert.deepEqual(eventCursors, [undefined, 'event-1']);
  assert.ok(pollCursors.includes('page-1'));
  assert.deepEqual(replied.map(({ a2a_task_code: taskId }) => taskId), ['first', 'offline']);
  assert.equal(new Set(registered).size, 2);
  assert.equal(disposals, 2);
  assert.deepEqual(main.transcript, ['Current coding turn']);
  assert.equal(command.name, 'inbox');
  assert.match((await command.handler({})).text, /write.*pending/);
  await runtime.stop();
});

test('turn hook reports a pending inbox without exposing message contents', async t => {
  const names = [];
  const origin = await serve(t, (request, response) => rpc(request, response, name => {
    names.push(name);
    return { unreadInboxCount: 1, content: 'private payload' };
  }));
  for (const [host, event] of [['claudecode', 'SessionStart'], ['codex', 'PostToolUse'], ['codex', 'Stop']]) {
    const file = path.join(directory, host, `${plugin}-${host}/plugins/${plugin}/hooks/inbox.mjs`);
    const child = spawn(process.execPath, [file], {
      env: { ...process.env, TSP_REMOTE_MCP_URL: `${origin}/api/mcp`, TSP_REMOTE_MCP_TOKEN: 'fixture-token' },
    });
    const closed = new Promise((resolve, reject) => { child.once('close', resolve); child.once('error', reject); });
    child.stdin.end(JSON.stringify({ hook_event_name: event }));
    const chunks = [];
    for await (const chunk of child.stdout) chunks.push(chunk);
    assert.equal(await closed, 0);
    const output = Buffer.concat(chunks).toString();
    assert.match(output, /inbox has pending items/);
    assert.doesNotMatch(output, /private payload/);
    assert.equal(Boolean(JSON.parse(output).systemMessage), event === 'Stop');
  }
  assert.deepEqual(names, Array(3).fill('get_connection_context'));
});
