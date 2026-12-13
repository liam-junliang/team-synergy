// Run explicitly with the isolated test runner. Timings are observations, never CI thresholds.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { performance } from 'node:perf_hooks';
import Fastify from 'fastify';
import { McpServer } from '@modelcontextprotocol/server';
import { registerAuthMiddleware } from '../dist/auth.js';
import { createRemoteMcpGrant, resolveRemoteMcpGrant } from '../dist/remote-mcp-authorization.js';
import { fingerprintRemoteMcpTools } from '../dist/remote-mcp-release.js';
import { remoteMcpTools } from '../dist/remote-mcp-tools.js';
import { isPublicConnectorRoute, registerRemoteMcp } from '../dist/remote-mcp.js';
import { closeTestDb, insertUser, openTestDb } from './test-db.mjs';

const origin = 'https://workspace.example.test';
const resource = origin + '/api/mcp';
const ms = value => Number(value.toFixed(3));

async function measure(operation, samples, concurrency = 1) {
  const timed = async () => {
    const start = performance.now();
    await operation();
    return performance.now() - start;
  };
  const cold = await timed();
  for (let i = 0; i < 5; i++) await timed();
  const elapsed = [];
  const start = performance.now();
  for (let i = 0; i < samples; i += concurrency) {
    elapsed.push(...await Promise.all(Array.from({ length: concurrency }, timed)));
  }
  const duration = performance.now() - start;
  elapsed.sort((left, right) => left - right);
  const percentile = p => ms(elapsed[Math.ceil(p * elapsed.length) - 1]);
  return { samples: elapsed.length, concurrency, firstMs: ms(cold), p50Ms: percentile(0.5), p95Ms: percentile(0.95),
    requestsPerSecond: ms(1000 * elapsed.length / duration) };
}

test('MCP catalog and dispatch timing with one full account grant', async t => {
  const db = await openTestDb();
  const app = Fastify({ logger: false });
  t.after(async () => { await app.close(); await closeTestDb(db); });
  registerAuthMiddleware(app, db, isPublicConnectorRoute);
  registerRemoteMcp(app, db, resource, true);
  const user = await insertUser(db, { account: 'catalog.bench', display_name: 'Catalog fixture', created_at: new Date().toISOString() });
  const { token } = await db.transaction(tx => createRemoteMcpGrant(tx, { principalId: user.id, projectId: null, projectCode: null,
    name: 'Benchmark', allowPersonalMemory: true, allowTaskWrite: true, allowWorkspaceWrite: true,
    allowPersonalExperienceWrite: true, allowProjectExperienceWrite: true }));
  const grant = await resolveRemoteMcpGrant(db, token, resource);
  const build = () => remoteMcpTools(db, grant, () => { throw Error('Unexpected business read'); }, origin, undefined, true);
  const tools = build();
  const revision = fingerprintRemoteMcpTools(tools, grant.allowPersonalMemory);
  const registration = t.mock.method(McpServer.prototype, 'registerTool');
  let nextId = 0;
  async function rpc(method, params) {
    const response = await app.inject({ method: 'POST', url: '/mcp',
      headers: { host: new URL(resource).hostname, authorization: 'Bearer ' + token,
        'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      payload: { jsonrpc: '2.0', id: ++nextId, method, params } });
    assert.equal(response.statusCode, 200);
    const raw = response.body.split(/\r?\n/).find(line => line.startsWith('data: '))?.slice(6) ?? response.body;
    const { result } = JSON.parse(raw);
    assert.ok(result && !result.isError);
    return result;
  }
  const search = () => rpc('tools/call', { name: 'search_tools', arguments: { query: 'list_tasks' } });
  const context = () => rpc('tools/call', { name: 'get_connection_context', arguments: {} });
  const listed = () => rpc('tools/list', {});
  assert.equal((await search()).structuredContent.tools[0].name, 'list_tasks');
  const registrations = registration.mock.callCount();
  registration.mock.restore();
  assert.equal((await listed()).tools.length, tools.length);
  assert.equal((await context()).structuredContent.connector.toolsetRevision, revision);
  const results = {
    node: process.version, toolCount: tools.length, revision, registrationsPerSearch: registrations,
    build: await measure(build, 100),
    fingerprint: await measure(() => fingerprintRemoteMcpTools(build(), grant.allowPersonalMemory), 50),
    search: await measure(search, 60),
    parallelSearch: await measure(search, 96, 8),
    context: await measure(context, 32),
    toolsList: await measure(listed, 24),
  };
  t.diagnostic(JSON.stringify(results));
});
