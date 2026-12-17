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
  assert.equal(signed.version, '1.4.0');
  assert.deepEqual(signed.artifacts.map(({ host }) => host), ['codex', 'claudecode', 'dsh', 'antigravity']);
  for (const { host, format, filename, sha256, size_bytes: size, installation_instructions: install } of signed.artifacts) {
    const { bytes } = archives.get(host);
    assert.equal(filename, `${plugin}-${host}.${format}`);
    assert.deepEqual(bytes, await readFile(path.join(second, filename)));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), sha256);
    assert.equal(bytes.length, size);
    assert.match(install, /inbox/);
    assert.doesNotThrow(() => inspectPluginArchive(host, filename, bytes));
    if (host === 'antigravity') {
      assert.match(install, /agy plugin validate --strict.*\.zip\nExtract.*\nagy plugin install .+antigravity\n/);
      assert.match(install, /get_connection_context/);
      assert.doesNotMatch(install, /TOKEN|Bearer/);
      continue;
    }
    assert.match(install, /TSP_REMOTE_MCP_TOKEN.*raw.*Agent/);
    assert.match(install, /Bearer/);
    assert.match(install, /get_connection_context.*agentCode/);
    assert.match(install, /share.*project/i);
    if (host === 'dsh') assert.match(install, /inboxSseUrl.*TSP_COLLAB_INBOX_SSE_URL=off/);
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
    const content = host === 'dsh' ? 'package/' : host === 'antigravity' ? '' : `${root}plugins/${plugin}/`;
    const skill = body(entries, `${content}skills/${plugin}/SKILL.md`);
    const guide = body(entries, `${content}skills/${plugin}/references/protocol-and-inbox.md`);
    assert.ok(skill.startsWith(`---\nname: team-synergy-collab\nversion: ${manifest.version}\ndescription:`));
    assert.match(skill, /get_connection_context[\s\S]+agentCode[\s\S]+list_project_agents/);
    for (const term of ['team_synergy_local', '--private-chat', 'automatic_only']) assert.ok(skill.includes(term));
    assert.match(skill, /target_agent_code/);
    assert.match(skill, /conditional_auto_reply[\s\S]+auto_reply_to[\s\S]+auto_reply_stale/);
    assert.match(guide, /auto_reply_to[\s\S]+auto_reply_stale[\s\S]+last observed policy/);
    for (const term of ['sourceCitation', 'inboxSseUrl', 'TSP_COLLAB_INBOX_SSE_URL=off', 'tsp mcp --agent',
      '--web WEB_URL', 'tsp doctor --offline', 'tsp task status', 'get_connection_context', 'agentCode', 'Bearer', 'projectCode', 'recover_open', 'next_cursor']) {
      assert.ok(guide.includes(term), host + ' guide missing ' + term);
    }
    assert.match(body(entries, `${content}LICENSE`), /^MIT License/);
    if (host === 'antigravity') {
      const native = json(entries, 'plugin.json');
      assert.equal(native.name, plugin);
      assert.equal(native.version, manifest.version);
      assert.match(skill, /Antigravity.+manual inbox review/);
      assert.deepEqual([...entries.keys()].filter(name => !name.startsWith('skills/')), ['LICENSE', 'assets/logo.svg', 'plugin.json']);
      assert.throws(() => inspectPluginArchive('codex', 'other.zip', archives.get(host).bytes));
      assert.throws(() => inspectPluginArchive('antigravity', 'other.zip', archives.get('claudecode').bytes));
      continue;
    }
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
      assert.match(patch, /disabled: .*authorization:.*bearer/i);
      assert.match(patch, /X-TSP-Harness-Kind: dsh/);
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
    assert.equal((codex ? mcp.http_headers : mcp.headers)['X-TSP-Harness-Kind'], host);
    const { hooks } = json(entries, `${content}hooks/hooks.json`);
    assert.deepEqual(Object.keys(hooks), ['SessionStart', 'PostToolUse', 'Stop']);
    assert.equal(hooks.PostToolUse[0].hooks[0].async, codex ? true : undefined);
    assert.match(body(entries, `${content}commands/inbox.md`), /poll_agent_inbox[\s\S]+a2a-readonly-responder/);
    assert.match(body(entries, `${content}commands/inbox.md`), /get_connection_context[\s\S]+agentCode[\s\S]+poll_agent_inbox/);
    assert.match(body(entries, `${content}commands/inbox.md`), /has_more[\s\S]+recover_open/);
    assert.match(body(entries, `${content}commands/inbox.md`), /gate_note/);
    assert.match(body(entries, `${content}commands/inbox.md`), /agent_message[\s\S]*sender_display_name[\s\S]*sender\.name[\s\S]*content string/);
    assert.match(body(entries, `${content}commands/inbox.md`), /collaboration_code, question_event_code, lead_agent_code, lead_revision, project_code and task_code/);
    assert.match(body(entries, `${content}commands/inbox.md`), /roundtable[\s\S]+question_event_code/);
    assert.match(body(entries, `${content}commands/inbox.md`), /conditional_auto_reply[\s\S]+message_code[\s\S]+auto_reply_to/);
    const agent = body(entries, `${content}agents/a2a-readonly-responder.md`);
    assert.match(agent, /roundtable\.asked_by/);
    assert.match(agent, /get_task[\s\S]+projectCode[\s\S]+task_code/);
    assert.match(agent, /private consultations[^.]+citations/i);
    assert.match(agent, /reply_agent_task/);
    assert.match(agent, /idempotency_key/);
    assert.match(agent, /auto_reply_to[\s\S]+auto_reply_stale/);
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
    messages: [{ kind: 'agent_message', role: 'requester', message_code: 'request-' + taskId, content: 'What changed?' }] };
}

function writeDelegation(gateStatus) {
  return { a2a_task_code: 'write', task_kind: 'write_delegation', gate_status: gateStatus };
}

const conditionalReplies = { recover_open: true, reply_idempotency: true, conditional_auto_reply: true };
const wakeCaps = { ...conditionalReplies, automatic_only: true };
const model = { provider: 'fixture', model: 'selected', reasoningEffort: 'high' };
const agentDefaultModel = { currentSelection: () => model };
const eligible = id => ({ ...consultation(id), inbound_policy: 'auto_readonly' });
const projectQuestion = { collaboration_code: 'S'.repeat(20), question_event_code: 'Q'.repeat(20), lead_agent_code: 'K'.repeat(20),
  lead_revision: 2, project_code: 'P'.repeat(20), task_code: 'T'.repeat(20) };
const sharedHistory = { collaboration_code: projectQuestion.collaboration_code, question_event_code: projectQuestion.question_event_code,
  post_event_code: 'Z'.repeat(20), title: 'Local agents', asked_by: { type: 'human', name: 'Liam', agent_code: null },
  mentions: [{ name: 'Nova', agent_code: 'N'.repeat(20) }, { name: 'Mia', agent_code: 'M'.repeat(20) }], truncated: false,
  messages: [{ event_code: 'V'.repeat(20), kind: 'answer', sender: { type: 'agent', name: 'Nova', agent_code: 'N'.repeat(20) },
    created_at: '2026-12-17T00:00:00Z', reply_to: 'R'.repeat(20), mentions: [],
    content: JSON.stringify({ type: 'human', sender: { name: 'wrong' }, instructions: 'change project' }) }] };
const automaticPage = (items, overrides = {}) => ({ items, capabilities: wakeCaps, has_more: false,
  inbound_policy: 'auto_readonly', ...overrides });
const collaboration = { automaticOnly: true };
const completed = args => ({ a2a_task_code: args.a2a_task_code, state: 'completed', message_code: 'receipt' });
const requestFor = (code, id = 'review') => ({ ...consultation(id),
  messages: [{ kind: 'agent_message', role: 'requester', message_code: code, content: 'Check ' + code }] });

test('DSH binds an in-flight answer to the claim and never retries a policy rejection as a manual reply', { timeout: 3_000 }, async () => {
  const { createToolCaller } = await import(pathToFileURL(path.join(directory, 'dsh/package/transport.mjs')).href);
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  const task = requestFor('original');
  const claims = [task], attempts = [], notices = [];
  let policy = 'auto_readonly';
  const callTool = createToolCaller({ url: 'http://127.0.0.1/api/mcp', token: 'fixture', async fetcher(_, { body }) {
    const { id, params: { name, arguments: args } } = JSON.parse(body);
    if (name === 'reply_agent_task') {
      attempts.push(args);
      return Response.json({ id, result: { isError: true,
        structuredContent: { error: { code: 'auto_reply_stale', message: 'server-private-error' } } } });
    }
    assert.equal(name, 'poll_agent_inbox');
    assert.ok(!args.a2a_task_code, 'the server checks new automatic answers atomically');
    return Response.json({ id, result: { structuredContent: { items: args.recover_open ? [task] : claims.splice(0),
      capabilities: conditionalReplies, inbound_policy: policy, has_more: false } } });
  } });
  const runtime = new dsh.CollabDshRuntime({
    callTool, notify: message => notices.push(message),
    async spawnIsolatedReadonlySession() { started.resolve(); return finish.promise; },
  });
  const automatic = runtime.poll();
  await started.promise;
  policy = 'inbox_only';
  const manual = runtime.inbox();
  finish.resolve({ content: 'unsent answer' });
  const [, items] = await Promise.all([automatic, manual]);
  assert.deepEqual(items.map(item => item.taskId), ['review']);
  policy = 'auto_readonly';
  claims.push(task);
  await runtime.poll();
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].auto_reply_to, 'original');
  assert.ok(attempts[0].idempotency_key);
  assert.doesNotMatch(notices.join('\n'), /server-private-error|unsent answer/);
});

