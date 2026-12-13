// Opt-in only. Build the API first, then run from the repository root:
// node scripts/run-tests.mjs -- node apps/core-api/tests/concurrency-benchmark.mjs [--levels=1,8,32] [--samples=128] [--cases=sse-shared,sse-distinct]
// Longer soak (about 110 s): --levels=128 --cases=mixed-http,sse-mixed
// To change the fixture explicitly: --agents=512 --levels=512 --cases=sse-distinct,sse-mixed
// Ten-minute mixed run: --agents=512 --levels=512 --cases=sse-mixed --mixed-seconds=600
// For retained memory, pass --expose-gc to the benchmark Node process. Compare these runs separately.
import { fork } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { get } from 'node:http';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const defaults = ['pending-count', 'pending-threads', 'delivery-brief', 'search_tools', 'list_projects', 'sse-shared', 'sse-distinct'];
const cases = [...defaults, 'mixed-http', 'sse-mixed'];
const host = '127.0.0.1', timeoutMs = 10_000, idleMs = 6500, releaseMs = 3200, records = 16;
const groups = 4;
const osEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(SystemRoot|WINDIR|TMP|TEMP|TMPDIR)$/i.test(key)));
const range = (n, fn) => Array.from({ length: n }, (_, i) => fn(i));
const round = n => Math.round(n * 100) / 100;
const percentile = (sorted, p) => sorted.length ? round(sorted[Math.ceil(sorted.length * p) - 1]) : null;
const hash = token => createHash('sha256').update(token).digest('hex');
// The server and load generator share a host, but performance.now() starts separately in each process.
const timestamp = () => performance.timeOrigin + performance.now();

// Keep the original notification and heartbeat interval at the end of a longer run.
export function mixedProfile(value = '52') {
  const seconds = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(seconds) || seconds < 52 || seconds > 1800) throw Error();
  const durationMs = seconds * 1000;
  return { durationMs, unreadDelayMs: durationMs - 47_000, replyTimeoutMs: Math.max(120_000, durationMs + 60_000) };
}

