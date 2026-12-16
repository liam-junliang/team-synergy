import assert from 'node:assert/strict';
import { appendFileSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const root = path.dirname(fileURLToPath(import.meta.url));
const log = (data) => appendFileSync(path.join(root, 'acp.ndjson'), JSON.stringify(data) + '\n');
assert.equal(args[0], 'acp');
if (args.includes('--help')) {
  // agy 1.5.24 writes the help text to stderr.
  console.error('--stdio --agent --gemini-dir --app-data-dir --include-default-customizations --sandbox');
  process.exit(0);
}
const option = name => args[args.indexOf(name) + 1];
for (const flag of ['--stdio', '--agent', '--gemini-dir', '--include-default-customizations=false', '--sandbox']) {
  assert.ok(args.includes(flag));
}
assert.doesNotMatch(JSON.stringify([args, process.env]), /private-question|--dangerously-skip-permissions|fixture-tsp-secret|Bearer scoped/);
assert.ok(!process.env.TSP_HOME && !process.env.TSP_DEVICE_TOKEN && !process.env.GEMINI_API_KEY);
const definition = readFileSync(path.join('.agents', 'agents', option('--agent') + '.md'), 'utf8');
assert.match(definition, /excludeDefaultComponents: true/);
assert.match(definition, /tools: \[\]/);
assert.match(definition, /quoted data/);
const profile = path.resolve(homedir(), option('--gemini-dir'));
const client = args.includes('--app-data-dir');
if (client) assert.equal(path.resolve(profile, option('--app-data-dir')), path.join(homedir(), '.gemini', 'antigravity-cli'));
const sessionId = 'ec19545b-0b2e-4fb7-bea3-73dabc8bc421';
let slowShutdown = false;
const send = data => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...data }) + '\n');
const update = (sessionUpdate, text, id = sessionId) => send({ method: 'session/update',
  params: { sessionId: id, update: { sessionUpdate, content: { type: 'text', text } } } });
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  if (!method) { log({ permission: result?.outcome?.outcome }); continue; }
  log({ method, client, cwd: process.cwd(), profile });
  if (method === 'initialize') {
    assert.equal(params.protocolVersion, 1);
    assert.deepEqual(params.clientCapabilities, {});
    send({ id, result: { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: '1.5.24' } } });
  } else if (method === 'session/new') {
    assert.equal(params.cwd, process.cwd());
    assert.deepEqual(params.mcpServers, []);
    send({ id, result: { sessionId, models: { currentModelId: 'fixture' } } });
  } else if (method === 'session/prompt') {
    assert.equal(params.sessionId, sessionId);
    assert.equal(params.prompt.length, 1);
    const input = params.prompt[0].text;
    assert.doesNotMatch(input, /\/goal/);
    const request = JSON.parse(input);
    log({ request });
    const question = request.request ?? request.consultation;
    slowShutdown = question === 'slow-exit';
    if (question === 'permission') {
      send({ id: 44, method: 'session/request_permission', params: { sessionId, options: [{ kind: 'allow_once', optionId: 'yes' }] } });
      continue;
    }
    if (question === 'hang') continue;
    if (question === 'transport') { send({ id, error: { code: -32603, message: 'sensitive-error' } }); continue; }
    if (question === 'malformed') process.stdout.write('not-json\n');
    if (question === 'tool') update('tool_call', 'read');
    if (question === 'tool-update') update('tool_call_update', 'read');
    if (question === 'flood') { process.stdout.write('x'.repeat(2 * 1024 * 1024)); continue; }
    if (question === 'wrong-id') send({ id: 888, result: { stopReason: 'end_turn' } });
    update('agent_thought_chunk', 'private');
    update('agent_message_chunk', 'other session', '8e6903ea-a1f0-4404-8a32-1884cb5c37fc');
    if (question === 'error-text') update('agent_message_chunk', 'RESOURCE_EXHAUSTED (code 429): usage limit');
    else if (question !== 'empty') {
      update('agent_message_chunk', '{"reply":"Nova ');
      update('agent_message_chunk', question === 'oversize' ? 'x'.repeat(65537) + '"}' : '收到"}');
    }
    send({ id, result: { stopReason: question === 'partial' ? 'max_tokens' : 'end_turn' } });
  } else if (method === 'session/cancel') break;
  else assert.fail(method);
}
if (slowShutdown) await delay(1800);
