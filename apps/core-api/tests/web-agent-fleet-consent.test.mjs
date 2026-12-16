import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import Fastify from 'fastify';
import { hashPassword } from '@team-synergy/application';
import { registerAuthMiddleware } from '../dist/auth.js';
import { registerAuthRoutes } from '../dist/routes/auth.js';
import { registerAgentRoutes } from '../dist/routes/agents.js';
import { registerA2aRoutes } from '../dist/routes/a2a.js';
import { registerRemoteMcpGrantRoutes } from '../dist/remote-mcp-authorization.js';
import { registerRemoteMcpOAuthRoutes } from '../dist/remote-mcp-oauth.js';
import { isPublicConnectorRoute } from '../dist/remote-mcp.js';
import { closeTestDb, insertProject, insertTeam, insertUser, openTestDb } from './test-db.mjs';
import { openWebAgentClient } from './web-agent-client.mjs';

const resource = 'https://synergy.example/api/mcp';
const callback = 'https://client.example/oauth/callback';
const password = 'TestFleetBrowser456!';
const registration = {
  handle: '@Fleet/Docs', display_name: 'Docs reviewer', harness_kind: 'codex',
  default_profile: 'verifier', inbound_policy: 'confirm_write', skills: ['docs', 'api:review'],
};
const permissions = {
  allowTaskWrite: true, allowWorkspaceWrite: true, allowPersonalMemory: true,
  allowPersonalExperienceWrite: true, allowProjectExperienceWrite: true, allowPersonalPlugins: true,
};

async function fixture(t) {
  const db = await openTestDb();
  t.after(() => closeTestDb(db));
  const app = Fastify();
  registerAuthMiddleware(app, db, isPublicConnectorRoute, resource);
  registerAuthRoutes(app, db);
  registerAgentRoutes(app, db, resource);
  registerA2aRoutes(app, db);
  registerRemoteMcpGrantRoutes(app, db);
  registerRemoteMcpOAuthRoutes(app, db, { resourceUrl: resource });
  const browser = await openWebAgentClient(t, app);
  const created_at = new Date().toISOString();
  const password_hash = await hashPassword(password);
  const user = await insertUser(db, { account: 'fleet.owner', display_name: 'Fleet owner', created_at, password_hash });
  const team = await insertTeam(db, { name: 'Fleet team', created_by: user.id, owner_principal_id: user.id, created_at });
  const project = await insertProject(db, { name: 'Fleet project', team_id: team.id, member_policy: 'private',
    created_by: user.id, owner_principal_id: user.id, created_at });
  await browser.login(user.account, password);
  return { ...browser, user, project };
}

test('fleet web client creates a card, changes inbound policy and toggles the project binding', async t => {
  const { network, project, user } = await fixture(t);
  assert.deepEqual(await network.listRegisteredAgents(), []);
  const agent = await network.createRegisteredAgent(registration);
  const code = agent.agent_code;
  assert.equal(agent.owner_user_code, user.code);
  assert.equal(agent.auth_summary, '', 'the Web fleet uses OAuth and must not provision an unused inbound bearer token');
  assert.deepEqual(agent.skills, registration.skills);
  assert.equal(agent.handle, '@fleet/docs');
  assert.equal(agent.shared_in_current_project, false);
  assert.equal(agent.unread_inbox_count, 0);
  assert.equal(agent.active_session_count, 0);
  assert.equal(agent.online, false);
  const runtime = await network.getAgentRuntime(code);
  await network.updateRegisteredAgent(code, { portrait: 7, base_revision: runtime.revision, wake_session_mode: 'client' });
  assert.equal((await network.getAgentRuntime(code)).portrait, 7, 'browser cookie clients see the saved portrait');
  assert.equal((await network.getAgentRuntime(code)).wake_session_mode, 'client');

  const card = await network.getAgentProtocolCard(code);
  assert.equal(card.name, registration.display_name);
  assert.deepEqual(card.skills[0].tags, registration.skills);
  assert.equal(new URL(card.supportedInterfaces[0].url).pathname, '/api/a2a/agents/' + code);
  assert.equal((await network.updateRegisteredAgent(code, { inbound_policy: 'inbox_only' })).inbound_policy, 'inbox_only');
  await assert.rejects(network.createRegisteredAgent(registration), { code: 'agent_handle_conflict', status: 409 });
  const shared = await network.setAgentProjectBinding(project.code, code, true);
  assert.deepEqual(shared.shared_project_codes, [project.code]);
  assert.equal(shared.shared_in_current_project, true);
  const [current] = await network.listRegisteredAgents(project.code);
  assert.equal(current.shared_in_current_project, true);
  assert.equal(current.inbound_policy, 'inbox_only');
  assert.equal((await network.listRegisteredAgents())[0].shared_in_current_project, false);
  assert.equal((await network.setAgentProjectBinding(project.code, code, false)).shared_in_current_project, false);
  assert.deepEqual((await network.listRegisteredAgents(project.code))[0].shared_project_codes, []);
  await network.updateRegisteredAgent(code, { revoked: true });
  assert.equal(await network.getAgentProtocolCard(code), null);
});

