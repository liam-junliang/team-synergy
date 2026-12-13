import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { provisionTestPostgres } from '../scripts/provision-test-postgres.mjs';
import { assertDisposableTestDatabase, assertTestDatabaseUrl, verifyTestConnection } from '../scripts/test-database-guard.mjs';

const config = { host: '127.0.0.1', port: 55432, role: 'tsp_test_runner', password: 'TEST_ONLY_RANDOM_SECRET_'.repeat(2),
  systemIdentifier: '123456789', nonce: 'a'.repeat(32), dataDirectory: '/isolated/test/data' };
const good = new URL('postgresql://127.0.0.1:55432/tsp_tests_fixture_123'); good.username = config.role; good.password = config.password;

test('a worktree with an explicit missing runtime never falls back to another cluster or bootstraps it', async () => {
  const previous = process.env.TSP_TEST_RUNTIME_FILE;
  process.env.TSP_TEST_RUNTIME_FILE = path.resolve('missing-test-runtime', 'runtime.private.json');
  try {
    await assert.rejects(provisionTestPostgres(), /isolation rejected/u);
  } finally {
    if (previous === undefined) delete process.env.TSP_TEST_RUNTIME_FILE;
    else process.env.TSP_TEST_RUNTIME_FILE = previous;
  }
});

test('URL pin rejects runtime names, wrong port/host/user and URL options before connecting', () => {
  assert.equal(assertTestDatabaseUrl(good.href, { config }), 'tsp_tests_fixture_123');
  for (const [field, value] of [['pathname','/acp'], ['pathname','/tsp_memory_restore_test'], ['pathname','/team_synergy_test'],
    ['port','5432'], ['port','15432'], ['hostname','localhost'], ['username','postgres'], ['password','business-credential'], ['search','?host=other']]) {
    const url = new URL(good); url[field] = value;
    assert.throws(() => assertTestDatabaseUrl(url.href, { config }), /isolation rejected/u);
  }
});

test('a plausible test name without a trusted live run lease cannot grant authority', () => {
  const previous = process.env.TSP_TEST_RUN_FILE; delete process.env.TSP_TEST_RUN_FILE;
  try { assert.throws(() => assertDisposableTestDatabase(good.href), /isolation rejected/u); }
  finally { if (previous !== undefined) process.env.TSP_TEST_RUN_FILE = previous; }
});

test('invalid connection strings never expose credentials through parser errors', () => {
  const secret = 'do-not-expose-fixture-credential';
  for (const input of ['postgres://user:' + secret + '@[broken', 'postgres://user:' + secret + '@localhost/%zz']) {
    assert.throws(() => assertDisposableTestDatabase(input), error =>
      error.message.includes('isolation rejected') && !String(error.stack).includes(secret) && !('input' in error));
  }
});

test('post-connect verification rejects substituted cluster, role, marker or recreated OID before DDL', async () => {
  const lease = { databaseName: 'tsp_tests_fixture_123', oid: '42', runToken: 'b'.repeat(32), token: 'c'.repeat(32) };
  const identity = { systemIdentifier: config.systemIdentifier, dataDirectory: config.dataDirectory, nonce: config.nonce,
    port: 55432, databaseName: lease.databaseName, oid: '42', owner: config.role,
    fixture: { database_oid: 42, database_name: lease.databaseName, owner_role: config.role, run_token: lease.runToken, fixture_token: lease.token } };
  const row = { role: config.role, current_role: config.role, rolsuper: false, rolcreatedb: true, rolcreaterole: true,
    rolreplication: false, rolbypassrls: false, identity };
  const client = value => ({ query: async () => ({ rows: [value] }) });
  await verifyTestConnection(client(row), lease, config);
  for (const changed of [{ systemIdentifier: '987' }, { nonce: 'd'.repeat(32) }, { oid: '43' }, { owner: 'postgres' },
    { fixture: { ...identity.fixture, fixture_token: 'd'.repeat(32) } }]) {
    await assert.rejects(verifyTestConnection(client({ ...row, identity: { ...identity, ...changed } }), lease, config), /isolation rejected/u);
  }
  await assert.rejects(verifyTestConnection(client({ ...row, rolsuper: true }), lease, config), /isolation rejected/u);
});

test('nested test processes cannot fall back to inherited devices, even after clearing TSP variables',
  { skip: !process.env.TSP_TEST_RUN_FILE }, async () => {
    const { spawnSync } = await import('node:child_process');
    const { existsSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const run = path.dirname(process.env.TSP_TEST_RUN_FILE);
    const parent = path.join(run, 'synthetic-parent');
    const keys = ['TSP_API_URL', 'TSP_TOKEN', 'TSP_DEVICE_TOKEN', 'TSP_PRINCIPAL_CODE', 'TSP_AGENT_SESSION_TOKEN',
      'TSP_DEVICE_SESSION_CODE', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY',
      'TSP_REMOTE_MCP_TOKEN', 'ACP_TOKEN', 'AGENTCTL_HOME', 'CODEX_HOME', 'DSH_HOME', 'CLAUDE_CONFIG_DIR', 'OPENCODE_CONFIG'];
    const env = { ...process.env, HOME: parent, USERPROFILE: parent, TSP_HOME: parent, NODE_USE_ENV_PROXY: '1' };
    env.PSModuleAnalysisCachePath = path.join(parent, 'ModuleAnalysisCache');
    for (const key of keys) env[key] = key.endsWith('_PROXY') ? 'http://127.0.0.1:1' : 'fixture';
    const script = `
      const { homedir } = require('node:os');
      const watched = ${JSON.stringify(keys)};
      const inherited = watched.filter(key => Boolean(process.env[key]));
      const profile = process.env.TSP_HOME;
      const local = require('node:path').join(homedir(), 'AppData', 'Local');
      const localExists = require('node:fs').existsSync(local);
      for (const key of Object.keys(process.env)) if (key.startsWith('TSP_')) delete process.env[key];
      console.log(JSON.stringify({ home: homedir(), profile, inherited, localExists,
        moduleCache: process.env.PSModuleAnalysisCachePath, proxy: process.env.NODE_USE_ENV_PROXY }));
    `;
    const probe = () => {
      const result = spawnSync(process.execPath, ['scripts/run-tests.mjs', '--', 'node', '-e', script], {
        cwd: fileURLToPath(new URL('../', import.meta.url)), env, encoding: 'utf8', windowsHide: true, timeout: 30_000,
      });
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout.trim());
    };
    const first = probe();
    assert.deepEqual(first.inherited, []);
    assert.equal(first.proxy, '0');
    assert.notEqual(first.home, parent);
    assert.equal(path.dirname(first.home), run);
    assert.equal(first.profile, path.join(first.home, '.team-synergy'));
    if (process.platform === 'win32') {
      assert.equal(first.localExists, true);
      assert.equal(first.moduleCache, path.join(first.home, 'AppData', 'Local', 'ModuleAnalysisCache'));
    }
    assert.equal(existsSync(first.home), false);
    assert.notEqual(probe().home, first.home);
  });