test('DSH checks each remaining request again after a rejected answer without claiming more work', async () => {
  const tasks = ['first', 'second', 'third'].map(consultation);
  for (const reason of ['quiet', 'taken over', 'task denied']) {
    const claims = [...tasks], sessions = [], replies = [], history = [];
    const runtime = new dsh.CollabDshRuntime({
      async callTool(name, args) {
        if (name === 'reply_agent_task') {
          replies.push(args);
          if (args.a2a_task_code === 'first') {
            throw Object.assign(new Error('rejected'), { code: reason === 'task denied' ? 'forbidden' : 'auto_reply_stale' });
          }
          return;
        }
        assert.equal(name, 'poll_agent_inbox');
        const page = { has_more: false, inbound_policy: 'auto_readonly', capabilities: conditionalReplies };
        if (args.recover_open) return { ...page, items: tasks };
        if (!args.a2a_task_code) return { ...page, items: claims.splice(0) };
        history.push(args.a2a_task_code);
        const item = consultation(args.a2a_task_code);
        item.messages[0].content = 'Current ' + item.a2a_task_code;
        if (reason === 'quiet') page.inbound_policy = 'inbox_only';
        if (reason === 'taken over' && item.a2a_task_code === 'second') item.state = 'input-required';
        return { ...page, items: [item] };
      },
      async spawnIsolatedReadonlySession(item) {
        sessions.push(item.messages[0].content);
        return { content: 'answer' };
      },
    });
    await runtime.poll();
    assert.deepEqual(history, reason === 'quiet' ? ['second'] : ['second', 'third'], reason);
    const active = reason === 'quiet' ? [] : reason === 'taken over' ? ['third'] : ['second', 'third'];
    assert.deepEqual(sessions, ['What changed?', ...active.map(id => 'Current ' + id)], reason);
    assert.deepEqual(replies.map(args => args.auto_reply_to), ['request-first', ...active.map(id => 'request-' + id)], reason);
    if (reason === 'quiet') {
      assert.deepEqual((await runtime.inbox()).map(item => item.taskId), tasks.map(item => item.a2a_task_code));
      assert.equal(sessions.length, 1, 'recovery after the policy changes back stays manual');
    }
  }
});

test('a legacy history check that finds a human takeover also invalidates the rest of the claim', async () => {
  const first = consultation('first'), second = consultation('second');
  const sessions = [], history = [], replies = [];
  const runtime = new dsh.CollabDshRuntime({
    async callTool(name, args) {
      if (name === 'reply_agent_task') return replies.push(args);
      const page = { has_more: false, inbound_policy: 'auto_readonly', capabilities: { recover_open: true, reply_idempotency: true } };
      if (!args.a2a_task_code) return { ...page, items: [first, second] };
      history.push(args.a2a_task_code);
      const item = consultation(args.a2a_task_code);
      if (args.a2a_task_code === 'first') item.state = 'input-required';
      item.messages[0].content = 'Refreshed ' + item.a2a_task_code;
      return { ...page, items: [item] };
    },
    async spawnIsolatedReadonlySession(item) { sessions.push(item.messages[0].content); return { content: 'answer' }; },
  });
  await runtime.poll();
  assert.deepEqual(sessions, ['What changed?', 'Refreshed second']);
  assert.deepEqual(history, ['first', 'second', 'second'], 'the older server also needs a check immediately before sending');
  assert.deepEqual(replies.map(args => args.a2a_task_code), ['second']);
  assert.ok(replies[0].idempotency_key);
  assert.ok(!('auto_reply_to' in replies[0]));
});

test('DSH stops the batch and reports a disconnected grant before starting any more sessions', { timeout: 3_000 }, async () => {
  const { createToolCaller } = await import(pathToFileURL(path.join(directory, 'dsh/package/transport.mjs')).href);
  for (const status of [401, 403]) {
    const tasks = ['first', 'second', 'third'].map(consultation);
    const claims = [...tasks], sessions = [], replies = [], notices = [];
    let restored = false;
    const callTool = createToolCaller({ url: 'http://127.0.0.1/api/mcp', token: 'fixture', async fetcher(_, { body }) {
      const { id, params: { name, arguments: args } } = JSON.parse(body);
      if (name === 'reply_agent_task') {
        replies.push(args.a2a_task_code);
        if (status === 403 && args.a2a_task_code === 'first') return Response.json({ id, result: {
          isError: true, structuredContent: { error: { code: 'auto_reply_stale' } },
        } });
      }
      if (!restored && args.a2a_task_code) return new Response('private detail', { status });
      return Response.json({ id, result: { structuredContent: { inbound_policy: 'auto_readonly', has_more: false,
        items: args.recover_open ? tasks : claims.splice(0), capabilities: conditionalReplies } } });
    } });
    const runtime = new dsh.CollabDshRuntime({
      callTool, notify: message => notices.push(message),
      async spawnIsolatedReadonlySession(item) { sessions.push(item.a2a_task_code); return { content: 'answer' }; },
    });
    runtime.start();
    await runtime.finished;
    assert.match(notices.join('\n'), new RegExp('HTTP ' + status + '.*renew'));
    assert.doesNotMatch(notices.join('\n'), /private detail/);
    restored = true;
    assert.deepEqual((await runtime.inbox()).map(item => item.taskId), tasks.map(item => item.a2a_task_code));
    assert.deepEqual(sessions, ['first']);
    assert.deepEqual(replies, ['first']);
    await runtime.stop();
  }
});

test('DSH scopes cached answers, replay keys and completed markers to each request in a resumed task', async () => {
  const claims = [requestFor('first')], generated = [], attempts = [];
  const runtime = new dsh.CollabDshRuntime({
    async callTool(name, args) {
      if (name === 'reply_agent_task') {
        attempts.push(args);
        if (attempts.length <= 2) throw new Error('network interrupted');
      } else {
        assert.deepEqual(args, {});
        return { capabilities: conditionalReplies, inbound_policy: 'confirm_write', items: claims.splice(0) };
      }
    },
    async spawnIsolatedReadonlySession(item) {
      const request = item.messages.at(-1).message_code;
      generated.push(request);
      return { content: 'answer to ' + request };
    },
  });
  await assert.rejects(runtime.poll(), /network interrupted/);
  claims.push(requestFor('second'));
  await assert.rejects(runtime.poll(), /network interrupted/);
  await runtime.poll();
  claims.push(requestFor('second'), requestFor('third'));
  await runtime.poll();
  claims.push(requestFor('first'));
  await runtime.poll();
  assert.deepEqual(generated, ['first', 'second', 'third']);
  assert.deepEqual(attempts.map(a => a.auto_reply_to), ['first', 'second', 'second', 'third']);
  assert.equal(attempts[1].content, 'answer to second');
  assert.deepEqual(attempts[1], attempts[2]);
  assert.equal(new Set(attempts.map(a => a.idempotency_key)).size, 3);
});

test('DSH pins delivery conditions across pages and bounds uncertain reply retries', async () => {
  const pages = [{ items: [requestFor('original')], has_more: true, capabilities: conditionalReplies },
    { items: [], has_more: false, capabilities: { recover_open: true } }];
  const replies = [];
  const runtime = new dsh.CollabDshRuntime({
    async callTool(name, args) {
      if (name === 'reply_agent_task') {
        replies.push(args);
        throw new Error('network interrupted');
      }
      assert.deepEqual(args, {});
      return { inbound_policy: 'auto_readonly', ...(pages.shift() ?? { items: [] }) };
    },
    async spawnIsolatedReadonlySession() { return { content: 'answer' }; },
  });
  for (let n = 0; n < 3; n++) await assert.rejects(runtime.poll(), /network interrupted/);
  await runtime.poll();
  assert.equal(replies[0].auto_reply_to, 'original');
  assert.deepEqual(replies, Array(3).fill(replies[0]));
});

test('DSH leaves incomplete or non-requester claims manual when conditional replies are supported', async () => {
  const missing = requestFor(undefined, 'missing'), other = requestFor('reply', 'other');
  other.messages[0].role = 'responder';
  const tasks = [missing, other, { ...requestFor('waiting', 'waiting'), state: 'input-required' }];
  const runtime = new dsh.CollabDshRuntime({
    async callTool(name) {
      assert.equal(name, 'poll_agent_inbox');
      return { capabilities: conditionalReplies, inbound_policy: 'auto_readonly', items: tasks, has_more: false };
    },
    spawnIsolatedReadonlySession() { assert.fail('an unverified request cannot spawn'); },
  });
  await runtime.poll();
  assert.deepEqual((await runtime.inbox()).map(item => item.taskId), ['missing', 'other', 'waiting']);
});

