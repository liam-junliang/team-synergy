import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { bindProject, identifyBoundProject } from '../dist/project-binding.js';
import { finalizeProjectWorkspaceBinding } from '../dist/project-workspace.js';

const cli = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const api = 'http://127.0.0.1:1/api';
const first = '00000000000000000001';
const second = '00000000000000000002';
const workspace = '00000000000000000003';

function fixture(t) {
  const base = mkdtempSync(path.join(tmpdir(), 'tsp-cli-bind-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'project');
  const child = path.join(root, 'src', 'nested');
  mkdirSync(child, { recursive: true });
  const file = path.join(root, '.agent', 'bound-project.yaml');
  function run(args, cwd = root, apiUrl = api) {
    const env = { ...process.env, TSP_HOME: path.join(base, 'account'), TSP_API_URL: apiUrl, TSP_DEVICE_TOKEN: '', TSP_PRINCIPAL_CODE: first };
    return new Promise((resolve, reject) => {
      execFile(process.execPath, [cli, ...args], { cwd, env, windowsHide: true, timeout: 20000 }, (error, stdout, stderr) => {
        if (args.includes('--help') && !error) return resolve(stdout);
        try {
          const result = JSON.parse(stdout);
          assert.equal(error?.code ?? 0, result.ok ? 0 : 1, stderr || stdout);
          resolve(result);
        } catch (failure) { reject(new Error(stderr || stdout || failure.message, { cause: failure })); }
      });
    });
  }
  return { base, root, child, file, run };
}

async function localApi(t, onRegister) {
  const calls = [];
  const server = createServer((request, response) => {
    calls.push([request.method, request.url]);
    response.setHeader('content-type', 'application/json');
    if (request.method === 'POST' && request.url === '/projects/' + first + '/workspaces') {
      if (onRegister) return onRegister(response);
      response.end(JSON.stringify({ ok: true, data: { project_workspace_code: workspace } }));
    } else {
      response.end(JSON.stringify({ ok: true, data: { standards: [] } }));
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { calls, url: 'http://127.0.0.1:' + server.address().port };
}

test('current reads the nearest legacy binding and identical binds preserve the exact file and parent scope', async t => {
  const { root, child, file, run } = fixture(t);
  mkdirSync(path.dirname(file));
  const legacy = 'project_id: ' + first + '\napi_url: http://LOCALHOST:80/api/\nbound_at: initial\n';
  writeFileSync(file, legacy);
  const previous = identifyBoundProject(child);
  assert.equal(previous.binding.project_code, first);
  assert.deepEqual((await run(['project', 'current'], child, '')).data, previous);
  for (const cwd of [root, child]) {
    assert.deepEqual(bindProject(cwd, first, 'http://localhost/api///'), previous);
    assert.equal(readFileSync(file, 'utf8'), legacy);
  }
  assert.equal(existsSync(path.join(child, '.agent')), false);
});

test('an explicit switch checks the original project, directory and platform before touching a plain binding', async t => {
  const { root, child, file, run } = fixture(t);
  const replace = ['project', 'bind', second, '--replace', first];
  assert.equal((await run(replace)).error?.code, 'project_binding_not_found');
  assert.equal(existsSync(path.dirname(file)), false);
  bindProject(root, first, api);
  const before = readFileSync(file, 'utf8');
  const blocked = await run(['project', 'bind', second]);
  assert.equal(blocked.error?.code, 'project_binding_conflict');
  assert.ok(blocked.error.message.includes('tsp project bind ' + second + ' --replace ' + first));
  assert.equal((await run(['project', 'bind', second, '--replace', second])).error?.code, 'project_binding_conflict');
  assert.equal((await run(replace, child)).error?.code, 'project_binding_inherited');
  assert.equal((await run(['project', 'bind', second], child)).error?.code, 'project_binding_inherited');
  assert.equal((await run(['project', 'bind', first], root, api + '/other')).error?.code, 'project_binding_conflict');
  assert.equal(readFileSync(file, 'utf8'), before);
  assert.equal(existsSync(path.join(child, '.agent')), false);
  assert.equal((await run(replace)).data.binding.project_code, second);
  assert.equal((await run(replace)).error?.code, 'project_binding_conflict');
  const changed = await run(['project', 'bind', second, '--replace', second], root, api + '/other/');
  assert.equal(changed.data.binding.api_url, api + '/other');
  assert.equal(identifyBoundProject(child).binding.project_code, second);
  assert.deepEqual(readdirSync(path.dirname(file)), ['bound-project.yaml']);
});

test('project bind never downgrades, replaces or shadows a registered workspace', async t => {
  const { root, child, file, run } = fixture(t);
  const saved = finalizeProjectWorkspaceBinding(root, first, workspace, api);
  const before = readFileSync(file, 'utf8');
  for (const cwd of [root, child]) {
    assert.deepEqual((await run(['project', 'bind', first], cwd, api + '/')).data, saved);
    assert.deepEqual((await run(['project', 'current'], cwd)).data, saved);
  }
  for (const [code, url] of [[second, api], [first, api + '/different']]) {
    const result = await run(['project', 'bind', code, '--replace', first], root, url);
    assert.equal(result.error?.code, 'project_workspace_already_bound');
    assert.match(result.error.message, /独立目录/);
  }
  assert.throws(() => finalizeProjectWorkspaceBinding(root, first, 'other-workspace', api), { code: 'project_workspace_already_bound' });
  assert.equal(readFileSync(file, 'utf8'), before);
  assert.equal(existsSync(path.join(child, '.agent')), false);
});

test('workspace init preflights ordinary, inherited and registered bindings before Git or registration', async t => {
  const { root, child, file, run } = fixture(t);
  const { url, calls } = await localApi(t);
  bindProject(root, first, url);
  const nested = path.join(child, 'new');
  const init = (project, dir = root, endpoint = url) => run(['workspace', 'init', project, '--dir', dir], root, endpoint);
  assert.equal((await init(second)).error?.code, 'project_binding_conflict');
  assert.equal((await init(first, root, url + '/other')).error?.code, 'project_binding_conflict');
  assert.equal((await init(first, nested)).error?.code, 'project_binding_inherited');
  assert.equal(existsSync(nested), false);
  assert.deepEqual(readdirSync(root).sort(), ['.agent', 'src']);
  assert.deepEqual(calls, []);
  const upgraded = await init(first);
  assert.equal(upgraded.data?.reused, false, JSON.stringify(upgraded));
  assert.equal(upgraded.data.binding.schema_version, 2);
  assert.equal(upgraded.data.binding.project_workspace_code, workspace);
  const before = readFileSync(file, 'utf8');
  assert.equal((await init(first, root, url + '/')).data.reused, true);
  assert.equal((await init(second)).error?.code, 'project_workspace_already_bound');
  assert.equal((await init(first, root, url + '/different')).error?.code, 'project_workspace_already_bound');
  assert.equal(readFileSync(file, 'utf8'), before);
  assert.deepEqual(calls.filter(([method]) => method === 'POST'), [['POST', '/projects/' + first + '/workspaces']]);
});

test('damaged bindings and redirected metadata never get overwritten during recovery', async t => {
  const { base, root, file, run } = fixture(t);
  mkdirSync(path.dirname(file));
  const damaged = 'project_code: "unterminated\n';
  writeFileSync(file, damaged);
  assert.equal((await run(['project', 'current'])).error?.code, 'project_binding_invalid');
  assert.equal((await run(['project', 'bind', first])).error?.code, 'project_binding_invalid');
  assert.equal(readFileSync(file, 'utf8'), damaged);
  const linked = path.join(base, 'linked');
  const redirect = path.join(base, 'other');
  mkdirSync(linked); mkdirSync(redirect);
  symlinkSync(redirect, path.join(linked, '.agent'), 'junction');
  assert.throws(() => bindProject(linked, first, api), { code: 'project_binding_invalid' });
  assert.equal((await run(['workspace', 'init', first], linked)).error?.code, 'project_binding_invalid');
  assert.deepEqual(readdirSync(linked), ['.agent']);
  assert.deepEqual(readdirSync(redirect), []);
  assert.equal(identifyBoundProject(path.dirname(root)), null);
});

test('only one workspace registration may publish, while readers see the old complete binding', async t => {
  const { root, file, run } = fixture(t);
  const pending = Promise.withResolvers();
  const { url, calls } = await localApi(t, response => {
    if (calls.length === 1) pending.resolve(response);
    else response.end(JSON.stringify({ ok: true, data: { project_workspace_code: 'unexpected' } }));
  });
  const original = bindProject(root, first, url);
  const init = () => run(['workspace', 'init', first], root, url);
  const active = init();
  const request = await Promise.race([pending.promise, active.then(result => assert.fail(JSON.stringify(result)))]);
  try {
    assert.deepEqual(identifyBoundProject(root), original);
    assert.equal((await init()).error?.code, 'project_binding_busy');
    assert.equal((await run(['project', 'bind', second, '--replace', first], root, url)).error?.code, 'project_binding_busy');
    assert.equal(calls.length, 1);
  } finally {
    request.end(JSON.stringify({ ok: true, data: { project_workspace_code: workspace } }));
  }
  assert.equal((await active).data.binding.project_workspace_code, workspace);
  assert.equal(existsSync(file + '.pending'), false);
});

test('a registration failure preserves the original binding and releases the next explicit switch', async t => {
  const { root, file, run } = fixture(t);
  const { url } = await localApi(t, response => response.end(JSON.stringify({ ok: true, data: {} })));
  const original = bindProject(root, first, url);
  assert.equal((await run(['workspace', 'init', first], root, url)).error?.code, 'project_workspace_registration_invalid');
  assert.deepEqual(identifyBoundProject(root), original);
  assert.equal(existsSync(file + '.pending'), false);
  assert.equal((await run(['project', 'bind', second, '--replace', first], root, url)).data.binding.project_code, second);
});

test('CLI help describes current, explicit replacement and the registered workspace boundary', async t => {
  const { run } = fixture(t);
  const help = await run(['project', 'bind', '--help']);
  assert.match(help, /--replace <old_project_code>/);
  assert.match(help, /tsp project current/);
  assert.match(help, /工作空间/);
  assert.match(await run(['workspace', 'init', '--help']), /独立目录/);
});