async function seed(db, mixed, maxClients) {
  const groupSize = maxClients / groups;
  const { schema: s } = await import('@team-synergy/persistence');
  const { createRemoteMcpGrant } = await import('../dist/remote-mcp-authorization.js');
  const { insertTeam, insertProject, insertFeature } = await import('./test-db.mjs');
  const created_at = new Date().toISOString();
  const users = await db.insert(s.users).values(range(maxClients + 1, i => ({
    account: 'bench.' + i, display_name: 'bench' + i, created_at,
  }))).returning();
  const members = users.map((user, i) => ({ principal_id: user.id, display_name: user.display_name, role: i ? 'member' : 'owner', created_at }));
  const keys = users.map(() => 'tsp_agent_' + randomBytes(32).toString('hex'));
  const agents = await db.insert(s.registeredAgents).values(users.map((user, i) => ({
    principal_id: user.id, handle: '@' + user.display_name, handle_key: user.display_name, display_name: user.display_name,
    inbound_token_hash: hash(keys[i]), last_heartbeat_at: new Date(),
  }))).returning();
  // Keep project size and available identities constant even when only one load level is selected.
  const projects = [];
  for (let i = 0; i < groups; i++) {
    const name = 'Benchmark ' + i, team = await insertTeam(db, { name, created_at });
    const project = await insertProject(db, { team_id: team.id, name, member_policy: 'private', created_at });
    projects.push(project);
    const group = rows => [rows[0], ...rows.slice(1 + i * groupSize, 1 + (i + 1) * groupSize)];
    await db.insert(s.teamMembers).values(group(members).map(row => ({ ...row, team_id: team.id })));
    await db.insert(s.members).values(group(members).map(row => ({ ...row, project_id: project.id })));
    await db.insert(s.projectAgentBindings).values(group(agents).map(a => ({ project_id: project.id, agent_id: a.id, created_by: a.principal_id })));
  }
  const [project] = projects;
  const [sender, member] = users, token = randomUUID();
  await db.insert(s.devices).values({ principal_id: member.id, credential_hash: hash(token), device_name: 'Benchmark', created_at });
  const grant = await db.transaction(tx => createRemoteMcpGrant(tx, { principalId: member.id, projectId: null, projectCode: null,
    name: 'Benchmark', allowTaskWrite: false, allowPersonalMemory: false, allowWorkspaceWrite: false }));
  const feature = await insertFeature(db, { project_id: project.id, title: 'Feature', status: 'active', created_at });
  const tasks = await db.insert(s.tasks).values(range(records, i => ({
    feature_id: feature.id, title: 'Task ' + i, profile: 'builder', source: 'ad-hoc', status: 'assigned',
    assignee_principal_id: member.id, base_snapshot: 5, acceptance: 'Complete', created_at,
  }))).returning();
  const threads = await db.insert(s.a2aThreads).values(tasks.map(task => ({
    a2a_context_id: randomUUID(), visibility: 'public', owner_principal_id: sender.id, project_id: project.id,
    task_id: task.id, title: task.title, base_snapshot: 5,
  }))).returning();
  const pending = await db.insert(s.a2aTasks).values(threads.map(thread => ({
    a2a_task_id: randomUUID(), thread_id: thread.id, requester_principal_id: sender.id, requester_agent_id: agents[0].id,
    target_principal_id: member.id, target_agent_id: agents[1].id, task_kind: 'write_delegation', gate_status: 'pending',
    a2a_state: 'submitted', unread_by_target: false,
  }))).returning();
  await db.insert(s.a2aMessages).values(pending.map(task => ({ a2a_task_id: task.id, thread_id: task.thread_id,
    kind: 'agent_message', sender_principal_id: sender.id, sender_agent_id: agents[0].id, sender_profile: 'builder', content: 'Review specification' })));
  const fixture = { token, mcp: grant.token, projectCode: project.code, agents: agents.map((a, i) => ({ code: a.code, token: keys[i] })).slice(1) };
  if (!mixed) return { fixture };

  // The mixed case alternates device-derived sessions and inbound keys. Each eighth pair gets a
  // synthetic unread consultation. Use separate rows so the 16 approval requests stay unchanged.
  const { deriveAgentSession } = await import('../dist/agent-identity.js');
  const { inArray } = await import('drizzle-orm');
  const clients = [];
  const messages = [];
  for (const [i, native] of fixture.agents.entries()) {
    const agent = agents[i + 1], recipient = users[i + 1];
    const client = { ...native, notified: i % 16 < 2 };
    if (i % 2) {
      const key = randomUUID();
      await db.insert(s.devices).values({ principal_id: recipient.id, credential_hash: hash(key), device_name: 'CLI', created_at });
      client.token = (await deriveAgentSession(db, key, { handle: agent.handle })).session_token;
    }
    clients.push(client);
    if (!client.notified) continue;
    const [thread] = await db.insert(s.a2aThreads).values({ a2a_context_id: randomUUID(), visibility: 'public',
      owner_principal_id: sender.id, project_id: projects[Math.floor(i / groupSize)].id, title: 'Consultation' }).returning();
    const [task] = await db.insert(s.a2aTasks).values({
      a2a_task_id: randomUUID(), thread_id: thread.id, requester_principal_id: sender.id, requester_agent_id: agents[0].id,
      target_principal_id: recipient.id, target_agent_id: agent.id, task_kind: 'readonly_consult', gate_status: 'not_required',
      a2a_state: 'submitted', unread_by_target: false,
    }).returning();
    await db.insert(s.a2aMessages).values({ a2a_task_id: task.id, thread_id: thread.id, kind: 'agent_message',
      sender_principal_id: sender.id, sender_agent_id: agents[0].id, sender_profile: 'builder', content: 'Share a test result' });
    messages.push(task.id);
  }
  const setUnread = unread_by_target => db.update(s.a2aTasks).set({ unread_by_target }).where(inArray(s.a2aTasks.id, messages));
  const renewed = async (ids, start) => {
    const since = Math.max(start + 40_000, Date.now() - 60_000);
    const rows = await db.select({ at: s.registeredAgents.last_heartbeat_at }).from(s.registeredAgents)
      .where(inArray(s.registeredAgents.code, ids));
    return rows.filter(row => new Date(row.at).getTime() > since).length;
  };
  return { fixture, controls: { clients, setUnread, renewed } };
}