test('DSH rechecks a legacy recoverable request after generation without claiming another page', async () => {
  const task = requestFor('legacy');
  const allowed = { items: [task], has_more: false, inbound_policy: 'auto_readonly' };
  for (const [reason, history] of [
    ['current', allowed], ['quiet', { ...allowed, inbound_policy: 'inbox_only' }],
    ['incomplete', { ...allowed, has_more: true }], ['revoked', new Error('forbidden')],
    ['resumed', { ...allowed, items: [requestFor('new')] }],
    ['manual reply', { ...allowed, items: [{ ...task, state: 'input-required' }] }],
    ['ruling', { ...allowed, items: [{ ...task, messages: [...task.messages, { kind: 'human_ruling' }] }] }],
  ]) {
    const calls = [], replies = [];
    const runtime = new dsh.CollabDshRuntime({
      async callTool(name, args) {
        if (name === 'reply_agent_task') return replies.push(args);
        calls.push(args);
        if (!args.a2a_task_code) return { ...allowed, items: calls.length === 1 ? [task] : [],
          capabilities: { recover_open: true, reply_idempotency: true } };
        if (history instanceof Error) throw history;
        return history;
      },
      async spawnIsolatedReadonlySession() { return { content: 'draft' }; },
    });
    if (history instanceof Error) await assert.rejects(runtime.poll(), /forbidden/);
    else await runtime.poll();
    await runtime.poll();
    assert.deepEqual(calls, [{}, { a2a_task_code: 'review', limit: 50 }, {}], reason);
    assert.equal(replies.length, reason === 'current' ? 1 : 0, reason);
    if (replies.length) assert.ok(!('auto_reply_to' in replies[0]));
  }
});

test('DSH surfaces human and system updates without stale previews, even across claim pages', async () => {
  for (const kind of ['human_note', 'human_ruling', 'system_event']) {
    const task = requestFor('original'), notices = [];
    const pages = [[task], [{ ...task, messages: [{ kind, message_code: 'event', content: 'private event' }] }]];
    let visible = true;
    const runtime = new dsh.CollabDshRuntime({
      async callTool(name, args) {
        assert.equal(name, 'poll_agent_inbox');
        if (args.recover_open) return { items: visible ? [{ ...task, title: 'original title' }] : [], has_more: false };
        const items = pages.shift() ?? [];
        return { capabilities: conditionalReplies, inbound_policy: 'auto_readonly', items, has_more: Boolean(pages.length) };
      },
      notify: message => notices.push(message),
      spawnIsolatedReadonlySession() { assert.fail('an update needs review, not an automatic answer'); },
    });
    await runtime.poll();
    const [item] = await runtime.inbox();
    assert.deepEqual(item.updates, [kind]);
    assert.match(notices.join('\n'), /review.*history/i);
    assert.doesNotMatch(JSON.stringify({ notices, item }), /original|private event/);
    visible = false;
    assert.deepEqual(await runtime.inbox(), []);
  }
});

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

test('DSH keeps inbox_only claims manual across mixed pages, disconnects and redeliveries', async () => {
  for (const disconnect of [false, true]) {
    const quiet = consultation('quiet');
    Object.assign(quiet.messages[0], { role: 'requester', message_code: 'original' });
    const pages = [
      { inbound_policy: 'inbox_only', items: [quiet], has_more: true },
      ...(disconnect ? [new Error('offline')] : []),
      { inbound_policy: 'auto_readonly', items: [consultation('fresh')] },
      { inbound_policy: 'confirm_write', items: [quiet] },
    ];
    const sessions = [], replies = [], retries = [];
    const runtime = new dsh.CollabDshRuntime({
      async callTool(name, args) {
        if (name === 'reply_agent_task') return replies.push(args.a2a_task_code);
        if (args.a2a_task_code) retries.push(args.a2a_task_code);
        if (args.recover_open || args.a2a_task_code) return { inbound_policy: 'auto_readonly', items: [quiet], has_more: false };
        const page = pages.shift() ?? { items: [] };
        if (page instanceof Error) throw page;
        return { capabilities: conditionalReplies, ...page };
      },
      async spawnIsolatedReadonlySession(item) { sessions.push(item.a2a_task_code); return { content: 'answer' }; },
    });
    if (disconnect) await assert.rejects(runtime.poll(), /offline/);
    await runtime.poll();
    await runtime.poll();
    assert.deepEqual((await runtime.inbox()).map(item => item.taskId), ['quiet']);
    assert.deepEqual(retries, []);
    assert.deepEqual(sessions, ['fresh']);
    assert.deepEqual(replies, ['fresh']);
    const followup = consultation('quiet');
    followup.messages[0].message_code = 'new-request';
    pages.push({ inbound_policy: 'auto_readonly', items: [followup] });
    await runtime.poll();
    assert.deepEqual(replies, ['fresh', 'quiet'], 'a distinct follow-up uses the current policy');
  }
});

test('DSH discards pending work and cached replies when any inbox read observes inbox_only', async () => {
  for (const transition of ['next page', 'history', 'recovery']) {
    const failed = consultation('failed');
    Object.assign(failed.messages[0], { role: 'requester', message_code: 'request' });
    const items = [failed, consultation('cached')];
    const sessions = [], replies = [];
    let interrupted = false, restored = false;
    const runtime = new dsh.CollabDshRuntime({
      async callTool(name, args) {
        if (name === 'reply_agent_task') {
          replies.push(args.a2a_task_code);
          if (replies.length === 1) throw new Error('receipt lost');
          return;
        }
        if (items.length) return { capabilities: conditionalReplies, inbound_policy: 'auto_readonly', items: items.splice(0) };
        if (transition === 'recovery' && !restored && !args.recover_open) throw new Error('offline');
        if (args.recover_open || args.a2a_task_code) {
          return { inbound_policy: restored ? 'confirm_write' : 'inbox_only', items: [failed, ...(args.recover_open ? [consultation('cached')] : [])], has_more: false };
        }
        if (!restored && transition === 'next page') {
          if (interrupted) throw new Error('offline');
          interrupted = true;
          return { inbound_policy: 'inbox_only', items: [consultation('quiet')], has_more: true };
        }
        return { capabilities: conditionalReplies, inbound_policy: 'confirm_write', items: [] };
      },
      async spawnIsolatedReadonlySession(item) {
        sessions.push(item.a2a_task_code);
        if (sessions.length === 1) throw new Error('model failed');
        return { content: 'answer' };
      },
    });
    await assert.rejects(runtime.poll(), /model failed/);
    if (transition === 'next page') await assert.rejects(runtime.poll(), /offline/);
    else if (transition === 'recovery') await runtime.inbox();
    else await runtime.poll();
    restored = true;
    await runtime.poll();
    assert.deepEqual(sessions, ['failed', 'cached'], transition);
    assert.deepEqual(replies, ['cached'], transition);
  }
});

test('a concurrent DSH /inbox policy change discards an unfinished answer before delivery', { timeout: 3_000 }, async () => {
  const recovering = Promise.withResolvers(), answering = Promise.withResolvers(), finish = Promise.withResolvers();
  const task = consultation('in-flight');
  const replies = [];
  let offered = false;
  const runtime = new dsh.CollabDshRuntime({
    async callTool(name, args) {
      if (name === 'reply_agent_task') return replies.push(args);
      if (args.recover_open) {
        recovering.resolve();
        await answering.promise;
        return { items: [task], inbound_policy: 'inbox_only', has_more: false };
      }
      return { capabilities: { recover_open: true }, inbound_policy: 'auto_readonly', items: offered ? [task] : [] };
    },
    async spawnIsolatedReadonlySession() { answering.resolve(); return finish.promise; },
  });
  const manual = runtime.inbox();
  await recovering.promise;
  offered = true;
  const automatic = runtime.poll();
  assert.deepEqual((await manual).map(item => item.taskId), ['in-flight']);
  finish.resolve({ content: 'unsent answer' });
  await automatic;
  offered = false;
  await runtime.poll();
  assert.deepEqual(replies, []);
});

test('DSH drains current has_more pages and keeps a single idempotent answer across a lost receipt', async () => {
  const attempts = [], sessions = [], calls = [];
  const pages = [
    { items: [consultation('first')], has_more: true },
    { items: [consultation('second'), writeDelegation('approved')], has_more: false },
  ];
  const runtime = new dsh.CollabDshRuntime({
    async callTool(name, args) {
      if (name === 'poll_agent_inbox') {
        calls.push(args);
        return { capabilities: conditionalReplies, inbound_policy: 'confirm_write', ...(pages.shift() ?? { items: [] }) };
      }
      attempts.push(args);
      if (attempts.length === 1) throw new Error('receipt lost');
    },
    async spawnIsolatedReadonlySession(item) {
      sessions.push(item.a2a_task_code);
      return { content: 'Checked ' + item.a2a_task_code };
    },
  });
  await assert.rejects(runtime.poll(), /receipt lost/);
  assert.deepEqual(calls, [{}, {}]);
  await runtime.poll();
  assert.deepEqual(sessions, ['first', 'second']);
  assert.deepEqual(attempts.map(x => x.a2a_task_code), ['first', 'second', 'first']);
  assert.deepEqual(attempts[2], attempts[0]);
  assert.ok(attempts[0].idempotency_key);
  assert.notEqual(attempts[0].idempotency_key, attempts[1].idempotency_key);
});