async function oauthClient(origin) {
  const clientRegistration = await fetch(origin + '/mcp/oauth/register', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Fleet connector', redirect_uris: [callback], token_endpoint_auth_method: 'none' }),
  });
  assert.equal(clientRegistration.status, 201);
  const { client_id } = await clientRegistration.json();
  const verifier = 'v'.repeat(43);
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return {
    async start() {
      const query = new URLSearchParams({ client_id, redirect_uri: callback, resource, response_type: 'code', state: 'fleet-test',
        scope: 'project:read tasks:write workspace:write memory:personal:read experience:personal:write experience:project:write plugins:personal:read',
        code_challenge: challenge, code_challenge_method: 'S256' });
      const response = await fetch(origin + '/mcp/oauth/authorize?' + query, { redirect: 'manual' });
      assert.equal(response.status, 303);
      const page = new URL(response.headers.get('Location'));
      assert.equal(page.pathname, '/agent/connect/authorize');
      return page.searchParams.get('request');
    },
    async exchange(redirectUrl) {
      const url = new URL(redirectUrl);
      assert.equal(url.origin + url.pathname, callback);
      assert.equal(url.searchParams.get('state'), 'fleet-test');
      const response = await fetch(origin + '/mcp/oauth/token', { method: 'POST', body: new URLSearchParams({
        client_id, grant_type: 'authorization_code', code: url.searchParams.get('code'), code_verifier: verifier, redirect_uri: callback, resource,
      }) });
      assert.equal(response.status, 200);
      return (await response.json()).scope;
    },
  };
}

test('consent web client completes account, existing-agent and new-agent grants and manages the resulting connections', async t => {
  const { network, mcp, origin } = await fixture(t);
  const own = await network.createRegisteredAgent(registration);
  const deleted = await network.createRegisteredAgent({ ...registration, handle: '@revoked' });
  await network.updateRegisteredAgent(deleted.agent_code, { revoked: true });
  const oauth = await oauthClient(origin);
  const newAgent = { ...registration, handle: '@fleet/builder', default_profile: 'builder' };
  const readOnly = Object.fromEntries(Object.keys(permissions).map(key => [key, false]));
  for (const binding of [{}, { agent_code: own.agent_code }, { new_agent: newAgent }]) {
    const request = await oauth.start();
    const preview = await mcp.getMcpAuthorizationRequest(request);
    assert.equal(preview.clientName, 'Fleet connector');
    assert.equal(preview.redirectOrigin, new URL(callback).origin);
    assert.equal(preview.requestedPersonalMemory, true);
    assert.deepEqual(preview.available_agents.map(agent => agent.agent_code), [own.agent_code]);
    if (binding.new_agent) {
      // A failed create-and-bind can be corrected without restarting consent.
      await assert.rejects(mcp.decideMcpAuthorization(request, { decision: 'allow', ...permissions, new_agent: registration }),
        { code: 'forbidden', status: 403 });
    }
    const selectedPermissions = binding.agent_code || binding.new_agent ? permissions : readOnly;
    const approved = await mcp.decideMcpAuthorization(request, { decision: 'allow', ...selectedPermissions, ...binding });
    const scope = await oauth.exchange(approved.redirectUrl);
    if (selectedPermissions.allowPersonalMemory) assert.match(scope, /memory:personal:read/);
    else assert.equal(scope, 'project:read');
    await assert.rejects(mcp.getMcpAuthorizationRequest(request), { code: 'mcp_oauth_request_unavailable', status: 404 });
  }
  const request = await oauth.start();
  await mcp.getMcpAuthorizationRequest(request);
  const denial = await mcp.decideMcpAuthorization(request, { decision: 'deny' });
  assert.equal(new URL(denial.redirectUrl).searchParams.get('error'), 'access_denied');
  const fleet = await network.listRegisteredAgents();
  const created = fleet.find(agent => agent.handle === newAgent.handle);
  assert.equal(created.bound_grant_count, 1);
  assert.equal(fleet.find(agent => agent.agent_code === own.agent_code).bound_grant_count, 1);
  const connections = await mcp.listMcpConnections();
  assert.deepEqual(connections.map(connection => connection.agentCode ?? 'account').sort(), [own.agent_code, created.agent_code, 'account'].sort());
  for (const connection of connections) {
    assert.equal(connection.projectCode, null);
    assert.equal(connection.credentialType, 'oauth');
    for (const [key, value] of Object.entries(connection.agentCode ? permissions : readOnly)) assert.equal(connection[key], value, key);
  }
  const manual = await mcp.createMcpConnection({ name: 'Headless connection', ...permissions });
  assert.equal(manual.connection.credentialType, 'manual');
  assert.ok(manual.token);
  assert.deepEqual(await mcp.revokeMcpConnection(manual.connection.code), { code: manual.connection.code });
  assert.ok((await mcp.listMcpConnections()).find(connection => connection.code === manual.connection.code).revokedAt);
});