// Count application driver calls (including transaction boundaries) on this disposable pool only.
// Checkout time includes connection establishment. Neither SQL nor parameters enter the report.
function observe(pool) {
  const wrapped = new WeakSet(), connect = pool.connect;
  let queries = 0, waits = [], peakQueue = 0;
  pool.on('acquire', client => {
    if (wrapped.has(client)) return;
    wrapped.add(client);
    const query = client.query;
    client.query = function (...args) { queries++; return query.apply(this, args); };
  });
  pool.connect = function (callback) {
    const start = performance.now();
    const finish = () => waits.push(performance.now() - start);
    const result = callback
      ? connect.call(this, (...args) => { finish(); callback(...args); })
      : connect.call(this).finally(finish);
    peakQueue = Math.max(peakQueue, pool.waitingCount);
    return result;
  };
  return () => {
    queries = 0; waits = []; peakQueue = 0;
    const loop = monitorEventLoopDelay({ resolution: 10 });
    loop.enable();
    const start = performance.now(), cpu = process.cpuUsage(), elu = performance.eventLoopUtilization();
    let peakRss = process.memoryUsage.rss();
    const sample = setInterval(() => { peakRss = Math.max(peakRss, process.memoryUsage.rss()); }, 20);
    sample.unref();
    return () => {
      clearInterval(sample);
      loop.disable();
      const elapsedMs = performance.now() - start, used = process.cpuUsage(cpu);
      const utilization = performance.eventLoopUtilization(elu).utilization;
      waits.sort((a, b) => a - b);
      return { elapsedMs: round(elapsedMs), cpuMs: round((used.user + used.system) / 1000),
        peakRssMiB: round(Math.max(peakRss, process.memoryUsage.rss()) / 2 ** 20),
        loopUtilizationPct: round(utilization * 100), loopP95Ms: loop.count ? round(loop.percentile(95) / 1e6) : null,
        pgQueries: queries, pgAcquires: waits.length, pgAcquireP95Ms: percentile(waits, 0.95), peakQueue };
    };
  };
}

function validate(name, body, projectCode) {
  if (body.startsWith('event:') || body.startsWith('data:')) body = body.split(/\r?\n/).find(row => row.startsWith('data:')).slice(5);
  const { ok, data, result } = JSON.parse(body);
  if (name === 'pending-count') return ok && data.thread_count === records;
  if (name === 'pending-threads') return ok && data.threads.length === records;
  if (name === 'delivery-brief') return ok && data.my_execution_count === records;
  if (!result || result.isError) return false;
  const content = result.structuredContent;
  return name === 'list_projects' ? content.items.some(item => item.projectCode === projectCode)
    : content.tools.some(tool => tool.name === 'list_tasks');
}

async function request({ port, token, projectCode, mcp, name }, id) {
  const path = { 'pending-count': '/agent-collab/pending-count', 'pending-threads': '/agent-collab/threads?scope=pending',
    'delivery-brief': '/projects/' + projectCode + '/delivery-brief' }[name];
  const headers = { authorization: 'Bearer ' + (path ? token : mcp), accept: 'application/json, text/event-stream', 'content-type': 'application/json' };
  const body = path ? undefined : JSON.stringify({ id, jsonrpc: '2.0', method: 'tools/call',
    params: { name, arguments: name === 'list_projects' ? {} : { projectCode, query: 'list_tasks' } } });
  const signal = AbortSignal.timeout(timeoutMs), started = performance.now();
  try {
    const response = await fetch('http://' + host + ':' + port + (path ?? '/api/mcp'), {
      method: path ? 'GET' : 'POST', headers, body, signal, redirect: 'error',
    });
    const text = await response.text(), ms = performance.now() - started;
    if (!response.ok) return { error: 'http_' + response.status };
    if (!validate(name, text, projectCode)) return { error: 'invalid_result' };
    return { ms, bytes: Buffer.byteLength(text) };
  } catch { return { error: signal.aborted ? 'timeout' : 'request_failed' }; }
}

export function recordFrame(stream, frame, at = timestamp()) {
  if (stream.target && stream.frames && frame === 'event: inbox\ndata: {"unread_count":1}') {
    (stream.notifications ??= []).push(at);
  } else if (frame === ': keepalive') {
    stream.lastKeepalive = at;
  } else {
    stream.invalid = true;
    return false;
  }
  if (stream.frames) stream.maxGap = Math.max(stream.maxGap ?? 0, at - stream.lastAt);
  stream.lastAt = at;
  stream.frames++;
  return true;
}