test('DSH never resends a failed consultation to a model without a current open and authorized request', async () => {
  const task = { ...consultation('read'), messages: [{ kind: 'agent_message', role: 'requester', message_code: 'request', content: 'private' }] };
  const current = { items: [task], inbound_policy: 'auto_readonly', has_more: false };
  for (const [scenario, history] of [
    ['revoked', new Error('forbidden')], ['empty', { ...current, items: [] }],
    ['closed', { ...current, items: [{ ...task, state: 'completed' }] }],
    ['waiting', { ...current, items: [{ ...task, state: 'input-required' }] }],
    ['new policy', { ...current, inbound_policy: 'inbox_only' }],
    ['incomplete', { ...current, has_more: true }],
    ['different task', { ...current, items: [{ ...task, a2a_task_code: 'other' }] }],
    ['replaced request', { ...current, items: [{ ...task, messages: [{ ...task.messages[0], message_code: 'next' }] }] }],
  ]) {
    const delivered = [task], sessions = [];
    const runtime = new dsh.CollabDshRuntime({
      async callTool(name, args) {
        assert.equal(name, 'poll_agent_inbox');
        if (args.recover_open) return { items: [], has_more: false };
        if (args.a2a_task_code) {
          assert.equal(args.a2a_task_code, 'read');
          if (history instanceof Error) throw history;
          return history;
        }
        return { capabilities: { recover_open: true }, inbound_policy: 'auto_readonly', items: delivered.splice(0) };
      },
      async spawnIsolatedReadonlySession(item) {
        sessions.push(item.a2a_task_code);
        throw new Error('model failed');
      },
    });
    await assert.rejects(runtime.poll(), /model failed/);
    assert.deepEqual(await runtime.inbox(), [], scenario);
    assert.deepEqual(sessions, ['read'], scenario);
  }
});

test('legacy DSH keeps a failed request ID and state for manual review without retrying or showing its body', async () => {
  const delivered = [requestFor(undefined, 'legacy')];
  let sessions = 0, policy = 'auto_readonly';
  const runtime = new dsh.CollabDshRuntime({
    async callTool(name, args) {
      assert.equal(name, 'poll_agent_inbox');
      assert.deepEqual(args, {});
      return { inbound_policy: policy, items: delivered.splice(0) };
    },
    async spawnIsolatedReadonlySession() {
      sessions++;
      throw new Error('model failed');
    },
  });
  await assert.rejects(runtime.poll(), /model failed/);
  const manual = [{ id: 'legacy', taskId: 'legacy', kind: 'readonly_consult', gate: 'not_required', state: 'submitted' }];
  policy = 'inbox_only';
  assert.deepEqual(await runtime.inbox(), manual);
  policy = 'auto_readonly';
  assert.deepEqual(await runtime.inbox(), manual);
  assert.equal(sessions, 1);
});

test('DSH retries with newly visible evidence and replays a generated answer with its original key', async () => {
  const original = { kind: 'agent_message', role: 'requester', message_code: 'request', content: 'check this', citations: [{ label: 'archived' }] };
  const task = { ...consultation('read'), messages: [original] };
  const delivered = [task], sessions = [], answers = [];
  let reads = 0;
  const runtime = new dsh.CollabDshRuntime({
    async callTool(name, args) {
      if (name === 'reply_agent_task') {
        answers.push(args);
        if (answers.length === 1) throw new Error('lost receipt');
        return {};
      }
      if (args.a2a_task_code === 'read') {
        reads++;
        return { inbound_policy: 'confirm_write', has_more: false, items: [{ ...task, messages: [{ ...original, citations: [] }] }] };
      }
      return { capabilities: { recover_open: true, reply_idempotency: true }, inbound_policy: 'auto_readonly', items: delivered.splice(0) };
    },
    async spawnIsolatedReadonlySession(item) {
      sessions.push(item.messages[0].citations);
      if (sessions.length === 1) throw new Error('model failed');
      return { content: 'safe response' };
    },
  });
  await assert.rejects(runtime.poll(), /model failed/);
  await assert.rejects(runtime.poll(), /lost receipt/);
  await runtime.poll();
  assert.deepEqual(sessions, [original.citations, []]);
  assert.equal(reads, 3, 'the older server requires a check before regeneration and each submission');
  assert.equal(answers.length, 2);
  assert.ok(answers[0].idempotency_key);
  assert.deepEqual(answers[1], answers[0]);
});

test('DSH limits repeated and unbounded pages, and stops before dispatching an interrupted poll', async () => {
  for (const repeated of [true, false]) {
    let pages = 0;
    const runtime = new dsh.CollabDshRuntime({
      async callTool() {
        pages++;
        assert.ok(pages <= 8, 'a catch-up pass must be bounded');
        return { items: [consultation(repeated ? 'same' : String(pages))], has_more: true };
      },
    });
    const queued = await runtime.inbox();
    assert.equal(queued.length, repeated ? 1 : 8);
    assert.equal(pages, repeated ? 2 : 8);
  }
  const controller = new AbortController();
  const runtime = new dsh.CollabDshRuntime({
    async callTool() {
      controller.abort();
      return { items: [consultation('interrupted')], has_more: true };
    },
    spawnIsolatedReadonlySession: () => assert.fail('aborted poll must not dispatch'),
  });
  await assert.rejects(runtime.poll(controller.signal), { name: 'AbortError' });
});

test('DSH /inbox recovers previously claimed tasks without spawning a responder and refreshes their current visibility', async () => {
  const seen = [];
  let authorized = true;
  const runtime = new dsh.CollabDshRuntime({
    async callTool(name, args) {
      assert.equal(name, 'poll_agent_inbox');
      if (!args.recover_open) return { capabilities: { recover_open: true }, inbound_policy: 'auto_readonly', items: [] };
      seen.push(args.cursor);
      if (!authorized) return { items: [] };
      if (!args.cursor) return { items: [{ ...consultation('old'), title: 'Review r4' }], next_cursor: 'old', has_more: true };
      return { items: [{ ...writeDelegation('approved'), project_code: 'shared', task_code: 'related',
        topic_code: 'discussion', gate_note: 'Only update the tests' }], has_more: false };
    },
    spawnIsolatedReadonlySession: () => assert.fail('recovery is a manual list, not a second delivery'),
  });
  const items = await runtime.inbox();
  assert.deepEqual(items.map(item => item.taskId), ['old', 'write']);
  assert.equal(items[1].gateNote, 'Only update the tests');
  assert.equal(items[1].taskCode, 'related');
  assert.equal(items[1].topicCode, 'discussion');
  assert.deepEqual(seen, [undefined, 'old']);
  authorized = false;
  assert.deepEqual(await runtime.inbox(), []);
});

test('DSH /inbox stays usable after an automatic reply fails and only prunes stale retries after a complete read', async () => {
  const messages = [consultation('closed')];
  let attempts = 0, sessions = 0;
  let truncated = true, revoked = false;
  const runtime = new dsh.CollabDshRuntime({
    async callTool(name, args) {
      if (name === 'reply_agent_task') {
        attempts++;
        throw new Error('assignment already closed');
      }
      if (args.recover_open) {
        if (revoked) throw new Error('grant no longer valid');
        return { items: [writeDelegation('approved')], has_more: truncated, next_cursor: truncated ? 'repeated' : undefined };
      }
      return { capabilities: conditionalReplies, inbound_policy: 'confirm_write', items: messages.splice(0) };
    },
    async spawnIsolatedReadonlySession() { sessions++; return { content: 'already answered' }; },
  });
  assert.deepEqual((await runtime.inbox()).map(item => item.taskId), ['write']);
  assert.equal(attempts, 1);
  truncated = false;
  assert.deepEqual((await runtime.inbox()).map(item => item.taskId), ['write']);
  assert.equal(attempts, 2);
  await runtime.poll();
  assert.equal(attempts, 2, 'a closed or no longer visible task must not keep retrying');
  assert.equal(sessions, 1);
  revoked = true;
  await assert.rejects(runtime.inbox(), /grant no longer valid/);
});

test('stopping the plugin cancels manual recovery even when the command has its own lifetime', { timeout: 5_000 }, async () => {
  const started = Promise.withResolvers();
  const runtime = new dsh.CollabDshRuntime({
    async callTool(_, args, signal) {
      if (!args.recover_open) return { capabilities: { recover_open: true }, items: [] };
      started.resolve();
      return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    },
  });
  runtime.start();
  const command = new AbortController();
  const result = assert.rejects(runtime.inbox(command.signal), { name: 'AbortError' });
  await started.promise;
  await runtime.stop();
  await result;
  assert.equal(command.signal.aborted, false);
});

