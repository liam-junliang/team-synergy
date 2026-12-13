import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderContextPackFromTask } from '../dist/pack.js';

const CLI_ENTRY = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const CODE_PROJECT = '19Q4K7PDARXQ9JHW6R6F';
const CODE_FEATURE = '29Q4K7PDARXQ9JHW6R6F';
const CODE_TASK = '39Q4K7PDARXQ9JHW6R6F';
const CODE_REQ_1 = '49Q4K7PDARXQ9JHW6R6F';
const CODE_REQ_2 = '59Q4K7PDARXQ9JHW6R6F';
const CODE_DOC_1 = '69Q4K7PDARXQ9JHW6R6F';
const CODE_DOC_2 = '79Q4K7PDARXQ9JHW6R6F';
const CODE_USER = '89Q4K7PDARXQ9JHW6R6F';

const defaultHome = mkdtempSync(path.join(tmpdir(), 'tsp-cli-task-home-'));
after(() => rmSync(defaultHome, { recursive: true, force: true }));

function runCli(args, env = {}, cwd, input) {
  return new Promise((resolve, reject) => {
    const cleanEnv = { ...process.env };
    for (const key of Object.keys(cleanEnv)) {
      if (key.startsWith('TSP_') || key.startsWith('ACP_') || key === 'TSP_HOME') delete cleanEnv[key];
    }
    const child = spawn(process.execPath, [CLI_ENTRY, ...args], {
      cwd,
      env: { ...cleanEnv, HOME: defaultHome, USERPROFILE: defaultHome, TSP_HOME: defaultHome, ...env },
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    child.on('error', reject);
    if (child.stdin) {
      child.stdin.on('error', error => { if (!['EPIPE', 'ECONNRESET'].includes(error.code)) reject(error); });
      child.stdin.end(input);
    }
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => { out += chunk.toString(); });
    child.stderr.on('data', (chunk) => { err += chunk.toString(); });
    child.on('close', (code) => resolve({ code, out, err }));
  });
}

test('renderContextPackFromTask expands all linked requirements and writes all distinct requirement docs', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tsp-pack-multi-req-'));
  try {
    const pack = renderContextPackFromTask(
      {
        task_code: CODE_TASK,
        project_code: CODE_PROJECT,
        feature_code: CODE_FEATURE,
        feature_name: 'Multi Req Feature',
        title: 'Multi Req Task',
        brief: 'Deliver REQ 1 and REQ 2 together.',
        profile: 'builder',
        source: 'requirement',
        status: 'running',
        requirement_code: CODE_REQ_1,
        requirement_codes: [CODE_REQ_1, CODE_REQ_2],
        linked_requirements: [
          {
            requirement_code: CODE_REQ_1,
            title: 'First Requirement',
            body: 'First requirement details.',
            revision: 2,
            acceptance_criteria: [{ id: 'R1-AC-1', text: 'First AC passes' }],
            open_questions: ['First open question?'],
            document_code: CODE_DOC_1,
          },
          {
            requirement_code: CODE_REQ_2,
            title: 'Second Requirement',
            body: 'Second requirement details.',
            revision: 3,
            acceptance_criteria: [{ id: 'R2-AC-1', text: 'Second AC passes' }],
            open_questions: [],
            document_code: CODE_DOC_2,
          },
        ],
        acceptance: [{ id: 'AC-1', text: 'Task AC passes' }],
      },
      { workspaceRoot: dir, runCode: 'RUN00000000000000001', principalCode: CODE_USER },
      { project_code: CODE_PROJECT, title: 'Overview', content: 'Project overview.', revision: 1 },
      {
        documents: [],
        related: {
          document_code: CODE_DOC_1,
          module_key: 'core',
          title: 'Spec One',
          state: 'approved',
          current_revision: 1,
          summary: 'Summary one',
          content: '# Spec One\n\nContent 1',
        },
        relatedList: [
          {
            document_code: CODE_DOC_1,
            module_key: 'core',
            title: 'Spec One',
            state: 'approved',
            current_revision: 1,
            summary: 'Summary one',
            content: '# Spec One\n\nContent 1',
          },
          {
            document_code: CODE_DOC_2,
            module_key: 'cli',
            title: 'Spec Two',
            state: 'approved',
            current_revision: 2,
            summary: 'Summary two',
            content: '# Spec Two\n\nContent 2',
          },
        ],
      },
    );

    const brief = readFileSync(pack.briefPath, 'utf8');
    assert.match(brief, /关联需求点（共 2 条）/);
    assert.match(brief, /First Requirement/);
    assert.match(brief, /First requirement details/);
    assert.match(brief, /R1-AC-1: First AC passes/);
    assert.match(brief, /First open question\?/);
    assert.match(brief, /Second Requirement/);
    assert.match(brief, /Second requirement details/);
    assert.match(brief, /R2-AC-1: Second AC passes/);
    assert.match(brief, new RegExp(CODE_DOC_1));
    assert.match(brief, new RegExp(CODE_DOC_2));
    assert.equal(existsSync(path.join(dir, '.agent', 'project-state', 'requirements', `${CODE_DOC_1}.md`)), true);
    assert.equal(existsSync(path.join(dir, '.agent', 'project-state', 'requirements', `${CODE_DOC_2}.md`)), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('verification briefs guide agents to a JSON file for comma-separated or oversized IDs', t => {
  const workspaceRoot = mkdtempSync(path.join(tmpdir(), 'tsp-pack-refs-'));
  t.after(() => rmSync(workspaceRoot, { recursive: true, force: true }));
  for (const id of ['AC,1', 'a'.repeat(32_768)]) {
    const pack = renderContextPackFromTask({
      task_code: CODE_TASK, verification_run: true, title: 'Verify', acceptance: [{ id, text: 'Check the pair' }],
    }, { workspaceRoot, runCode: CODE_REQ_1, principalCode: CODE_USER }, {
      project_code: CODE_PROJECT, title: 'Guide', content: 'Check before signing off', revision: 1,
    });
    assert.ok(!pack.verificationCommand);
    assert.match(readFileSync(pack.briefPath, 'utf8'), /--acceptance-refs-file/);
  }
});

test('CLI task evidence help distinguishes comma-separated IDs from literal IDs and files', async () => {
  for (const command of ['submit', 'verify', 'supplement', 'review-finish']) {
    const help = await runCli(['task', command, '--help']);
    assert.equal(help.code, 0, help.err);
    assert.match(help.out, /--acceptance-refs <ids>/);
    assert.match(help.out, /--acceptance-refs-json <json>/);
    assert.match(help.out, /--acceptance-refs-file <path>/);
  }
});

test('CLI rejects oversized reference files before connecting to an API', async () => {
  const file = path.join(defaultHome, 'refs.json');
  writeFileSync(file, JSON.stringify(['项'.repeat(350_000)]));
  const result = await runCli(['task', 'verify', CODE_TASK, '--run-code', CODE_REQ_1,
    '--evidence-result', 'pass', '--acceptance-refs-file', file]);
  assert.equal(result.code, 1);
  const { error } = JSON.parse(result.out);
  assert.equal(error.code, 'validation_failed');
  assert.match(error.message, /1 MiB/);
});

test('task create validates optional request keys and draft fields before sending HTTP', async t => {
  const home = mkdtempSync(path.join(tmpdir(), 'tsp-cli-task-create-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    requests.push({ method: req.method, url: req.url, body });
    res.setHeader('content-type', 'application/json');
    if (body.title === 'Changed') {
      res.writeHead(409);
      res.end(JSON.stringify({ ok: false, error: { code: 'idempotency_conflict', message: 'Use a new key' } }));
      return;
    }
    res.end(JSON.stringify({ ok: true, data: { task_code: CODE_TASK, status: 'draft', base_snapshot: 0 } }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const env = { TSP_API_URL: `http://127.0.0.1:${server.address().port}`, TSP_PRINCIPAL_CODE: CODE_USER, TSP_HOME: home };
  const acceptance = [{ id: 'AC-1', text: 'Persist' }];
  async function create({ key, title = 'Save', criteria = acceptance } = {}) {
    const res = await runCli(['task', 'create', '--feature', CODE_FEATURE, '--title', title,
      '--profile', 'builder', '--source', 'ad-hoc', '--acceptance', JSON.stringify(criteria),
      ...(key === undefined ? [] : ['--idempotency-key', key])], env);
    assert.ok(res.out, res.err);
    const result = JSON.parse(res.out);
    assert.equal(res.code, result.ok ? 0 : 1);
    return result;
  }
  for (const key of ['', 'retry 1', '草稿', 'a'.repeat(129)]) {
    assert.equal((await create({ key })).error.code, 'validation_failed');
  }
  assert.equal((await create({ title: '  ' })).error.code, 'task_title_required');
  assert.equal((await create({ criteria: [] })).error.code, 'acceptance_required');
  assert.equal((await create({ criteria: [...acceptance, { id: ' AC-1 ', text: 'Read' }] })).error.code, 'acceptance_invalid');
  assert.equal((await create({ criteria: [{ id: 'AC-2', text: ' ' }] })).error.code, 'acceptance_invalid');
  const invalidUpdate = await runCli(['task', 'update', CODE_TASK, '--acceptance',
    JSON.stringify([{ id: 'AC,1', text: 'First' }, { id: ' AC,1 ', text: 'Duplicate' }])], env);
  assert.equal(JSON.parse(invalidUpdate.out).error.code, 'acceptance_invalid');
  assert.equal(requests.length, 0);

  assert.equal((await create()).data.task_code, CODE_TASK);
  const plain = { feature_code: CODE_FEATURE, title: 'Save', profile: 'builder', source: 'ad-hoc', acceptance };
  assert.deepEqual(requests[0], { method: 'POST', url: '/tasks', body: plain });
  const key = 'Task.1_-:'.padEnd(128, 'x');
  for (let attempt = 1; attempt <= 2; attempt++) {
    assert.equal((await create({ key })).data.task_code, CODE_TASK);
    assert.deepEqual(requests[attempt], { method: 'POST', url: '/tasks', body: { ...plain, idempotency_key: key } });
  }
  assert.equal((await create({ key, title: 'Changed' })).error.code, 'idempotency_conflict');
  assert.equal(requests.length, 4, 'do not retry conflicts with a new key');
});

async function taskApi(t) {
  const home = mkdtempSync(path.join(tmpdir(), 'tsp-cli-task-input-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const requests = [];
  const current = { task_code: CODE_TASK, title: 'Old', base_snapshot: 7, acceptance: [{ id: 'old', text: 'Keep' }] };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const url = new URL(req.url, 'http://127.0.0.1');
    requests.push({ method: req.method, url, headers: req.headers, body: chunks.length ? JSON.parse(Buffer.concat(chunks)) : null });
    const data = req.method === 'GET' && url.pathname === '/tasks' ? [] : current;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ ok: true, data }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const api = 'http://127.0.0.1:' + server.address().port;
  const call = (args, input, extra = {}) => runCli(['task', ...args],
    { HOME: home, USERPROFILE: home, TSP_HOME: home, TSP_API_URL: api, TSP_DEVICE_TOKEN: 'fixture', ...extra }, home, input);
  return { call, requests, current, api, home };
}

const createDraft = ['create', '--feature', CODE_FEATURE, '--title', 'Save', '--profile', 'builder', '--source', 'ad-hoc', '--idempotency-key', 'draft-1'];
const updateDraft = ['update', CODE_TASK];

test('task create and update accept 101 criteria from UTF-8 files and stdin without changing the key or snapshot', async t => {
  const { call, requests, current, home } = await taskApi(t);
  const criteria = Array.from({ length: 101 }, (_, i) => ({ id: '条目,' + i, text: i ? '正常' : '验收'.repeat(18000) }));
  const json = '\uFEFF' + JSON.stringify(criteria) + '\n';
  const file = path.join(home, '验收 项.json');
  writeFileSync(file, json);
  for (const args of [createDraft, updateDraft]) {
    for (const source of [file, '-']) {
      const result = await call([...args, '--acceptance-file', source], source === '-' ? json : undefined);
      assert.equal(result.code, 0, result.out + result.err);
      assert.equal(JSON.parse(result.out).data.task_code, CODE_TASK);
      const { method, url, body } = requests.at(-1);
      assert.deepEqual(body.acceptance, criteria);
      if (args === createDraft) {
        assert.equal(method, 'POST');
        assert.equal(url.pathname, '/tasks');
        assert.equal(body.idempotency_key, 'draft-1');
      } else {
        assert.equal(method, 'PATCH');
        assert.equal(url.pathname, '/tasks/' + CODE_TASK + '/contract');
        assert.equal(body.base_snapshot, current.base_snapshot);
      }
    }
  }
  const update = await call([...updateDraft, '--title', 'Updated']);
  assert.equal(update.code, 0, update.out + update.err);
  assert.deepEqual(requests.at(-1).body.acceptance, current.acceptance);
  const boundary = json + ' '.repeat(1024 * 1024 - Buffer.byteLength(json));
  writeFileSync(file, boundary);
  const exact = await call([...createDraft, '--acceptance-file', file]);
  assert.equal(exact.code, 0, exact.out + exact.err);
  assert.deepEqual(requests.at(-1).body.acceptance, criteria);
});

test('invalid acceptance input never reaches HTTP or exposes the supplied JSON, even on update', async t => {
  const { call, requests, home } = await taskApi(t);
  const file = path.join(home, 'criteria.json');
  const valid = '[{"id":"private-id","text":"private-text"}]';
  const oversized = valid.padEnd(1024 * 1024 + 1);
  writeFileSync(file, oversized);
  const invalidUtf8 = Buffer.concat([Buffer.from('[{"id":"private-id","text":"'), Buffer.from([255]), Buffer.from('"}]')]);
  const cases = [
    [createDraft, undefined, undefined, 'acceptance_required'],
    [createDraft, file, undefined, 'validation_failed'],
    [updateDraft, '-', oversized, 'validation_failed'],
    [createDraft, '-', invalidUtf8, 'acceptance_invalid'],
    [updateDraft, '-', 'private-text', 'acceptance_invalid'],
    [createDraft, '-', '[]', 'acceptance_required'],
    [updateDraft, '-', '[{"id":"private-id","text":"  "}]', 'acceptance_invalid'],
    [createDraft, '-', '[{"id":"private-id","text":"a"},{"id":" private-id ","text":"b"}]', 'acceptance_invalid'],
    [updateDraft, file + '.missing', undefined, 'input_file_unreadable'],
    [createDraft, '-', valid, 'validation_failed', ['--acceptance', valid]],
    [updateDraft, file, undefined, 'validation_failed', ['--acceptance', valid]],
  ];
  for (const [args, source, input, code, extra = []] of cases) {
    const result = await call([...args, ...(source ? ['--acceptance-file', source] : []), ...extra], input);
    assert.equal(result.code, 1);
    assert.doesNotMatch(result.out + result.err, /private-/);
    const { error } = JSON.parse(result.out);
    assert.equal(error.code, code, result.out);
    if (!extra.length && code === 'validation_failed') assert.match(error.message, /1 MiB/);
    assert.equal(requests.length, 0);
  }
  const tty = 'data:text/javascript,' + encodeURIComponent("Object.defineProperty(process.stdin,'isTTY',{value:true})");
  const interactive = await call([...createDraft, '--acceptance-file', '-'], valid,
    { NODE_OPTIONS: (process.env.NODE_OPTIONS ?? '') + ' --import=' + tty });
  assert.equal(interactive.code, 1);
  assert.match(JSON.parse(interactive.out).error.message, /管道/);
  assert.equal(requests.length, 0);
});

test('task list uses the server identity for me and keeps explicit assignee, machine and all modes', async t => {
  const { call, requests, api, home } = await taskApi(t);
  async function check(filter, expected, env) {
    const result = await call(['list', '--project', CODE_PROJECT, ...filter], undefined, env);
    assert.equal(result.code, 0, result.out + result.err);
    const { url, headers } = requests.at(-1);
    assert.equal(url.searchParams.get('project_code'), CODE_PROJECT);
    assert.equal(url.searchParams.get('assignee_principal_code'), expected);
    return headers;
  }
  assert.equal((await check(['--assigned-to', 'me'], 'me')).authorization, 'Bearer fixture');
  writeFileSync(path.join(home, 'auth.json'), JSON.stringify({ api_url: api, device_token: 'stored', device_name: 'test', user_code: CODE_USER }));
  assert.equal((await check([], 'me')).authorization, 'Bearer fixture');
  assert.equal((await check([], 'me', { TSP_DEVICE_TOKEN: '' })).authorization, 'Bearer stored');
  assert.equal((await check([], 'me', { TSP_PRINCIPAL_CODE: CODE_REQ_1 }))['x-principal-code'], CODE_REQ_1);
  await check(['--assigned-to', CODE_USER], CODE_USER);
  await check(['--all'], null);
});

test('task create help explains safe retries and both contract commands document files and stdin', async t => {
  const { call, requests } = await taskApi(t);
  const help = await call(['create', '--help']);
  for (const result of [help, await call(['update', '--help'])]) {
    assert.equal(result.code, 0, result.err);
    assert.match(result.out, /--acceptance-file <path>/);
    assert.match(result.out, /--acceptance-file\s+-/);
    assert.match(result.out, /1 MiB/);
  }
  assert.equal(requests.length, 0);
  assert.match(help.out, /--idempotency-key <key>/);
  assert.match(help.out, /tsp task create .*--idempotency-key/);
  assert.match(help.out, /重试.*同一/);
  assert.match(help.out, /修改.*新.*键/);
});

test('tsp task create/update --requirements and task attach expand all linked requirements without extra worktree', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tsp-cli-multi-req-'));
  const home = path.join(dir, 'home');
  const repo = path.join(dir, 'repo');
  execFileSync('git', ['init', repo], { stdio: 'ignore' });
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'], { stdio: 'ignore' });
  writeFileSync(path.join(repo, 'README.md'), 'hello\n', 'utf8');
  execFileSync('git', ['-C', repo, 'add', 'README.md'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repo, 'commit', '-m', 'init'], { stdio: 'ignore' });

  let createBody = null;
  let updateBody = null;
  let scenario = 'pinned';
  let writes = 0;
  const documentReads = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    res.setHeader('content-type', 'application/json');

    if (req.method === 'POST' && url.pathname === '/tasks') {
      createBody = body;
      res.end(JSON.stringify({ ok: true, data: { task_code: CODE_TASK, status: 'draft', base_snapshot: 0 } }));
      return;
    }
    if (req.method === 'GET' && url.pathname === `/tasks/${CODE_TASK}`) {
      res.end(JSON.stringify({
        ok: true,
        data: {
          task_code: CODE_TASK,
          project_code: CODE_PROJECT,
          feature_code: CODE_FEATURE,
          feature_name: 'Feature',
          title: 'Multi task',
          requirement_document_code: CODE_DOC_1,
          source_document_revision: 1,
          design_prototypes: [{ prototype_code: 'proto-1', title: 'Checkout', summary: 'Task prototype', status: 'active',
            current_revision: 2, html_content: '<h1>Checkout preview</h1>', notes_markdown: 'Note for the worker' }],
          brief: 'Task brief',
          profile: 'builder',
          source: 'requirement',
          status: 'assigned',
          base_snapshot: 2,
          acceptance: [{ id: 'AC-1', text: 'Done' }],
          requirement_code: CODE_REQ_1,
          requirement_codes: [CODE_REQ_1, CODE_REQ_2],
          linked_requirements: [
            { requirement_code: CODE_REQ_1, title: 'Req 1', body: 'Body 1', revision: 1, acceptance_criteria: [{ id: 'R1-1', text: 'Check 1' }], open_questions: [], document_code: CODE_DOC_1 },
            { requirement_code: CODE_REQ_2, title: 'Req 2', body: 'Body 2', revision: 2, acceptance_criteria: [{ id: 'R2-1', text: 'Check 2' }], open_questions: [],
              source_document_revision: scenario === 'mixed' ? null : 2, document_code: ['conflict', 'mixed'].includes(scenario) ? CODE_DOC_1 : CODE_DOC_2 },
          ],
        },
      }));
      return;
    }
    if (req.method === 'PATCH' && url.pathname === `/tasks/${CODE_TASK}/contract`) {
      updateBody = body;
      res.end(JSON.stringify({ ok: true, data: { task_code: CODE_TASK, requirement_codes: body.requirement_codes } }));
      return;
    }
    if (req.method === 'GET' && url.pathname === `/projects/${CODE_PROJECT}/home`) {
      res.end(JSON.stringify({ ok: true, data: { project_code: CODE_PROJECT, overview: { document_code: 'DOCOVERVIEW000000001', title: 'Overview', summary: '', content: 'Overview', revision: 1, updated_at: '2026-12-10T00:00:00Z' }, guide: null, standards: [] } }));
      return;
    }
    if (req.method === 'GET' && url.pathname === `/projects/${CODE_PROJECT}/requirement-documents`) {
      res.end(JSON.stringify({ ok: true, data: [{ document_code: CODE_DOC_1, module_key: 'core', title: 'Doc 1',
        state: 'approved', current_revision: 3, summary: 'New primary summary' }] }));
      return;
    }
    if (req.method === 'GET' && url.pathname === `/projects/${CODE_PROJECT}/handoff`) {
      res.end(JSON.stringify({ ok: true, data: { folders: [], documents: [] } }));
      return;
    }
    if (req.method === 'GET' && url.pathname === `/requirement-documents/${CODE_DOC_1}`) {
      documentReads.push(req.url);
      // Older services ignore the query and include a complete history.
      res.end(JSON.stringify({ ok: true, data: { document_code: CODE_DOC_1, module_key: 'core', title: 'Doc 1', state: 'approved',
        current_revision: 3, summary: 'New primary summary', content: '# New primary',
        revisions: [{ revision: 1, summary: 'Old primary summary', content: '# Original primary' }] } }));
      return;
    }
    if (req.method === 'GET' && url.pathname === `/requirement-documents/${CODE_DOC_2}`) {
      documentReads.push(req.url);
      res.end(JSON.stringify({ ok: true, data: { document_code: CODE_DOC_2, module_key: 'cli', title: 'Doc 2', state: 'approved',
        project_code: scenario === 'moved' ? 'other-project' : CODE_PROJECT, current_revision: 4, summary: 'New secondary summary', content: '# New secondary',
        revisions: scenario === 'missing' ? [] : [{ revision: 2, summary: 'Old secondary summary', content: '# Original secondary', truncated: scenario === 'partial' }],
        ...(scenario === 'selected' ? { selected_revision: 2, content: '# Selected only', summary: 'Selected summary', revisions: [] } : {}),
        ...(scenario === 'wrong-selection' ? { selected_revision: 3 } : {}) } }));
      return;
    }
    if (req.method === 'POST' && url.pathname === `/tasks/${CODE_TASK}/claim`) {
      writes++;
      res.end(JSON.stringify({ ok: true, data: { task_code: CODE_TASK, run_code: body.run_code, workspace_code: body.workspace_code, status: 'running' } }));
      return;
    }
    if (req.method === 'GET' && url.pathname.endsWith('/skills')) {
      res.end(JSON.stringify({ ok: true, data: { project_code: CODE_PROJECT, generation: 0, skills: [] } }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ ok: false, error: { code: 'not_found', message: url.pathname } }));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const env = { TSP_API_URL: `http://127.0.0.1:${port}`, TSP_PRINCIPAL_CODE: CODE_USER, TSP_HOME: home };

  try {
    const createRes = await runCli([
      'task', 'create',
      '--feature', CODE_FEATURE,
      '--title', 'Multi req CLI task',
      '--profile', 'builder',
      '--source', 'requirement',
      '--requirements', `${CODE_REQ_1},${CODE_REQ_2}`,
      '--acceptance', JSON.stringify([{ id: 'AC-1', text: 'Done' }]),
    ], env);
    assert.equal(createRes.code, 0, createRes.out + createRes.err);
    assert.deepEqual(createBody.requirement_codes, [CODE_REQ_1, CODE_REQ_2]);

    const updateRes = await runCli([
      'task', 'update', CODE_TASK,
      '--requirements', CODE_REQ_2,
    ], env);
    assert.equal(updateRes.code, 0, updateRes.out + updateRes.err);
    assert.deepEqual(updateBody.requirement_codes, [CODE_REQ_2]);

    const attachRes = await runCli([
      'task', 'attach', CODE_TASK,
      '--profile', 'builder',
      '--workspace', '.',
    ], env, repo);
    assert.equal(attachRes.code, 0, attachRes.out + attachRes.err);
    const attached = JSON.parse(attachRes.out).data;
    assert.equal(attached.shared_workspace, true);
    assert.equal(attached.execution_mode, 'external_shared');
    assert.ok(path.resolve(attached.pack).startsWith(path.resolve(repo)));
    assert.equal(path.dirname(attached.pack), path.join(repo, '.agent', 'runs', attached.run_code, 'project-state'));
    const brief = readFileSync(attached.pack, 'utf8');
    assert.match(brief, /Req 1/);
    assert.match(brief, /Req 2/);
    assert.match(brief, new RegExp(CODE_DOC_1));
    assert.match(brief, new RegExp(CODE_DOC_2));
    assert.doesNotMatch(brief, /\.agent\/project-state\//);
    const links = [...brief.matchAll(/\]\(([^)]+)\)/g)].map(([, target]) => path.resolve(path.dirname(attached.pack), target));
    for (const file of [attached.project_document, attached.requirements_index, attached.requirement_document,
      path.join(path.dirname(attached.pack), 'requirements', `${CODE_DOC_2}.md`), attached.handoff_index,
      attached.design_index, ...attached.design_prototypes, ...attached.design_notes, attached.skills_index]) {
      assert.ok(links.includes(file), `brief.md must link to ${file} from its own directory`);
      assert.ok(readFileSync(file, 'utf8').length > 0, file);
    }
    assert.match(readFileSync(attached.design_notes[0], 'utf8'), /Note for the worker/);
    for (const [index, files] of [
      [attached.requirements_index, [attached.requirement_document, path.join(path.dirname(attached.requirements_index), `${CODE_DOC_2}.md`)]],
      [attached.design_index, [...attached.design_prototypes, ...attached.design_notes]],
    ]) {
      const targets = [...readFileSync(index, 'utf8').matchAll(/\]\(([^)]+)\)/g)].map(([, file]) => path.resolve(path.dirname(index), file));
      for (const file of files) assert.ok(targets.includes(file), `${index} must link directly to ${file}`);
    }
    assert.match(readFileSync(attached.requirements_index, 'utf8'), /任务固定文档版本 r1[\s\S]+项目当前版本[\s\S]+New primary summary/);
    const first = readFileSync(attached.requirement_document, 'utf8');
    const second = readFileSync(path.join(path.dirname(attached.pack), 'requirements', `${CODE_DOC_2}.md`), 'utf8');
    assert.match(first, /Revision: 1[\s\S]+Old primary summary[\s\S]+Original primary/);
    assert.match(brief, /任务固定文档版本 r1/);
    assert.match(brief, /任务固定文档版本 r2/);
    assert.match(second, /Revision: 2[\s\S]+Old secondary summary[\s\S]+Original secondary/);
    assert.doesNotMatch(first + second, /New primary|New secondary/);
    const firstRequest = `/requirement-documents/${CODE_DOC_1}?project=${CODE_PROJECT}&revision=1`;
    assert.deepEqual(documentReads.sort(), [firstRequest, `/requirement-documents/${CODE_DOC_2}?project=${CODE_PROJECT}&revision=2`]);
    for (scenario of ['missing', 'partial', 'moved', 'conflict', 'wrong-selection']) {
      const denied = await runCli(['task', 'attach', CODE_TASK, '--profile', 'builder'], env, repo);
      assert.equal(denied.code, 1, scenario);
      assert.equal(JSON.parse(denied.out).error.code, scenario === 'conflict'
        ? 'task_document_revision_conflict' : 'task_document_revision_unavailable');
    }
    assert.equal(writes, 1, 'failed preflight must not leave the task claimed');
    scenario = 'selected';
    const selected = await runCli(['task', 'attach', CODE_TASK, '--profile', 'builder'], env, repo);
    assert.equal(selected.code, 0, selected.out + selected.err);
    const root = path.dirname(JSON.parse(selected.out).data.pack);
    assert.match(readFileSync(path.join(root, 'requirements', `${CODE_DOC_2}.md`), 'utf8'), /Revision: 2[\s\S]+Selected summary[\s\S]+Selected only/);
    scenario = 'mixed';
    documentReads.length = 0;
    const mixed = await runCli(['task', 'attach', CODE_TASK, '--profile', 'builder'], env, repo);
    assert.equal(mixed.code, 0, mixed.out + mixed.err);
    assert.deepEqual(documentReads, [firstRequest], 'reuse the sole pinned version for a shared document');
    assert.match(readFileSync(JSON.parse(mixed.out).data.pack, 'utf8'), /任务固定文档版本 r1.*部分关联需求未固定版本/);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