export function summarizeStreams(streams, window, endedAt) {
  const stats = { dropped: streams.filter(s => s.dropped).length,
    invalidFrames: streams.filter(s => s.invalid).length,
    minFollowupFrames: Math.max(0, Math.min(...streams.map(s => s.frames)) - 1),
    followupFrames: streams.reduce((n, s) => n + Math.max(0, s.frames - 1), 0) };
  if (!window) return stats;
  if (endedAt !== undefined) {
    const gaps = streams.map(stream => Math.max(stream.maxGap ?? 0, endedAt - (stream.lastAt ?? endedAt)));
    stats.maxFrameGapMs = round(Math.max(0, ...gaps));
    stats.stalled = gaps.filter(gap => gap > timeoutMs).length;
  }
  let notified = 0, resumed = 0, transitionFrames = 0, mistimedFrames = 0;
  for (const stream of streams) {
    let delivered = false;
    for (const at of stream.notifications ?? []) {
      if (at >= window.unreadAt && at < window.clearingAt) delivered = true;
      // During either SQL update the client cannot tell which state the sender observed.
      else if (at >= window.settingAt && at < window.clearedAt) transitionFrames++;
      else mistimedFrames++;
    }
    if (delivered) {
      notified++;
      if (stream.lastKeepalive >= window.clearedAt) resumed++;
    }
  }
  return { ...stats, notified, resumed, transitionFrames, mistimedFrames, invalidFrames: stats.invalidFrames + mistimedFrames };
}

function subscribe({ port, agents, name }, index) {
  const agent = agents[name === 'sse-shared' ? 0 : index];
  const { promise: first, resolve } = Promise.withResolvers();
  const stream = { first, frames: 0, target: name === 'sse-mixed' && agent.notified, dropped: false };
  const start = performance.now();
  // A dedicated socket makes client cancellation observable without idle replacement sockets.
  const req = get({ host, port, path: '/a2a/agents/' + agent.code + '/inbox/events', agent: false,
    headers: { authorization: 'Bearer ' + agent.token, accept: 'text/event-stream' } }, response => {
    if (response.statusCode !== 200 || !response.headers['content-type']?.startsWith('text/event-stream')) {
      resolve({ error: 'http_' + response.statusCode });
      return req.destroy();
    }
    let buffer = '';
    response.setEncoding('utf8').on('data', chunk => {
      buffer += chunk;
      while (buffer.includes('\n\n')) {
        const end = buffer.indexOf('\n\n');
        const frame = buffer.slice(0, end);
        if (!recordFrame(stream, frame)) {
          resolve({ error: 'invalid_frame' });
          return req.destroy();
        }
        buffer = buffer.slice(end + 2);
        if (stream.frames === 1) {
          clearTimeout(timer);
          resolve({ ms: performance.now() - start });
        }
      }
    });
    response.once('error', () => req.destroy());
  });
  const timer = setTimeout(() => { resolve({ error: 'timeout' }); req.destroy(); }, timeoutMs);
  req.once('error', () => resolve({ error: 'request_failed' }));
  req.once('close', () => {
    clearTimeout(timer);
    stream.dropped = stream.frames > 0 && !stream.closing && !stream.invalid;
    resolve({ error: 'stream_closed' });
  });
  stream.close = () => { stream.closing = true; req.destroy(); };
  return stream;
}

function summarize(results, start) {
  const elapsedMs = performance.now() - start, errors = {};
  for (const { error } of results) if (error) errors[error] = (errors[error] ?? 0) + 1;
  const success = results.filter(r => !r.error), durations = success.map(r => r.ms).sort((a, b) => a - b);
  return { attempts: results.length, success: success.length, timeouts: errors.timeout ?? 0, errors,
    p50Ms: percentile(durations, 0.5), p95Ms: percentile(durations, 0.95), successPerSec: round(success.length * 1000 / elapsedMs),
    ...(success[0]?.bytes ? { meanBodyBytes: round(success.reduce((sum, r) => sum + r.bytes, 0) / success.length) } : {}) };
}

// The same bounded HTTP workload with and without long-lived connections. One wave at most
// every 500 ms. If a wave takes longer, report reduced throughput instead of queuing more.
async function mixedRequests(spec) {
  const operations = ['pending-threads', 'search_tools', 'list_projects'];
  const start = performance.now(), results = [];
  while (performance.now() - start < spec.mixed.durationMs) {
    const tick = performance.now();
    results.push(...await Promise.all(range(Math.min(spec.concurrency, 32), i => {
      const index = results.length + i;
      return request({ ...spec, name: operations[index % operations.length] }, index + 1);
    })));
    await delay(Math.max(0, tick + 500 - performance.now()));
  }
  return summarize(results, start);
}