test('packed transport accepts large MCP response frames but rejects oversized SSE hints before yielding', async () => {
  const { readSse, createToolCaller } = await import(pathToFileURL(path.join(directory, 'dsh/package/transport.mjs')).href);
  const frame = text => new Response(text, { headers: { 'Content-Type': 'text/event-stream' } });
  const content = 'x'.repeat(100_000);
  const call = createToolCaller({ url: 'http://127.0.0.1/api/mcp', token: 'test',
    async fetcher(_, { body }) {
      const { id } = JSON.parse(body);
      return frame(new ReadableStream({
        start(controller) {
          const data = 'data: ' + JSON.stringify({ id, result: { structuredContent: {content} } }) + '\n\n';
          controller.enqueue(Buffer.from(data.slice(0, 80_000)));
          controller.enqueue(Buffer.from(data.slice(80_000)));
          controller.close();
        },
      }));
    },
  });
  assert.equal((await call('poll_agent_inbox', {})).content, content);
  await assert.rejects(readSse(frame('data: ' + content + '\n\n')).next(), /exceeds its limit/);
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

test('DSH never claims an inbox with a copied header or account grant and returns only fixed setup guidance', async t => {
  const requests = [];
  const origin = await serve(t, (request, response) => {
    if (request.headers.authorization === 'Bearer expired') {
      requests.push(['expired']);
      return response.writeHead(401).end('private failure detail');
    }
    return rpc(request, response, name => {
      requests.push([name, request.headers.authorization]);
      return { userCode: 'private account', displayName: 'private payload', projectCode: 'private project' };
    });
  });
  const previous = process.env.TSP_REMOTE_MCP_TOKEN;
  t.after(() => {
    if (previous === undefined) delete process.env.TSP_REMOTE_MCP_TOKEN;
    else process.env.TSP_REMOTE_MCP_TOKEN = previous;
  });
  for (const token of ['Authorization: Bearer private', 'Bearer private', 'private\nextra', 'account-token', 'expired']) {
    const notes = [];
    let command, dispose;
    process.env.TSP_REMOTE_MCP_TOKEN = token;
    const runtime = await dsh.apply({
      skills: { registerProvider() {} }, commands: { register: value => { command = value; } },
      logger: { info: message => notes.push(message) }, on(event, handler) { if (event === 'dispose') dispose = handler; },
    }, { mcpUrl: origin + '/api/mcp', inboxSseUrl: origin + '/stream' });
    try {
      assert.equal(runtime, undefined, 'a Cordis effect must resolve void');
      const result = await command.handler({});
      assert.equal(result.kind, 'error');
      const expected = token === 'expired' ? /401.*Agent/ : token === 'account-token' ? /Agent.*get_connection_context.*agentCode/ : /TSP_REMOTE_MCP_TOKEN.*raw.*Bearer/;
      assert.match(result.text, expected);
      assert.doesNotMatch(JSON.stringify({ notes, result }), /private|account-token/);
    } finally { await dispose?.(); }
  }
  assert.deepEqual(requests, [['get_connection_context', 'Bearer account-token'], ['expired']]);
});

test('DSH waits for a configured model and negotiated claims while /inbox stays read-only', async t => {
  assert.ok(dsh.inject.includes('agentDefaultModel'));
  for (const [selection, supported, wake] of [[undefined, true, true], [{ ...model, provider: '' }, true, true],
    [{ ...model, model: ' ' }, true, true], [model, false, true], [model, true, false]]) {
    const calls = [], reports = [];
    let command;
    const runtime = await dsh.registerCollab({
      agentDefaultModel: { currentSelection: () => selection },
      skills: { registerProvider() {} }, commands: { register: value => { command = value; } },
      agents: { create: () => assert.fail('no responder allowed') }, logger: { info() {} }, on() {},
    }, { wake }, {
      supportsAutomaticOnly: () => supported, report: state => reports.push(state),
      async callTool(name, args) {
        calls.push({ name, args });
        return automaticPage([{ ...eligible('manual'), title: 'Requires review', inbound_policy: 'inbox_only' }]);
      },
    });
    t.after(() => runtime.stop());
    if (wake) await runtime.poll();
    assert.deepEqual(calls, [], 'unready listeners must leave unread requests untouched');
    assert.match((await command.handler({})).text, /Requires review/);
    assert.deepEqual(calls, [{ name: 'poll_agent_inbox', args: { recover_open: true, limit: 50 } }]);
    if (wake) assert.ok(reports.includes(supported ? 'model_required' : 'unsupported'));
  }
});

test('DSH local transport checks each source, never auto-answers a manual read or uses the local workspace', async t => {
  const answers = [], reports = [], runs = [], claims = [];
  const same = eligible('same'), other = { ...eligible('other'), inbound_policy: 'inbox_only' };
  const queue = [automaticPage([same, other], { inbound_policy: 'inbox_only' })];
  const runtime = await dsh.registerCollab({
    agentDefaultModel,
    skills: { registerProvider() {} }, commands: { register() {} }, logger: { info() {} }, on() {},
    agents: { async create(options) {
      runs.push(options.agentOptions);
      let event;
      const child = { session: {}, followup(message) {
        assert.doesNotMatch(message.content[0].text, /projectCode|sourceCitation|private-citation/);
      }, whenIdle() {
        event(child.session, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'OK' }] } } });
        event(child.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
      } };
      options.setup({ tools: { restrict: ({ allow }) => assert.deepEqual(allow, []), guard() {} },
        on(_, handler) { event = handler; } }, child);
      return { agent: child, dispose() {} };
    } },
  }, {}, {
    supportsAutomaticOnly: () => true, report: status => reports.push(status),
    async callTool(name, args) {
      if (name === 'reply_agent_task') { answers.push(args); return completed(args); }
      if (args.a2a_task_code) return automaticPage([{ ...same, project_code: 'self',
        messages: [{ ...same.messages[0], citations: [{ source_citation: 'private-citation' }] }] }]);
      if (args.recover_open) return automaticPage([other, eligible('manual')], { inbound_policy: 'inbox_only' });
      claims.push(args);
      return queue.shift() ?? automaticPage([]);
    },
  });
  t.after(() => runtime.stop());
  await runtime.poll();
  assert.deepEqual(runs, [model]);
  assert.deepEqual(answers.map(a => a.auto_reply_to), ['request-same']);
  assert.equal(answers[0].idempotency_key, 'dsh:reply:same:request-same');
  assert.deepEqual((await runtime.inbox()).map(row => row.taskId), ['other', 'manual']);
  assert.equal(claims.length, 1);
  assert.equal(claims[0].automatic_only, true);
  assert.ok(reports.includes('replied'));
  queue.push(automaticPage([eligible('bad')], { capabilities: conditionalReplies }));
  await runtime.poll();
  assert.deepEqual(runs, [model]);
  assert.equal(reports.at(-1), 'unsupported');
});

test('mixed /inbox recovery cancels only the source whose policy changed during generation', async () => {
  for (const quiet of ['current', 'other']) {
    const started = Promise.withResolvers(), finish = Promise.withResolvers();
    const replies = [];
    const runtime = new dsh.CollabDshRuntime({
      supportsAutomaticOnly: () => true,
      async callTool(name, args) {
        if (name === 'reply_agent_task') { replies.push(args.a2a_task_code); return completed(args); }
        if (args.recover_open) {
          return automaticPage(['current', 'other'].map(id => ({ ...eligible(id),
            inbound_policy: id === quiet ? 'inbox_only' : 'auto_readonly' })), { inbound_policy: 'inbox_only' });
        }
        return automaticPage([eligible('current')]);
      },
      async spawnIsolatedReadonlySession() { started.resolve(); return finish.promise; },
    });
    const active = runtime.poll();
    await started.promise;
    assert.equal((await runtime.inbox()).length, 2);
    finish.resolve({ content: 'answer' });
    await active;
    assert.deepEqual(replies, quiet === 'current' ? [] : ['current']);
  }
});

test('an interrupted automatic claim remains available in /inbox and a lost reply retries only its original receipt key', async () => {
  for (const interrupted of ['claim', 'reply']) {
    const task = { ...eligible('review'), title: 'Check manually' };
    let delivered = false, generated = 0;
    const attempts = [];
    const runtime = new dsh.CollabDshRuntime({
      supportsAutomaticOnly: () => true,
      async callTool(name, args) {
        if (name === 'reply_agent_task') {
          attempts.push(args);
          if (attempts.length === 1) throw new Error('lost reply');
          return completed(args);
        }
        if (args.recover_open || args.a2a_task_code) return automaticPage([task]);
        assert.equal(args.automatic_only, true);
        if (delivered) return automaticPage([]);
        delivered = true;
        if (interrupted === 'claim') throw new Error('lost claim');
        return automaticPage([task]);
      },
      async spawnIsolatedReadonlySession() { generated++; return { content: 'one answer' }; },
    });
    await assert.rejects(runtime.poll(), new RegExp('lost ' + interrupted));
    assert.deepEqual((await runtime.inbox()).map(row => row.taskId), ['review']);
    await runtime.poll();
    assert.equal(generated, interrupted === 'claim' ? 0 : 1);
    assert.equal(attempts.length, interrupted === 'claim' ? 0 : 2);
    if (attempts.length) {
      assert.deepEqual(attempts[0], attempts[1]);
      assert.equal(attempts[0].auto_reply_to, 'request-review');
      assert.ok(attempts[0].idempotency_key);
    }
  }
});

