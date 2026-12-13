import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSsrServer } from './ssr-server.mjs';

test('Web restores HttpOnly sessions and sends CSRF without reading any stored credentials', async () => {
  const vite = await createSsrServer();
  const previousWindow = globalThis.window, previousFetch = globalThis.fetch;
  const storage = new Map([['acp.device_token', 'old-session-credential'], ['tsp:web:client-identity:v1', 'old-device-credential']]);
  const calls = [];
  let csrf = 'csrf-first';
  const user = { user_code: 'U', account: 'cookie.user', display_name: 'Cookie User', status: 'active', is_system_admin: false, must_change_password: false };
  globalThis.window = { localStorage: {
    getItem(key) { assert.equal(key, 'acp.auth_user', 'credentials must never be read from localStorage'); return storage.get(key) ?? null; },
    setItem(key, value) { assert.equal(key, 'acp.auth_user', 'only display data may be stored'); storage.set(key, value); },
    removeItem(key) { storage.delete(key); },
  }, dispatchEvent() {} };
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return Response.json({ ok: true, data: url.endsWith('/auth/web/session') || url.endsWith('/auth/web/login') ? { user, csrf_token: csrf } : [] });
  };
  try {
    const api = await vite.ssrLoadModule('/src/api.ts');
    assert.equal((await api.restoreWebSession()).account, 'cookie.user');
    await api.createTeam({ name: 'CSRF team' });
    assert.equal(new Headers(calls.at(-1).init.headers).get('X-CSRF-Token'), 'csrf-first');
    csrf = 'csrf-rotated';
    await api.restoreWebSession();
    await api.createTeam({ name: 'Rotated CSRF' });
    assert.equal(new Headers(calls.at(-1).init.headers).get('X-CSRF-Token'), 'csrf-rotated');
    const successfulFetch = globalThis.fetch;
    globalThis.fetch = async () => { throw new TypeError('fixture network unavailable'); };
    await assert.rejects(api.logoutWebSession(), /fixture network unavailable/);
    assert.equal(api.storedAuthUser()?.account, 'cookie.user', 'a failed sign-out must not pretend the HttpOnly cookie was cleared');
    globalThis.fetch = successfulFetch;
    await api.logoutWebSession();
    assert.equal(new Headers(calls.at(-1).init.headers).get('X-CSRF-Token'), 'csrf-rotated');
    assert.equal(storage.size, 0);
    await api.createTeam({ name: 'Expired session' });
    assert.equal(new Headers(calls.at(-1).init.headers).get('X-CSRF-Token'), null);
    for (const call of calls) {
      assert.equal(call.init.credentials, 'same-origin');
      assert.equal(new Headers(call.init.headers).get('Authorization'), null);
    }
  } finally {
    globalThis.fetch = previousFetch;
    if (previousWindow === undefined) delete globalThis.window; else globalThis.window = previousWindow;
    await vite.close();
  }
});

async function withSession(run) {
  const server = await createSsrServer();
  const previousWindow = globalThis.window, previousFetch = globalThis.fetch;
  const events = [];
  globalThis.window = { get localStorage() { throw new DOMException('disabled', 'SecurityError'); }, dispatchEvent(event) { events.push(event.type); } };
  const ok = (code = 'A') => Response.json({ ok: true, data: { user: {
    user_code: code, account: code, display_name: code, is_system_admin: false, must_change_password: false,
  }, csrf_token: 'test-' + code } });
  try {
    const api = await server.ssrLoadModule('/src/api.ts');
    await run({ api, ok, events, server });
  } finally {
    globalThis.fetch = previousFetch;
    if (previousWindow === undefined) delete globalThis.window; else globalThis.window = previousWindow;
    await server.close();
  }
}

function watchTabs(api) {
  const sent = [];
  let receive;
  globalThis.window.BroadcastChannel = class {
    constructor(name) { assert.equal(name, 'tsp.session'); }
    set onmessage(handler) { receive = handler; }
    postMessage(value) { sent.push(value); }
    close() { receive = undefined; }
  };
  const stop = api.listenForSessionChanges();
  return { sent, stop, receive: () => receive({ data: 'changed' }) };
}