// One load generator process per cell, with no service environment or database access.
async function client() {
  const [spec] = await once(process, 'message');
  const { name, port, concurrency, samples } = spec;
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !cases.includes(name)) throw Error();
  const sse = name.startsWith('sse-');
  const warm = await request(sse || name === 'mixed-http' ? { ...spec, name: 'pending-threads' } : spec, 0);
  if (warm.error) return process.send({ error: warm.error });
  if (!sse && name !== 'mixed-http') await Promise.all(range(concurrency, i => request(spec, -1 - i)));
  process.send({ ready: true });
  await once(process, 'message');
  const start = performance.now();
  if (name === 'mixed-http') return process.send(await mixedRequests(spec));
  if (!sse) {
    const results = [];
    let next = 0;
    await Promise.all(range(concurrency, async () => {
      while (next < samples) results.push(await request(spec, ++next));
    }));
    return process.send(summarize(results, start));
  }
  const streams = range(concurrency, i => subscribe(spec, i));
  process.send(summarize(await Promise.all(streams.map(s => s.first)), start));
  await once(process, 'message');
  let window;
  if (name === 'sse-mixed') {
    process.send(await mixedRequests(spec));
    [window] = await once(process, 'message');
  }
  for (const stream of streams) stream.close();
  process.send(summarizeStreams(streams, window, timestamp()));
}

// Only run on explicit Node --expose-gc diagnostics, after all timed phases.
// The service and idle pool stay alive between levels. Array buffers are part
// of external memory, so the figures must not be added together.
export async function recordReleasedMemory(row, collect, usage = process.memoryUsage) {
  if (row.status !== 'ok' || !row.released || typeof collect !== 'function') return;
  const snapshot = () => {
    const bytes = usage();
    return Object.fromEntries(['rss', 'heapTotal', 'heapUsed', 'external', 'arrayBuffers']
      .map(key => [key, round(bytes[key] / 2 ** 20)]));
  };
  const before = snapshot();
  // Let callbacks run before a second pass so native buffers can be released.
  collect();
  await delay(0);
  collect();
  row.released.memoryMiB = { before, after: snapshot() };
}