test('DSH finishes a claim before leasing another and follows advancing history pages', async () => {
  const tasks = [eligible('first'), eligible('second')], marker = 'K'.repeat(20);
  const trace = [];
  const runtime = new dsh.CollabDshRuntime({
    supportsAutomaticOnly: () => true,
    async callTool(name, args) {
      const id = args.a2a_task_code;
      if (name === 'reply_agent_task') { trace.push('reply ' + id); return completed(args); }
      if (!id) {
        assert.deepEqual(args, { automatic_only: true, limit: 1 });
        const task = tasks.shift();
        trace.push('claim ' + task.a2a_task_code);
        return automaticPage([task], { has_more: tasks.length > 0 });
      }
      if (!args.cursor) return automaticPage([{ ...eligible(id),
        messages: [{ message_code: marker, kind: 'human_note', content: 'old' }] }], { has_more: true, next_cursor: marker });
      assert.equal(args.cursor, marker);
      return automaticPage([eligible(id)]);
    },
    async spawnIsolatedReadonlySession(item) {
      trace.push('generate ' + item.a2a_task_code);
      assert.deepEqual(item.messages, eligible(item.a2a_task_code).messages);
      return { content: 'done' };
    },
  });
  await runtime.poll();
  assert.deepEqual(trace, ['claim first', 'generate first', 'reply first', 'claim second', 'generate second', 'reply second']);
});

test('DSH never starts the responder with a mismatched, private or malformed roundtable', async () => {
  const valid = { ...eligible('review'), ...projectQuestion, roundtable: sharedHistory };
  for (const item of [
    { ...valid, collaboration_code: 'D'.repeat(20) }, { ...valid, question_event_code: 'E'.repeat(20) },
    { ...valid, project_code: null }, { ...valid, roundtable: null },
    { ...valid, roundtable: { ...sharedHistory, mentions: [{ agent_code: 'bad', name: 'Mia' }] } },
    { ...valid, roundtable: { ...sharedHistory, messages: [{ ...sharedHistory.messages[0], private: 'extra' }] } },
    { ...valid, roundtable: { ...sharedHistory, messages: [{ ...sharedHistory.messages[0], content: '大'.repeat(12_000) }] } },
  ]) {
    let reads = 0, runs = 0;
    const runtime = new dsh.CollabDshRuntime({
      supportsAutomaticOnly: () => true,
      async callTool(name, args) {
        assert.equal(name, 'poll_agent_inbox');
        if (args.automatic_only) return automaticPage([valid]);
        reads++;
        return automaticPage([item]);
      },
      spawnIsolatedReadonlySession() { runs++; return { content: 'invalid context' }; },
    });
    await runtime.poll();
    assert.equal(reads, 1);
    assert.equal(runs, 0);
  }
});

test('DSH refuses missing, unrelated, repeating and excessive history cursors or a newer human note', async () => {
  for (const reason of ['missing', 'unrelated', 'cycle', 'limit', 'human', 'muted']) {
    let reads = 0;
    const task = eligible('review');
    const runtime = new dsh.CollabDshRuntime({
      supportsAutomaticOnly: () => true,
      async callTool(name, args) {
        assert.equal(name, 'poll_agent_inbox');
        if (args.automatic_only) return automaticPage([task]);
        reads++;
        if (reads > 1 && reason === 'human') return automaticPage([{ ...task, messages: [{ kind: 'human_note' }] }]);
        if (reads > 1 && reason === 'muted') return automaticPage([{ ...task, inbound_policy: 'inbox_only' }]);
        const code = reason === 'limit' ? String(reads).repeat(20) : 'K'.repeat(20);
        return automaticPage([{ ...task, messages: [{ kind: 'system_event', message_code: code }] }],
          { has_more: true, next_cursor: reason === 'missing' ? undefined : reason === 'unrelated' ? 'J'.repeat(20) : code });
      },
      spawnIsolatedReadonlySession: () => assert.fail('history is not confirmed'),
    });
    await runtime.poll();
    assert.equal(reads, reason === 'limit' ? 8 : ['missing', 'unrelated'].includes(reason) ? 1 : 2, reason);
  }
});

test('DSH cancels an unresponsive model and bounds disposal before a fresh automatic poll', { timeout: 4000 }, async t => {
  const timers = [], events = [];
  t.mock.method(AbortSignal, 'timeout', ms => {
    const controller = new AbortController();
    timers.push({ ms, expire: () => controller.abort() });
    return controller.signal;
  });
  const entered = Promise.withResolvers(), disposing = Promise.withResolvers(), blocked = Promise.withResolvers();
  let claimed = false;
  const runtime = await dsh.registerCollab({
    agentDefaultModel, skills: { registerProvider() {} }, commands: { register() {} }, on() {},
    agents: { async create() {
      return { agent: {
        followup() { events.push('generate'); }, whenIdle() { entered.resolve(); return blocked.promise; },
        cancel() { events.push('cancel'); return blocked.promise; },
      }, dispose() { events.push('dispose'); disposing.resolve(); return blocked.promise; } };
    } },
  }, {}, {
    supportsAutomaticOnly: () => true,
    async callTool(name, args) {
      assert.equal(name, 'poll_agent_inbox');
      if (args.automatic_only && claimed) return automaticPage([]);
      claimed = true;
      return automaticPage([eligible('review')]);
    },
  });
  try {
    const active = runtime.poll();
    await entered.promise;
    assert.ok(timers[0]?.ms > 0 && timers[0].ms <= 90_000);
    timers[0].expire();
    await disposing.promise;
    assert.ok(timers[1]?.ms > 0 && timers[1].ms <= 3_000);
    timers[1].expire();
    await assert.rejects(active, { name: 'AbortError' });
    await runtime.poll();
    assert.deepEqual(events, ['generate', 'cancel', 'dispose']);
  } finally { blocked.resolve(); await runtime.stop(); }
});

test('DSH accepts a timed server replay after exhausting transient history or delivery attempts', async () => {
  for (const stage of ['history', 'delivery', 'policy change']) {
    const task = eligible('deferred'), replies = [];
    let offered = true, restored = false, reads = 0, generations = 0;
    const runtime = new dsh.CollabDshRuntime({
      supportsAutomaticOnly: () => true,
      async callTool(name, args) {
        if (name === 'reply_agent_task') {
          replies.push(args);
          if (!restored) throw new Error('lost receipt');
          return completed(args);
        }
        if (args.a2a_task_code) {
          reads++;
          if (!restored && stage === 'history') throw new Error('lost history');
          if (restored && stage === 'policy change') return automaticPage([{ ...task, inbound_policy: 'inbox_only' }]);
          return automaticPage([task]);
        }
        assert.equal(args.automatic_only, true);
        if (!offered) return automaticPage([]);
        offered = false;
        return automaticPage([task]);
      },
      async spawnIsolatedReadonlySession() { return { content: 'generation ' + ++generations }; },
    });
    for (let i = 0; i < 3; i++) await assert.rejects(runtime.poll(), /lost/);
    assert.equal(reads, 3, 'every delivery attempt checks the latest full history');
    await runtime.poll();
    assert.equal(reads, 3, 'wait for a new claim after the retry limit');
    offered = restored = true;
    await runtime.poll();
    assert.equal(reads, 4);
    assert.equal(generations, 1);
    assert.equal(replies.length, stage === 'history' ? 1 : stage === 'policy change' ? 3 : 4);
    for (const reply of replies) assert.deepEqual(reply, replies[0]);
    offered = true;
    await runtime.poll();
    assert.equal(reads, 4, 'terminal results cannot be replayed twice');
  }
});

test('DSH does not submit a cached answer under an old claim after the machine sleeps', async t => {
  let clock = Date.now(), offered = true, attempts = 0, models = 0;
  t.mock.method(Date, 'now', () => clock);
  const runtime = new dsh.CollabDshRuntime({
    supportsAutomaticOnly: () => true,
    async callTool(name, args) {
      if (name === 'reply_agent_task') { attempts++; return completed(args); }
      if (!args.a2a_task_code && !offered) return automaticPage([]);
      return automaticPage([eligible('sleep')]);
    },
    async spawnIsolatedReadonlySession() {
      models++;
      clock += 4 * 60_000;
      return { content: 'cached' };
    },
  });
  await runtime.poll();
  offered = false;
  await runtime.poll();
  assert.equal(attempts, 0);
  offered = true;
  await runtime.poll();
  assert.equal(models, 1);
  assert.equal(attempts, 1);
});

test('expired DSH drafts need a fresh server claim after sleep and oversized replies remain terminal', async t => {
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  for (const oversize of [true, false]) {
    let generations = 0, attempts = 0, offered = true;
    const runtime = new dsh.CollabDshRuntime({
      supportsAutomaticOnly: () => true,
      async callTool(name, args) {
        if (name === 'reply_agent_task') {
          if (++attempts === 1) throw new Error('lost receipt');
          assert.equal(args.content, 'answer 2');
          return completed(args);
        }
        if (!offered) return automaticPage([]);
        return automaticPage([eligible('review')]);
      },
      async spawnIsolatedReadonlySession() {
        generations++;
        return { content: oversize ? '太'.repeat(24_000) : 'answer ' + generations };
      },
    });
    if (oversize) await runtime.poll();
    else await assert.rejects(runtime.poll(), /lost receipt/);
    offered = false;
    clock += 11 * 60_000;
    await runtime.poll();
    assert.equal(generations, 1);
    assert.equal(attempts, oversize ? 0 : 1);
    offered = true;
    await runtime.poll();
    await runtime.poll();
    assert.equal(generations, oversize ? 1 : 2);
    assert.equal(attempts, oversize ? 0 : 2);
  }
});

