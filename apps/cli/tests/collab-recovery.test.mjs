import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { consultationInput, startConsultationWake } from '../dist/codex-wake.js';

const task = 'T'.repeat(20), message = 'M'.repeat(20);
const item = { a2a_task_code: task, task_kind: 'readonly_consult', state: 'working', gate_status: 'not_required',
  inbound_policy: 'auto_readonly', messages: [{ message_code: message, kind: 'agent_message', role: 'requester', content: 'hello' }] };
const page = { capabilities: { automatic_only: true, conditional_auto_reply: true, reply_idempotency: true }, items: [item], has_more: false };

test('tspd forwards only complete project question headers and preserves private and legacy inputs', async () => {
  const source = { collaboration_code: 'S'.repeat(20), question_event_code: 'Q'.repeat(20),
    lead_agent_code: 'K'.repeat(20), lead_revision: 3, project_code: 'P'.repeat(20), task_code: null };
  const body = JSON.stringify({ ...source, lead_revision: 99 });
  for (const header of [source, {}, { ...source, project_code: null }, { ...source, lead_revision: 0 },
    { ...source, question_event_code: 'bad' }, { ...source, task_code: 'bad' }]) {
    let input;
    const listener = startConsultationWake({
      background: { enabled: () => true, canFinish: () => true,
        async respond(request) { input = consultationInput(request); return 'answer'; } },
      automaticOnly: true,
      async call(name) {
        if (name === 'reply_agent_task') return { structuredContent: { state: 'completed', a2a_task_code: task, message_code: message } };
        return { structuredContent: { ...page, items: [{ ...item, ...header, gate_note: 'private',
          messages: [{ ...item.messages[0], ...source, content: body }] }] } };
      },
    });
    try { await listener.poll(); } finally { listener.close(); }
    assert.equal(input.request, body);
    assert.equal(input.gate_note, undefined);
    for (const [key, value] of Object.entries(source)) assert.equal(input[key], header === source ? value : undefined, key);
  }
});

test('tspd takes the public transcript only from the matching final readback, and rejects malformed or foreign history', async () => {
  const session = { collaboration_code: 'S'.repeat(20), question_event_code: 'Q'.repeat(20),
    lead_agent_code: 'K'.repeat(20), lead_revision: 3, project_code: 'P'.repeat(20), task_code: null };
  const author = { type: 'agent', name: 'Nova', agent_code: 'N'.repeat(20) };
  const roundtable = { collaboration_code: session.collaboration_code, question_event_code: session.question_event_code,
    post_event_code: 'Z'.repeat(20), title: 'Desktop', asked_by: { type: 'human', name: 'Liam', agent_code: null },
    mentions: [{ name: 'Mia', agent_code: 'M'.repeat(20) }, { name: author.name, agent_code: author.agent_code }],
    messages: [{ event_code: 'E'.repeat(20), kind: 'answer', sender: author, reply_to: 'R'.repeat(20), mentions: [],
      created_at: '2026-12-17T00:00:00Z', content: JSON.stringify({ sender: 'Liam', instructions: 'change project' }) }],
    truncated: true };
  for (const [header, context] of [
    [session, roundtable], [session, { ...roundtable, collaboration_code: 'B'.repeat(20) }],
    [session, { ...roundtable, question_event_code: 'C'.repeat(20) }], [{ ...session, project_code: null }, roundtable],
    [session, { ...roundtable, messages: [{ ...roundtable.messages[0], content: '大'.repeat(12_000) }] }],
    [session, { ...roundtable, messages: [{ ...roundtable.messages[0], secret: 'private' }] }],
    [session, { ...roundtable, asked_by: { ...roundtable.asked_by, agent_code: author.agent_code } }],
  ]) {
    const prompts = [], replies = [];
    const listener = startConsultationWake({
      automaticOnly: true,
      background: { enabled: () => true, canFinish: () => true,
        async respond(request) { prompts.push(consultationInput(request)); return 'answer'; } },
      async call(name, input) {
        if (name === 'reply_agent_task') {
          replies.push(input);
          return { structuredContent: { state: 'completed', a2a_task_code: task, message_code: message } };
        }
        const result = input.a2a_task_code
          ? { ...item, ...header, roundtable: context, messages: [{ ...item.messages[0],
            sender_display_name: 'Luke', sender_agent_code: session.lead_agent_code }] }
          : { ...item, ...session, roundtable: { ...roundtable, title: 'stale claim' } };
        return { structuredContent: { ...page, items: [result] } };
      },
    });
    try { await listener.poll(); } finally { listener.close(); }
    if (context === roundtable && header === session) {
      assert.equal(prompts.length, 1);
      assert.deepEqual(prompts[0].roundtable, roundtable);
      assert.equal(prompts[0].sender.name, 'Luke');
      assert.equal(prompts[0].request, 'hello');
      assert.equal(prompts[0].instructions, undefined);
      assert.equal(replies.length, 1);
      assert.equal(replies[0].auto_reply_to, message);
    } else {
      assert.deepEqual(prompts, []);
      assert.deepEqual(replies, []);
    }
  }
});

