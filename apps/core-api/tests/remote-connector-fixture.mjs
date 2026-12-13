import assert from 'node:assert/strict';
import { hashPassword } from '@team-synergy/application';
import { buildServer } from '../dist/server.js';
import { closeTestDb, insertFeature, insertProject, insertProjectMember, insertTeam, insertUser, openTestDb } from './test-db.mjs';

export const origin = 'http://127.0.0.1:5173';
export const resource = `${origin}/api/mcp`;
export const connectionPath = '/account/mcp-connections';
export const password = 'ConnectorFixturePassword123!';

export async function fixture(t, { captureEnabled, requireTurn = false } = {}) {
  const db = await openTestDb();
  t.after(() => closeTestDb(db));
  const old = process.env.TSP_REMOTE_MCP_URL;
  const oldCapture = process.env.TSP_MEMORY_ENABLED;
  const oldRequireTurn = process.env.TSP_MEMORY_REQUIRE_TURN;
  if (captureEnabled !== undefined) process.env.TSP_MEMORY_ENABLED = captureEnabled ? '1' : '0';
  process.env.TSP_MEMORY_REQUIRE_TURN = requireTurn ? '1' : '0';
  process.env.TSP_REMOTE_MCP_URL = resource;
  const savedOrigin = process.env.TSP_WEB_ORIGIN;
  process.env.TSP_WEB_ORIGIN = origin;
  t.after(() => {
    if (oldCapture === undefined) delete process.env.TSP_MEMORY_ENABLED; else process.env.TSP_MEMORY_ENABLED = oldCapture;
    if (oldRequireTurn === undefined) delete process.env.TSP_MEMORY_REQUIRE_TURN; else process.env.TSP_MEMORY_REQUIRE_TURN = oldRequireTurn;
    if (old === undefined) delete process.env.TSP_REMOTE_MCP_URL; else process.env.TSP_REMOTE_MCP_URL = old;
    if (savedOrigin === undefined) delete process.env.TSP_WEB_ORIGIN; else process.env.TSP_WEB_ORIGIN = savedOrigin;
  });
  const app = await buildServer({ db, logger: false });
  t.after(() => app.close());
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  const timestamp = new Date().toISOString();
  const password_hash = await hashPassword(password);
  const owner = await insertUser(db, { account: 'connector.owner', display_name: 'Connector owner', password_hash, created_at: timestamp });
  const member = await insertUser(db, { account: 'connector.member', display_name: 'Connector member', password_hash, created_at: timestamp });
  const team = await insertTeam(db, { name: 'Connector team', owner_principal_id: owner.id, created_by: owner.id, created_at: timestamp });
  const project = await insertProject(db, { name: 'Connector project', team_id: team.id, owner_principal_id: owner.id, created_by: owner.id, created_at: timestamp });
  const other = await insertProject(db, { name: 'Another connector project', team_id: team.id, owner_principal_id: owner.id, created_by: owner.id, created_at: timestamp });
  const feature = await insertFeature(db, { project_id: project.id, title: 'Agent integration', status: 'active' });
  const otherFeature = await insertFeature(db, { project_id: other.id, title: 'Other project feature', status: 'active' });
  await insertProjectMember(db, { project_id: project.id, principal_id: member.id, display_name: member.display_name, role: 'member', created_at: timestamp });

  async function grant(actor, options) {
    const headers = { host: '127.0.0.1:5173', origin };
    const login = await app.inject({ method: 'POST', url: '/auth/web/login', headers,
      payload: { account: actor.account, password, device_name: 'Connector test browser' } });
    assert.equal(login.statusCode, 200);
    headers.cookie = login.headers['set-cookie'].map(value => value.split(';', 1)[0]).join('; ');
    headers['x-csrf-token'] = login.json().data.csrf_token;
    const issued = await app.inject({ method: 'POST', url: connectionPath, headers,
      payload: { name: 'HTTP test client', projectCode: project.code, ...options } });
    assert.equal(issued.statusCode, 201, issued.body);
    return { ...issued.json().data, headers };
  }

  async function mcp(token, method, params, headers = {}) {
    const res = await fetch(address + '/mcp', { method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream',
        ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    const raw = await res.text();
    const data = res.headers.get('content-type')?.includes('text/event-stream') ? raw.split(/\r?\n/).find(line => line.startsWith('data: '))?.slice(6) : raw;
    return { status: res.status, headers: res.headers, body: data ? JSON.parse(data) : undefined };
  }

  return { address, app, db, owner, member, team, project, other, feature, otherFeature, grant, mcp };
}