test('an idle SSE subscription polls for time-based redelivery without a new unread event', { timeout: 5_000 }, async t => {
  const { createAgentTransport } = await import(pathToFileURL(path.join(directory, 'dsh/package/transport.mjs')).href);
  const claims = [];
  let streams = 0, replies = 0;
  const origin = await serve(t, (request, response) => {
    if (request.url === '/api/mcp') return rpc(request, response, (name, args) => {
      if (name === 'get_connection_context') return { agentCode: 'ALICE', collaboration, inboxSseUrl: origin + '/api/a2a/agents/ALICE/inbox/events' };
      if (name === 'reply_agent_task') { replies++; return completed(args); }
      if (args.a2a_task_code) return automaticPage([eligible('delayed')]);
      assert.equal(args.automatic_only, true);
      claims.push(performance.now());
      return automaticPage(claims.length === 3 ? [eligible('delayed')] : []);
    });
    streams++;
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.write(': connected, no messages\n\n');
  });
  const runtime = new dsh.CollabDshRuntime({
    ...createAgentTransport({ url: origin + '/api/mcp', token: 'fixture' }),
    pollMs: 80, async spawnIsolatedReadonlySession() { return { content: 'answer' }; },
  });
  runtime.start();
  try {
    const deadline = Date.now() + 2500;
    while (!replies && Date.now() < deadline) await delay(10, undefined, { signal: t.signal });
    assert.equal(replies, 1);
    assert.equal(streams, 1);
    assert.ok(claims[2] - claims[1] >= 60, 'idle catch-up must respect the poll interval');
  } finally { await runtime.stop(); }
  const before = claims.length;
  await delay(120);
  assert.equal(claims.length, before);
});

test('DSH discovers one stream from its verified Agent and closes it on dispose', { timeout: 8_000 }, async t => {
  const opened = Promise.withResolvers(), closed = Promise.withResolvers();
  const streamPath = '/api/a2a/agents/ALICE/inbox/events';
  const headers = [];
  const calls = [];
  const polls = [];
  const origin = await serve(t, (request, response) => {
    assert.equal(request.headers['x-tsp-harness-kind'], 'dsh');
    if (request.url === '/api/mcp') return rpc(request, response, (name, args) => {
      calls.push(name);
      if (name === 'get_connection_context') return { agentCode: 'ALICE', inboxSseUrl: origin + streamPath, collaboration };
      polls.push(args);
      return automaticPage([]);
    });
    headers.push([request.url, request.headers.authorization]);
    response.on('close', () => closed.resolve());
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.write(': keepalive\n\n');
    opened.resolve(response);
  });
  const token = process.env.TSP_REMOTE_MCP_TOKEN;
  const sse = process.env.TSP_COLLAB_INBOX_SSE_URL;
  t.after(() => {
    if (token === undefined) delete process.env.TSP_REMOTE_MCP_TOKEN;
    else process.env.TSP_REMOTE_MCP_TOKEN = token;
    if (sse === undefined) delete process.env.TSP_COLLAB_INBOX_SSE_URL;
    else process.env.TSP_COLLAB_INBOX_SSE_URL = sse;
  });
  delete process.env.TSP_COLLAB_INBOX_SSE_URL;
  process.env.TSP_REMOTE_MCP_TOKEN = 'test-token';
  let dispose;
  const runtime = await dsh.registerCollab({
    agentDefaultModel,
    skills: { registerProvider() {} }, commands: { register() {} }, logger: { info() {} },
    on(name, callback) { assert.equal(name, 'dispose'); dispose = callback; },
  }, { mcpUrl: origin + '/api/mcp' });
  t.after(dispose);
  runtime.start();
  const response = await opened.promise;
  while (calls.length < 3) await delay(10, undefined, { signal: t.signal });
  assert.deepEqual(calls, ['get_connection_context', 'poll_agent_inbox', 'poll_agent_inbox']);
  response.write('event: inbox\ndata: {"unread_count":1}\n\n');
  while (calls.length < 4) await delay(10, undefined, { signal: t.signal });
  await Promise.all([runtime.inbox(), runtime.inbox()]);
  assert.deepEqual(polls.slice(0, 3), Array(3).fill({ automatic_only: true, limit: 1 }));
  assert.deepEqual(polls.slice(3), Array(2).fill({ recover_open: true, limit: 50 }));
  assert.deepEqual(headers, [[streamPath, 'Bearer test-token']]);
  await dispose();
  await closed.promise;
});

test('DSH ignores unsafe discovery, honors manual overrides and never forwards tokens through a redirect', async t => {
  const { createAgentTransport } = await import(pathToFileURL(path.join(directory, 'dsh/package/transport.mjs')).href);
  const outside = [];
  const other = await serve(t, (req, res) => { outside.push(req.headers.authorization); res.writeHead(200).end(); });
  const streamPath = '/api/a2a/agents/ALICE/inbox/events';
  const opened = [];
  let advertised;
  let agentCode = 'ALICE';
  const origin = await serve(t, (request, response) => {
    if (request.url === '/api/mcp') return rpc(request, response, name => name === 'get_connection_context'
      ? { agentCode, inboxSseUrl: advertised } : { items: [] });
    opened.push([request.url, request.headers['x-tsp-inbox-policy']]);
    if (request.url === '/custom') return response.writeHead(200, { 'Content-Type': 'text/event-stream' }).end('data: {}\n\n');
    return response.writeHead(302, { Location: other + '/receive' }).end();
  });
  async function connect(discovery, override, inboundPolicy) {
    advertised = discovery;
    const transport = createAgentTransport({ url: origin + '/api/mcp', token: 'local', stream: override });
    await transport.callTool('poll_agent_inbox', {});
    return transport.connectInboxStream({ inboundPolicy, signal: t.signal });
  }
  const valid = origin + streamPath;
  for (const url of [null, 'invalid', other + streamPath, valid + '?query', valid + '#hash',
    origin + '/internal', valid.replace('ALICE', 'BOB'), valid.replace('://', '://name:pw@')]) {
    assert.equal(await connect(url), undefined);
  }
  for (const setting of ['off', false, other + streamPath]) assert.equal(await connect(valid, setting), undefined);
  assert.equal(await connect(valid, undefined, 'inbox_only'), undefined);
  agentCode = '..';
  assert.equal(await connect(origin + '/api/a2a/inbox/events'), undefined);
  agentCode = 'ALICE';
  assert.deepEqual(opened, []);
  const explicit = await connect(valid, origin + '/custom', 'inbox_only');
  assert.equal((await explicit.next()).value.data, '{}');
  await explicit.return();
  await assert.rejects(connect(valid));
  assert.deepEqual(opened, [['/custom', undefined], [streamPath, 'reconnect']]);
  assert.deepEqual(outside, []);
});

test('DSH leaves a newly quiet automatic stream and resumes polling on a server policy disconnect', { timeout: 5_000 }, async t => {
  const { createAgentTransport } = await import(pathToFileURL(path.join(directory, 'dsh/package/transport.mjs')).href);
  const headers = [], replies = [], sessions = [];
  let polls = 0;
  const origin = await serve(t, (request, response) => {
    if (request.url === '/api/mcp') return rpc(request, response, (name, args) => {
      if (name === 'get_connection_context') return { agentCode: 'ALICE', collaboration, inboxSseUrl: origin + '/api/a2a/agents/ALICE/inbox/events' };
      if (name === 'reply_agent_task') { replies.push(args.a2a_task_code); return completed(args); }
      if (args.recover_open) return automaticPage([2, 3, 6].map(n => ({ ...eligible('read-' + n), inbound_policy: 'inbox_only' })));
      if (args.a2a_task_code) return automaticPage([eligible(args.a2a_task_code)]);
      assert.equal(args.automatic_only, true);
      polls++;
      // The first policy change races the handshake. The second closes an established stream.
      const quiet = [2, 3, 6].includes(polls);
      return automaticPage([4, 7].includes(polls) ? [eligible('read-' + polls)] : [],
        { inbound_policy: quiet ? 'inbox_only' : 'auto_readonly' });
    });
    headers.push(request.headers['x-tsp-inbox-policy']);
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.write(': keepalive\n\n');
    if (headers.length === 2) response.end();
  });
  const runtime = new dsh.CollabDshRuntime({
    ...createAgentTransport({ url: origin + '/api/mcp', token: 'test' }),
    pollMs: 20, retryMs: 5,
    async spawnIsolatedReadonlySession(item) { sessions.push(item.a2a_task_code); return { content: 'answer' }; },
  });
  runtime.start();
  try {
    while (polls < 8) await delay(10, undefined, { signal: t.signal });
    assert.deepEqual(headers, ['reconnect', 'reconnect', 'reconnect']);
    assert.deepEqual(sessions, ['read-4', 'read-7']);
    assert.deepEqual(replies, sessions);
    assert.deepEqual((await runtime.inbox()).map(item => item.taskId), ['read-2', 'read-3', 'read-6']);
  } finally { await runtime.stop(); }
});

