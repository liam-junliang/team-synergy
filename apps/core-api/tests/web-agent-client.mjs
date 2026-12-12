import assert from 'node:assert/strict';
import 'tsx/esm';

/** Run the shipped web clients against an HTTP listener. Node needs a browser origin and cookie jar. */
export async function openWebAgentClient(t, app) {
  const [api, network, mcp] = await Promise.all([
    import('../../web/src/api.ts'),
    import('../../web/src/agentNetworkApi.ts'),
    import('../../web/src/mcpConnectionsApi.ts'),
  ]);
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => app.close());
  const cookies = new Map();
  const storage = new Map();
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {
    location: new URL(origin),
    localStorage: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key),
    },
    dispatchEvent() {},
  } });
  t.after(() => {
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow);
    else delete globalThis.window;
  });

  const http = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (path, init = {}) => {
    if (typeof path !== 'string' || !path.startsWith('/')) return http(path, init);
    assert.ok(path.startsWith('/api/'), 'Web requests must use the API proxy');
    assert.equal(init.credentials, 'same-origin');
    const headers = new Headers(init.headers);
    headers.set('Origin', origin);
    if (cookies.size) headers.set('Cookie', [...cookies.values()].join('; '));
    // The deployed Web proxy strips /api/ before forwarding to the core API.
    const response = await http(new URL(path.slice('/api'.length), origin), { ...init, headers });
    for (const value of response.headers.getSetCookie()) {
      const pair = value.split(';', 1)[0];
      cookies.set(pair.slice(0, pair.indexOf('=')), pair);
    }
    return response;
  });
  return { api, network, mcp, origin, login: (account, password) => api.loginWebSession({ account, password, device_name: 'Contract browser' }) };
}