const unauthorized = (code = 'unauthorized') =>
  Response.json({ ok: false, error: { code, message: 'Unauthorized' } }, { status: 401 });

test('a revoked cookie ends protected password and device flows, including the read after a password change', () =>
  withSession(async ({ api, ok, events }) => {
    const tabs = watchTabs(api);
    for (const [invoke, expected] of [
      [() => api.changeWebPassword('test'), ['/auth/password-change']],
      [() => api.changeWebPassword('test'), ['/auth/password-change', '/auth/web/session']],
      [() => api.getDeviceAuthorizationRequest('ABCD'), ['/auth/device/request?user_code=ABCD']],
      [() => api.decideDeviceAuthorization('ABCD', 'approve'), ['/auth/device/approve']],
      [() => api.logoutWebSession(), ['/auth/web/logout']],
    ]) {
      globalThis.fetch = async () => ok();
      await api.restoreWebSession();
      const calls = [];
      globalThis.fetch = async url => {
        calls.push(url);
        return calls.length < expected.length ? Response.json({ ok: true, data: {} }) : unauthorized();
      };
      if (expected[0] === '/auth/web/logout') await invoke();
      else await assert.rejects(invoke(), { status: 401 });
      assert.deepEqual(calls, expected.map(path => '/api' + path));
      assert.equal(api.storedAuthUser(), null);
      assert.deepEqual(events.splice(0), ['acp:auth-expired']);
      assert.deepEqual(tabs.sent.splice(0), ['changed']);
      tabs.receive();
      assert.deepEqual(events.splice(0), ['acp:auth-changed']);
      await assert.rejects(api.restoreWebSession(), { status: 401 });
      assert.deepEqual(events, []);
      assert.deepEqual(tabs.sent, [], 'a failed anonymous check must not ping other tabs');
    }
    tabs.stop();
  }));

test('wrong credentials and unrelated 401 responses do not invalidate a live session', () =>
  withSession(async ({ api, ok, events }) => {
    const tabs = watchTabs(api);
    globalThis.fetch = async () => unauthorized();
    await assert.rejects(api.loginWebSession({ account: 'A', password: 'wrong', device_name: 'web' }), { status: 401 });
    globalThis.fetch = async () => ok();
    await api.restoreWebSession();
    for (const [code, invoke] of [
      ['auth_credentials_invalid', () => api.changeWebPassword('new', 'wrong')],
      ['execution_lease_invalid', () => api.fetchEnvelope('/tasks/T')],
      ['auth_device_not_found', () => api.listDeviceSessions('OTHER')],
    ]) {
      globalThis.fetch = async () => unauthorized(code);
      await assert.rejects(invoke(), { code, status: 401 });
      assert.equal(api.currentPrincipalCode(), 'A');
    }
    globalThis.fetch = async () => new Response(null, { status: 503 });
    await assert.rejects(api.logoutWebSession(), { status: 503 });
    assert.equal(api.currentPrincipalCode(), 'A');
    assert.deepEqual(events, []);
    assert.deepEqual(tabs.sent, []);
    tabs.stop();
  }));

test('revoking this device or session signs out once, while other or failed revocations keep this tab', () =>
  withSession(async ({ api, ok, events }) => {
    const tabs = watchTabs(api);
    for (const session of [false, true]) {
      const current = { session, code: 'D', current: true };
      globalThis.fetch = async () => ok();
      await api.restoreWebSession();
      globalThis.fetch = async () => new Response(null, { status: 503 });
      await assert.rejects(api.revokeDeviceAccess(current), { status: 503 });
      globalThis.fetch = async (url, init) => {
        assert.equal(url, session ? '/api/sessions/D/revoke' : '/api/devices/D/revoke');
        assert.equal(init.headers.get('X-CSRF-Token'), 'test-A');
        return Response.json({ ok: true, data: { code: 'D', user_code: 'A' } });
      };
      await api.revokeDeviceAccess({ ...current, current: false });
      assert.equal(api.currentPrincipalCode(), 'A');
      assert.deepEqual(events, []);
      assert.deepEqual(tabs.sent, []);
      await api.revokeDeviceAccess(current);
      assert.equal(api.storedAuthUser(), null);
      assert.deepEqual(events.splice(0), ['acp:auth-expired']);
      assert.deepEqual(tabs.sent.splice(0), ['changed']);
    }
    tabs.stop();
  }));