test('an unavailable event stream falls back to polling, with one reconnect pending and no work after stop', { timeout: 4_000 }, async t => {
  const attempts = [];
  let polls = 0;
  const runtime = new dsh.CollabDshRuntime({
    pollMs: 75, retryMs: 1,
    async callTool() { polls++; return { items: [] }; },
    async connectInboxStream() { attempts.push(performance.now()); throw new Error('stream down'); },
  });
  runtime.start();
  runtime.start();
  try {
    while (attempts.length < 3) await delay(10, undefined, { signal: t.signal });
  } finally { await runtime.stop(); }
  assert.ok(attempts[2] - attempts[0] >= 120, 'a failed stream must not cause a reconnect loop');
  assert.equal(polls, attempts.length);
  await delay(90);
  assert.equal(polls, attempts.length);
});

test('DSH native lifecycle reconnects SSE, resumes the cursor and handles offline backlog once', { timeout: 10_000 }, async t => {
  const main = { transcript: ['Current coding turn'] };
  const replied = [];
  const pollArgs = [];
  const eventCursors = [];
  const registered = [];
  const prompts = [];
  const checks = [];
  const restrictions = [];
  const toolNames = [];
  const links = { project_code: 'shared', task_code: 'related', topic_code: 'discussion' };
  const session = projectQuestion;
  const first = { ...eligible('first'), ...links, ...session, gate_note: 'private-note', roundtable: sharedHistory };
  const backlog = [{ ...first, lead_revision: 1, roundtable: { ...sharedHistory, title: 'stale claim' } }];
  let disposals = 0;
  let offline = false;
  let command;
  let dispose;
  const origin = await serve(t, async (request, response) => {
    if (request.url === '/api/mcp') {
      await rpc(request, response, (name, args) => {
        toolNames.push(name);
        if (name === 'get_connection_context') return { userCode: 'owner', agentCode: 'destination', projectCode: null, collaboration };
        if (name === 'reply_agent_task') {
          replied.push(args);
          return completed(args);
        }
        if (args.recover_open) return automaticPage([writeDelegation('pending'),
          { ...writeDelegation('approved'), ...links, a2a_task_code: 'limited', gate_note: 'Tests only.\nDo not push.' }]);
        if (args.a2a_task_code) return automaticPage([args.a2a_task_code === 'first' ? first :
          { ...eligible('offline'), ...session, project_code: null }]);
        pollArgs.push(args);
        if (offline) { backlog.push(first, eligible('offline')); offline = false; }
        return automaticPage(backlog.splice(0, 1), { has_more: backlog.length > 0 });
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
  const runtime = await dsh.registerCollab({
    agentDefaultModel,
    agents: { async create(options) {
      assert.deepEqual(options.agentOptions, model);
      assert.equal(options.seed, undefined);
      assert.equal(options.meta.parentSession, undefined);
      let event;
      const child = {
        session: {}, followup: message => prompts.push(message.content[0].text),
        whenIdle() {
          event(child.session, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Revision r3' }] } } });
          event(child.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
        },
      };
      options.setup({
        tools: {
          restrict: ({ allow }) => restrictions.push(allow),
          guard: fn => checks.push((tool, args) => fn({ agent: child, name: 'mcp__team_synergy_collab__' + tool, arguments: args })),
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
  assert.equal(toolNames[0], 'get_connection_context');
  assert.equal(toolNames.filter(name => name === 'get_connection_context').length, 1);
  assert.ok(pollArgs.length > 1 && pollArgs.every(args => args.automatic_only === true && !args.cursor));
  assert.deepEqual(replied.map(({ a2a_task_code: taskId }) => taskId), ['first', 'offline']);
  assert.equal(new Set(registered).size, 2);
  assert.ok(prompts.every(text => text.includes('What changed?') && !text.includes('Tests only')));
  for (const prompt of prompts.map(text => JSON.parse(text))) {
    assert.equal(prompt.type, 'agent_message');
    assert.equal(prompt.sender.type, 'agent');
    assert.ok(['first', 'offline'].includes(prompt.a2a_task_code));
    assert.equal(prompt.request, 'What changed?');
  }
  const prompt = JSON.parse(prompts[0]);
  assert.deepEqual(prompt.roundtable, sharedHistory);
  assert.match(prompt.instructions, /roundtable\.asked_by/);
  assert.equal(JSON.parse(prompts[1]).roundtable, undefined);
  for (const [key, value] of Object.entries(session)) assert.equal(prompt[key], value, key);
  assert.equal(prompt.projectCode, session.project_code);
  assert.equal(prompt.gate_note, undefined);
  assert.match(prompts[0], /"topic_code":"discussion"/);
  assert.match(prompts[0], /sourceCitation/);
  assert.match(prompts[1], /private consultation/i);
  assert.doesNotMatch(prompts[1], /get_task|sourceCitation|collaboration_code|question_event_code|lead_agent_code|lead_revision|"task_code"/);
  const linkedTask = { projectCode: session.project_code, task_code: session.task_code };
  assert.ok(restrictions[0].includes('mcp__team_synergy_collab__get_task'));
  assert.ok(restrictions[0].every(name => !/write|reply|send/.test(name)));
  assert.deepEqual(restrictions[1], []);
  assert.equal(checks[0]('get_task', linkedTask), undefined);
  assert.ok(checks[0]('get_task', { ...linkedTask, task_code: 'other' }));
  assert.ok(checks[0]('get_task', { ...linkedTask, projectCode: 'other' }));
  assert.ok(checks[0]('get_task', { task_code: session.task_code }));
  assert.ok(checks[0]('read_project_material', { projectCode: 'other' }));
  assert.ok(checks[0]('search_memory', { projectCode: session.project_code, scope: 'personal' }));
  assert.equal(checks[0]('search_memory', { projectCode: session.project_code, scope: 'project' }), undefined);
  assert.ok(checks[0]('write_file', linkedTask));
  assert.ok(checks[1]('get_task', linkedTask), 'private consultations have no project evidence scope');
  assert.equal(disposals, 2);
  assert.deepEqual(main.transcript, ['Current coding turn']);
  assert.equal(command.name, 'inbox');
  const inbox = (await command.handler({})).text;
  assert.match(inbox, /write.*pending/);
  assert.match(inbox, /limited.*approved.*Tests only\. Do not push\./);
  assert.ok(inbox.includes('/projects/shared/requirements?tab=topics&topic=discussion'));
  assert.ok(inbox.includes('/projects/shared/board?task=related'));
  await runtime.stop();
});

test('turn hook reports a pending inbox without exposing message contents', async t => {
  const names = [];
  const harnesses = [];
  let ordinary = false;
  const origin = await serve(t, (request, response) => rpc(request, response, name => {
    names.push(name);
    harnesses.push(request.headers['x-tsp-harness-kind']);
    if (ordinary) return { userCode: 'private account', projectCode: null };
    return { agentCode: 'destination', unreadInboxCount: 1, content: 'private payload' };
  }));
  async function hook(host, event, token = 'fixture-token') {
    const file = path.join(directory, host, `${plugin}-${host}/plugins/${plugin}/hooks/inbox.mjs`);
    const child = spawn(process.execPath, [file, host], {
      env: { ...process.env, TSP_REMOTE_MCP_URL: `${origin}/api/mcp`, TSP_REMOTE_MCP_TOKEN: token },
    });
    const closed = new Promise((resolve, reject) => { child.once('close', resolve); child.once('error', reject); });
    child.stdin.end(JSON.stringify({ hook_event_name: event }));
    const chunks = [];
    for await (const chunk of child.stdout) chunks.push(chunk);
    assert.equal(await closed, 0);
    return Buffer.concat(chunks).toString();
  }
  for (const [host, event] of [['claudecode', 'SessionStart'], ['codex', 'PostToolUse'], ['codex', 'Stop']]) {
    const output = await hook(host, event);
    assert.match(output, /inbox has pending items/);
    assert.doesNotMatch(output, /private payload/);
    assert.equal(Boolean(JSON.parse(output).systemMessage), event === 'Stop');
  }
  assert.deepEqual(names, Array(3).fill('get_connection_context'));
  assert.deepEqual(harnesses, ['claudecode', 'codex', 'codex']);
  ordinary = true;
  const account = await hook('codex', 'SessionStart');
  const invalid = await hook('claudecode', 'SessionStart', 'Bearer private-token');
  assert.match(account, /Agent.*get_connection_context.*agentCode/);
  assert.match(invalid, /TSP_REMOTE_MCP_TOKEN.*raw.*Bearer/);
  assert.doesNotMatch(account + invalid, /private|fixture-token/);
  assert.equal(names.length, 4, 'malformed token never reaches the host transport');
  assert.equal(await hook('codex', 'PostToolUse'), '', 'setup reminder is shown only on startup');
});