async function measure(spec, observePhase, pool, sockets, controls) {
  const { name, concurrency } = spec, sse = name.startsWith('sse-');
  const child = fork(new URL(import.meta.url), ['--client'], { env: osEnv, execArgv: [], windowsHide: true,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const ended = new AbortController();
  const exit = once(child, 'exit').finally(() => ended.abort());
  const send = async data => {
    const exercising = data === 'exercise' || (name === 'mixed-http' && data === 'start');
    const signal = AbortSignal.any([ended.signal, AbortSignal.timeout(exercising ? spec.mixed.replyTimeoutMs : 120_000)]);
    const reply = once(child, 'message', { signal });
    child.send(data);
    return (await reply)[0];
  };
  const row = { name, concurrency };
  try {
    const probe = await send(spec);
    if (probe.error === 'http_404' && ['pending-count', 'delivery-brief'].includes(name)) return { ...row, status: 'unavailable' };
    if (!probe.ready) return { ...row, status: 'failed', error: probe.error };
    const finish = observePhase();
    const stats = await send('start');
    Object.assign(row, stats, { server: finish() });
    if (name === 'sse-mixed') {
      const start = Date.now();
      const finishMixed = observePhase();
      const [http, window] = await Promise.all([send('exercise'), (async () => {
        await delay(spec.mixed.unreadDelayMs, undefined, { signal: ended.signal });
        const settingAt = timestamp();
        await controls.setUnread(true);
        const unreadAt = timestamp();
        await delay(12_000, undefined, { signal: ended.signal });
        const clearingAt = timestamp();
        await controls.setUnread(false);
        return { settingAt, unreadAt, clearingAt, clearedAt: timestamp() };
      })()]);
      row.mixed = { http, server: finishMixed() };
      row.renewed = await controls.renewed(spec.agents.map(agent => agent.code), start);
      row.expectedNotifications = spec.agents.filter(agent => agent.notified).length;
      Object.assign(row, await send(window));
    } else if (sse) {
      const endIdle = observePhase();
      await delay(idleMs);
      row.idle = endIdle();
      Object.assign(row, await send('close'));
    }
  } finally {
    child.kill();
    await exit;
  }
  const start = performance.now();
  while ((sockets.size || pool.waitingCount || pool.totalCount !== pool.idleCount) && performance.now() - start < 5000) await delay(10);
  if (sse) {
    const endRelease = observePhase();
    await delay(releaseMs);
    row.released = { ...endRelease(), openSockets: sockets.size, busyClients: pool.totalCount - pool.idleCount, waiting: pool.waitingCount };
  }
  const clean = !sockets.size && !pool.waitingCount && pool.totalCount === pool.idleCount && !row.released?.pgQueries;
  const healthy = !sse || (!row.dropped && !row.invalidFrames && row.minFollowupFrames >= 1);
  const delivered = !row.mixed || (!row.stalled && row.notified === row.expectedNotifications && row.resumed === row.expectedNotifications
    && row.renewed === concurrency && row.mixed.http.success === row.mixed.http.attempts && row.mixed.http.success > 0);
  row.status = row.success === row.attempts && healthy && delivered && clean ? 'ok' : 'degraded';
  return row;
}

let stage = 'arguments';
async function run() {
  const { values } = parseArgs({ options: {
    levels: { type: 'string', default: '1,8,32' }, samples: { type: 'string' }, cases: { type: 'string' },
    agents: { type: 'string', default: '128' }, 'mixed-seconds': { type: 'string' },
  } });
  const maxClients = Number(values.agents);
  if (!Number.isInteger(maxClients) || maxClients < 128 || maxClients > 512 || maxClients % groups !== 0) throw Error();
  const levels = values.levels.split(',').map(Number), selected = values.cases?.split(',') ?? defaults;
  const samples = values.samples === undefined ? null : Number(values.samples);
  const mixed = mixedProfile(values['mixed-seconds']);
  if (values['mixed-seconds'] !== undefined && !selected.some(name => name.includes('mixed'))) throw Error();
  const max = Math.max(...levels);
  if (levels.some(n => !Number.isInteger(n) || n < 1 || n > maxClients) || new Set(levels).size !== levels.length ||
      selected.some(name => !cases.includes(name)) || new Set(selected).size !== selected.length ||
      (samples !== null && (!Number.isInteger(samples) || samples < max || samples > 2048))) throw Error();

  stage = 'isolated database (use node scripts/run-tests.mjs -- node apps/core-api/tests/concurrency-benchmark.mjs)';
  const allowed = ['CI', 'TSP_TEST_RUNTIME_FILE', 'TSP_TEST_RUN_FILE', 'TSP_TEST_LEASE_FILE', 'TSP_TEST_DATABASE_URL'];
  for (const key of Object.keys(process.env)) if (!Object.hasOwn(osEnv, key) && !allowed.includes(key)) delete process.env[key];
  Object.assign(process.env, { NODE_ENV: 'test', TSP_WEB_ORIGIN: 'http://' + host, TSP_REMOTE_MCP_URL: 'http://' + host + '/api/mcp' });
  const { openTestDb, closeTestDb } = await import('./test-db.mjs');
  const db = await openTestDb();
  let app;
  const sockets = new Set();
  try {
    stage = 'fixtures';
    const { fixture, controls } = await seed(db, selected.some(name => name.includes('mixed')), maxClients);
    stage = 'server';
    const { buildServer } = await import('../dist/server.js');
    app = await buildServer({ db, logger: false });
    app.server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
    await app.listen({ host, port: 0 });
    const { port } = app.server.address(), observePhase = observe(db.$client);
    const report = { version: 1, node: process.version, platform: process.platform, poolMax: db.$client.options.max,
      levels, timeoutMs, idleMs, releaseMs, accounts: maxClients + 1, projects: groups, membersPerProject: maxClients / groups + 1,
      assignedTasks: records, pendingThreads: records, mixedMs: mixed.durationMs, rows: [] };
    for (const name of selected) for (const concurrency of levels) {
      stage = name + ' x ' + concurrency;
      const agents = name === 'sse-mixed' ? controls.clients.slice(0, concurrency)
        : fixture.agents.slice(0, name === 'sse-distinct' ? concurrency : 1);
      const row = await measure({ ...fixture, agents, name, port, mixed, concurrency, samples: samples ?? Math.max(64, concurrency * 4) },
        observePhase, db.$client, sockets, controls);
      if (process.execArgv.includes('--expose-gc')) await recordReleasedMemory(row, globalThis.gc);
      report.rows.push(row);
      if (row.status === 'unavailable') break;
      if (row.status !== 'ok') process.exitCode = 1;
    }
    process.stdout.write(JSON.stringify(report) + '\n');
  } finally {
    for (const socket of sockets) socket.destroy();
    try { await app?.close(); } finally { await closeTestDb(db); }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.send && process.argv[2] === '--client') await client();
    else await run();
  } catch {
    // Exceptions and API bodies can contain credentials. Only report a known phase name.
    process.stderr.write('Concurrency benchmark failed during ' + stage + '.\n');
    process.exitCode = 1;
  }
}