test('a late Set-Cookie response verifies the final cookie in each tab without accepting the stale reply', () =>
  withSession(async ({ api, ok, events }) => {
    const tabs = watchTabs(api);
    for (const signOut of [false, true]) {
      globalThis.fetch = async () => ok('A');
      await api.restoreWebSession();
      let complete;
      globalThis.fetch = () => new Promise(resolve => { complete = resolve; });
      const pending = signOut ? api.logoutWebSession()
        : api.loginWebSession({ account: 'A', password: 'test', device_name: 'web' });
      tabs.receive();
      globalThis.fetch = async () => ok('B');
      await api.restoreWebSession();
      assert.equal(api.currentPrincipalCode(), 'B');
      assert.deepEqual(tabs.sent, []);
      complete(ok('A'));
      await assert.rejects(pending, { name: 'AbortError' });
      assert.equal(api.storedAuthUser(), null);
      assert.deepEqual(events.splice(0), ['acp:auth-changed', 'acp:auth-changed']);
      assert.deepEqual(tabs.sent.splice(0), ['changed']);
    }
    tabs.stop();
  }));

test('a delayed revocation or rejected sign-out cannot clear a newer account', () =>
  withSession(async ({ api, ok, events }) => {
    const tabs = watchTabs(api);
    globalThis.fetch = async () => ok();
    await api.restoreWebSession();
    const replies = [];
    globalThis.fetch = url => new Promise(resolve => {
      replies.push(() => resolve(url.endsWith('/revoke') ? Response.json({ ok: true, data: {} }) : unauthorized()));
    });
    const pending = [
      api.revokeDeviceAccess({ session: true, current: true, code: 'S' }),
      api.logoutWebSession(),
      api.changeWebPassword('test'),
      api.decideDeviceAuthorization('ABCD', 'approve'),
    ].map(request => assert.rejects(request, { name: 'AbortError' }));
    tabs.receive();
    globalThis.fetch = async () => ok('B');
    await api.restoreWebSession();
    for (const reply of replies) reply();
    await Promise.all(pending);
    assert.equal(api.currentPrincipalCode(), 'B');
    assert.deepEqual(events, ['acp:auth-changed']);
    assert.deepEqual(tabs.sent, []);
    tabs.stop();
  }));

test('tab session works without localStorage and distinguishes offline, expired and malformed responses', () =>
  withSession(async ({ api, ok }) => {
    assert.equal(api.storedAuthUser(), null);
    globalThis.fetch = async () => ok();
    await api.loginWebSession({ account: 'A', password: 'test', device_name: 'browser' });
    assert.equal(api.currentPrincipalCode(), 'A');
    for (const fail of [
      async () => { throw new TypeError('offline'); },
      async () => new Response(null, { status: 503 }),
      async () => Response.json({ ok: true, data: { user: {}, csrf_token: '' } }),
    ]) {
      globalThis.fetch = fail;
      await assert.rejects(api.restoreWebSession());
      assert.equal(api.currentPrincipalCode(), 'A');
    }
    globalThis.fetch = async (_url, init) => {
      assert.equal(new Headers(init.headers).get('X-CSRF-Token'), 'test-A');
      return ok();
    };
    await api.fetchEnvelope('/write', { method: 'POST' });
    globalThis.fetch = async () => new Response(null, { status: 401 });
    await assert.rejects(api.restoreWebSession(), error => error.status === 401);
    assert.equal(api.currentPrincipalCode(), '');
  }));