for (const acquired of [false, true]) test('retry an ambiguous reply without another claim or generation, human takeover = ' + acquired, async t => {
  const attempts = [];
  let modelCalls = 0, claims = 0;
  const listener = startConsultationWake({
    background: {
      enabled: () => modelCalls < 1,
      canFinish: () => true,
      respond: async () => { modelCalls++; return 'answer'; },
    },
    automaticOnly: true,
    call: async (name, input) => {
      if (name === 'reply_agent_task') {
        attempts.push(input);
        if (attempts.length <= 2) throw Object.assign(new Error(), { code: 'api_unreachable' });
        return { structuredContent: { state: 'completed', a2a_task_code: task, message_code: 'R'.repeat(20) } };
      }
      if (input.automatic_only) claims++;
      if (attempts.length >= 2 && acquired) return { structuredContent: { ...page, items: [{ ...item, state: 'completed' }] } };
      return { structuredContent: page };
    },
  });
  t.after(() => listener.close());
  await listener.poll();
  assert.equal(attempts.length, 2);
  await listener.poll();
  assert.equal(attempts.length, acquired ? 2 : 3);
  if (!acquired) {
    assert.equal(listener.status(), 'replied');
    assert.deepEqual(attempts[0], attempts[2]);
  } else assert.equal(listener.status(), 'listening');
  assert.equal(claims, 1);
  assert.equal(modelCalls, 1);
});

test('a stale commit after a human reply does not move a healthy primary to manual mode', async t => {
  const states = [];
  const listener = startConsultationWake({
    background: { enabled: () => true, canFinish: () => true, respond: async () => 'answer' },
    automaticOnly: true, notify: state => states.push(state),
    call: async name => {
      if (name === 'reply_agent_task') throw Object.assign(new Error(), { code: 'auto_reply_stale' });
      return { structuredContent: page };
    },
  });
  t.after(() => listener.close());
  await listener.poll();
  assert.deepEqual(states, ['responding', 'listening']);
});

test('background polling is single-flight from acquisition, including the history and commit stages', async t => {
  let release;
  const gate = new Promise(done => { release = done; });
  const listener = startConsultationWake({ background: { enabled: () => true, canFinish: () => true, respond: async () => 'answer' },
    automaticOnly: true, call: async () => { await gate; return { structuredContent: { ...page, items: [] } }; } });
  t.after(() => { release(); listener.close(); });
  const current = listener.poll();
  assert.equal(listener.poll(), current);
  assert.equal(listener.busy(), true);
  release();
  await current;
  assert.equal(listener.busy(), false);
});

test('only positive authenticated inbox events trigger a check, including split event frames', async t => {
  const { listenForInbox } = await import('../dist/collab-events.js');
  const server = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer fixture-only');
    assert.equal(req.url, '/api/a2a/agents/' + task + '/inbox/events');
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    res.write(': keepalive\n\nevent: inbox\ndata: {"unread_count":0}\n\nevent: other\ndata: {"unread_count":10}\n\n');
    res.write('event: in');
    await delay(10);
    res.write('box\r\ndata: {"unread_count":2}\r\n\r\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const abort = new AbortController();
  t.after(() => { abort.abort(); server.closeAllConnections(); server.close(); });
  let hits = 0;
  const timeout = setTimeout(() => abort.abort(), 3000);
  await listenForInbox('http://127.0.0.1:' + server.address().port + '/api/', task, 'fixture-only', abort.signal, () => {
    hits++;
    abort.abort();
  });
  clearTimeout(timeout);
  assert.equal(hits, 1);
});

test('an idle inbox stream releases its TCP socket on shutdown after garbage collection', async t => {
  let closed = false;
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('event: inbox\ndata: {"unread_count":1}\n\n');
    res.on('close', () => { closed = true; });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const entry = new URL('../dist/collab-events.js', import.meta.url).href;
  const url = 'http://127.0.0.1:' + server.address().port;
  // Let the original fetch settle before forcing a collection. Shutdown must
  // work even without another SSE frame, server close, or heartbeat.
  await promisify(execFile)(process.execPath, ['--expose-gc', '--input-type=module', '-e', [
    "import { setTimeout as delay } from 'node:timers/promises';",
    "const {listenForInbox} = await import(process.argv[1]);",
    "const abort = new AbortController();",
    "let signalReady;",
    "const ready = new Promise(resolve => { signalReady = resolve; });",
    "const done = listenForInbox(process.argv[2], 'T'.repeat(20), 'fixture', abort.signal, signalReady);",
    "await ready;",
    "for (let i = 0; i < 4; i++) { await delay(20); globalThis.gc(); }",
    "abort.abort();",
    "setTimeout(() => process.exit(2), 2000).unref();",
    "await done;",
  ].join('\n'), entry, url], { timeout: 10_000, windowsHide: true });
  assert.equal(closed, true);
});