test('simultaneous restores share one read and a delayed 401 cannot sign out a later session', () =>
  withSession(async ({ api, ok, events }) => {
    let calls = 0;
    globalThis.fetch = async () => { calls++; return ok(); };
    await Promise.all([api.restoreWebSession(), api.restoreWebSession()]);
    assert.equal(calls, 1);
    const pending = [];
    globalThis.fetch = () => new Promise(resolve => pending.push(resolve));
    const old = [api.fetchEnvelope('/teams'), api.getDefectEvidenceFile('D', 0)];
    globalThis.fetch = async () => ok('B');
    await api.loginWebSession({ account: 'B', password: 'test', device_name: 'browser' });
    const check = Promise.all(old.map(promise => assert.rejects(promise)));
    for (const resolve of pending) resolve(Response.json({ ok: false }, { status: 401 }));
    await check;
    assert.equal(api.currentPrincipalCode(), 'B');
    assert.deepEqual(events, []);
    globalThis.fetch = async () => Response.json({ ok: false }, { status: 401 });
    await assert.rejects(api.fetchEnvelope('/teams'));
    assert.equal(api.currentPrincipalCode(), '');
    assert.deepEqual(events, ['acp:auth-expired']);
  }));

test('a late session read cannot replace a newer browser identity or resurrect a cleared one', () =>
  withSession(async ({ api, ok }) => {
    for (const signedOut of [true, false]) {
      let complete;
      globalThis.fetch = () => new Promise(resolve => { complete = resolve; });
      const stale = api.restoreWebSession();
      api.clearWebSession();
      if (!signedOut) {
        globalThis.fetch = async () => ok('B');
        await api.loginWebSession({ account: 'B', password: 'test', device_name: 'browser' });
      }
      complete(ok('A'));
      await assert.rejects(stale);
      assert.equal(api.currentPrincipalCode(), signedOut ? '' : 'B');
    }
  }));

test('a cookie switch in another tab invalidates old JSON, file and AgentCard requests without replaying a write', () =>
  withSession(async ({ api, ok, events, server }) => {
    const { getAgentProtocolCard } = await server.ssrLoadModule('/src/agentNetworkApi.ts');
    const calls = [
      () => api.listTeams(),
      () => api.getDefectEvidenceFile('D', 0),
      () => getAgentProtocolCard('one'),
      () => api.createTeam({ name: 'never retry' }),
    ];
    for (const invoke of calls) {
      globalThis.fetch = async (_url, init) => {
        assert.equal(new Headers(init.headers).has('X-TSP-Expected-User'), false);
        return ok();
      };
      await api.restoreWebSession();
      let requests = 0;
      globalThis.fetch = async (_url, init) => {
        requests++;
        const h = new Headers(init.headers);
        assert.equal(h.get('X-TSP-Expected-User'), 'A');
        assert.equal(h.has('X-Principal-Code'), false);
        const write = init.method === 'POST';
        assert.equal(h.get('X-CSRF-Token'), write ? 'test-A' : null);
        return Response.json({ ok: false, error: { code: write ? 'csrf_invalid' : 'web_session_changed', message: 'changed' } },
          { status: write ? 403 : 409 });
      };
      await assert.rejects(invoke(), error => error.name === 'AbortError');
      assert.equal(requests, 1);
      assert.equal(api.currentPrincipalCode(), '');
    }
    assert.deepEqual(events, calls.map(() => 'acp:auth-changed'));
  }));

test('a successful response sent to the previous user is discarded even if it finishes decoding later', () =>
  withSession(async ({ api, ok }) => {
    globalThis.fetch = async () => ok();
    await api.restoreWebSession();
    let complete, started;
    const decoding = new Promise(resolve => { started = resolve; });
    globalThis.fetch = async () => ({
      status: 200, ok: true, json: () => new Promise(resolve => { complete = resolve; started(); }),
    });
    const stale = api.fetchEnvelope('/teams');
    await decoding;
    globalThis.fetch = async () => ok('B');
    await api.loginWebSession({ account: 'B', password: 'test', device_name: 'browser' });
    complete({ ok: true, data: ['previous user'] });
    await assert.rejects(stale, error => error.name === 'AbortError');
    assert.equal(api.currentPrincipalCode(), 'B');
  }));
