import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const projectA = 'A'.repeat(20);
const projectB = 'B'.repeat(20);
const reqCode = 'R'.repeat(20);
const docCode = 'D'.repeat(20);
const userCode = 'U'.repeat(20);

function runNodeCli(args, env = {}, cwd = process.cwd()) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], {
      cwd,
      windowsHide: true,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, stdout, stderr }));
  });
}

test('CLI Batch 1: task list filter/compact/verbose, partial requirement update & revise with files, TSP_* env, doctor and --timing', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'tsp-cli-batch1-'));
  const homeDir = path.join(root, 'tsp-home');
  const workspaceDir = path.join(root, 'workspace');
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(path.join(workspaceDir, '.agent'), { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const requests = [];
  const sampleTasks = [
    {
      task_code: 'T1'.padEnd(20, '0'),
      project_code: projectA,
      feature_code: 'F1'.padEnd(20, '0'),
      defect_code: null,
      title: '项目 A 任务一',
      brief: '超长任务正文'.repeat(400),
      profile: 'builder',
      source: 'requirement',
      status: 'assigned',
      assignee_principal_code: userCode,
      acceptance: [{ id: 'AC-1', text: '验收标准一' }, { id: 'AC-2', text: '验收标准二' }],
      base_snapshot: 1,
      created_at: '2026-12-09T00:00:00.000Z',
      completed_at: null,
      cancelled_at: null,
    },
    {
      task_code: 'T2'.padEnd(20, '0'),
      project_code: projectA,
      feature_code: 'F1'.padEnd(20, '0'),
      defect_code: null,
      title: '项目 A 任务二',
      brief: '另一段超长正文'.repeat(400),
      profile: 'builder',
      source: 'requirement',
      status: 'assigned',
      assignee_principal_code: userCode,
      acceptance: [{ id: 'AC-3', text: '验收标准三' }],
      base_snapshot: 2,
      created_at: '2026-12-09T01:00:00.000Z',
      completed_at: null,
      cancelled_at: null,
    },
    {
      task_code: 'T3'.padEnd(20, '0'),
      project_code: projectB,
      feature_code: 'F2'.padEnd(20, '0'),
      defect_code: null,
      title: '项目 B 任务',
      brief: '项目 B 正文',
      profile: 'builder',
      source: 'requirement',
      status: 'assigned',
      assignee_principal_code: userCode,
      acceptance: [],
      base_snapshot: 1,
      created_at: '2026-12-09T02:00:00.000Z',
      completed_at: null,
      cancelled_at: null,
    },
  ];

  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, 'http://127.0.0.1');
    const body = raw ? JSON.parse(raw) : undefined;
    requests.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body, headers: req.headers });

    if (url.pathname === '/health') {
      res.end(JSON.stringify({ status: 'ok', project: 'team-synergy' }));
      return;
    }
    if (url.pathname === '/auth/whoami') {
      res.end(JSON.stringify({ ok: true, data: { user_code: userCode, account: 'liam', display_name: 'Liam' } }));
      return;
    }
    if (url.pathname === '/tasks') {
      const pCode = url.searchParams.get('project_code');
      const limit = Number(url.searchParams.get('limit') ?? '500');
      const offset = Number(url.searchParams.get('offset') ?? '0');
      const filtered = pCode ? sampleTasks.filter((item) => item.project_code === pCode) : sampleTasks;
      const slice = filtered.slice(offset, offset + limit);
      res.end(JSON.stringify({ ok: true, data: slice, page: 1, total: filtered.length, has_more: offset + slice.length < filtered.length }));
      return;
    }
    if (req.method === 'PATCH' && url.pathname === `/requirements/${reqCode}`) {
      res.end(JSON.stringify({
        ok: true,
        data: {
          requirement_code: reqCode,
          title: body.title ?? '保留原标题',
          body: body.body ?? '保留原正文',
          acceptance_criteria: body.acceptance_criteria ?? [{ id: 'OLD-1', text: '旧标准' }],
          open_questions: body.open_questions ?? [],
          current_revision: 2,
        },
      }));
      return;
    }
    if (req.method === 'GET' && url.pathname === `/requirement-documents/${docCode}`) {
      res.end(JSON.stringify({
        ok: true,
        data: {
          document_code: docCode,
          project_code: projectA,
          module_code: 'M'.repeat(20),
          module_key: 'MOD',
          title: '原需求文档标题',
          summary: '原摘要',
          content: '# 原文档正文\n内容',
          keywords: ['旧词', '基线'],
          current_revision: 1,
        },
      }));
      return;
    }
    if (req.method === 'PATCH' && url.pathname === `/requirement-documents/${docCode}`) {
      res.end(JSON.stringify({ ok: true, data: { document_code: docCode, ...body, current_revision: 2 } }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ ok: false, error: { code: 'not_found', message: url.pathname } }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const apiUrl = `http://127.0.0.1:${server.address().port}`;

  writeFileSync(path.join(homeDir, 'auth.json'), JSON.stringify({
    api_url: apiUrl,
    device_token: 'a'.repeat(64),
    user_code: userCode,
    device_name: 'test-dev',
  }));
  writeFileSync(path.join(workspaceDir, '.agent', 'bound-project.yaml'), `project_code: ${projectA}\napi_url: ${apiUrl}\nbound_at: 2026-12-10T00:00:00Z\n`);

  const baseEnv = {
    TSP_HOME: homeDir,
    AGENTCTL_HOME: '',
    TSP_API_URL: '',
    ACP_API_URL: '',
    TSP_PRINCIPAL_CODE: '',
    ACP_PRINCIPAL_CODE: '',
    TSP_DEVICE_TOKEN: '',
    ACP_DEVICE_TOKEN: '',
    ACP_TOKEN: '',
    TSP_TOKEN: '',
    TSP_TIMING: '',
  };

  // 1. task list --project + --limit + default compact summary vs --verbose + --timing
  const compactRes = await runNodeCli(['--timing', 'task', 'list', '--project', projectA, '--limit', '1'], baseEnv, workspaceDir);
  assert.equal(compactRes.code, 0, compactRes.stderr + compactRes.stdout);
  const compactJson = JSON.parse(compactRes.stdout);
  assert.equal(compactJson.ok, true);
  assert.equal(compactJson.data.length, 1);
  assert.equal(compactJson.data[0].project_code, projectA);
  assert.equal(compactJson.data[0].acceptance_count, 2);
  assert.equal('brief' in compactJson.data[0], false);
  assert.equal('acceptance' in compactJson.data[0], false);
  assert.match(compactRes.stderr, /\[tsp timing\] total=/);
  assert.match(compactRes.stderr, /GET \/tasks\?/);

  const verboseRes = await runNodeCli(['task', 'list', '--project', projectA, '--verbose'], baseEnv, workspaceDir);
  assert.equal(verboseRes.code, 0, verboseRes.stderr);
  const verboseJson = JSON.parse(verboseRes.stdout);
  assert.equal(verboseJson.data.length, 2);
  assert.match(verboseJson.data[0].brief, /超长任务正文/);
  assert.equal(verboseJson.data[0].acceptance.length, 2);

  // 2. requirement update partial update without --title (4RGB11XQKSJ1QT0PAS8D) + --input-file / --body-file
  const partialReq = await runNodeCli([
    'requirement', 'update', reqCode,
    '--body', '仅更新正文含 --timing 与空格',
    '--open-questions', '[]',
  ], baseEnv, workspaceDir);
  assert.equal(partialReq.code, 0, partialReq.stdout + partialReq.stderr);
  const partialJson = JSON.parse(partialReq.stdout);
  assert.equal(partialJson.data.title, '保留原标题');
  assert.equal(partialJson.data.body, '仅更新正文含 --timing 与空格');
  const lastPatchReq = requests.findLast((r) => r.method === 'PATCH' && r.path === `/requirements/${reqCode}`);
  assert.equal('title' in lastPatchReq.body, false);

  const inputFile = path.join(root, 'req-input.json');
  writeFileSync(inputFile, JSON.stringify({
    body: '来自 input-file 的正文含 --workspace --assigned-to',
    acceptance_criteria: [{ id: 'CLI-1', text: '包含 --timing 与 空格 的验收项' }],
    open_questions: [],
  }));
  const fileReq = await runNodeCli(['requirement', 'update', reqCode, '--input-file', inputFile], baseEnv, workspaceDir);
  assert.equal(fileReq.code, 0, fileReq.stdout + fileReq.stderr);
  assert.equal(JSON.parse(fileReq.stdout).data.acceptance_criteria[0].id, 'CLI-1');

  const emptyReq = await runNodeCli(['requirement', 'update', reqCode], baseEnv, workspaceDir);
  assert.equal(emptyReq.code, 1);
  assert.equal(JSON.parse(emptyReq.stdout).error.code, 'validation_failed');

  // 3. requirement-doc revise partial update (inherits module_code + human module_key/title/summary/keywords) + BOM-stripped --body-file + empty-revise guard
  const mdFile = path.join(root, 'revise.md');
  writeFileSync(mdFile, '\uFEFF# 更新后的正文\n新增章节');
  const docRevise = await runNodeCli([
    'requirement-doc', 'revise', docCode,
    '--body-file', mdFile,
    '--change', '仅更新文档正文',
  ], baseEnv, workspaceDir);
  assert.equal(docRevise.code, 0, docRevise.stdout + docRevise.stderr);
  const docJson = JSON.parse(docRevise.stdout);
  assert.equal(docJson.data.title, '原需求文档标题');
  assert.equal(docJson.data.summary, '原摘要');
  assert.equal(docJson.data.module_code, 'M'.repeat(20));
  assert.equal(docJson.data.module_key, 'MOD');
  assert.deepEqual(docJson.data.keywords, ['旧词', '基线']);
  assert.equal(docJson.data.content.startsWith('# 更新后的正文'), true);

  const emptyDocRevise = await runNodeCli([
    'requirement-doc', 'revise', docCode,
    '--change', '只有摘要无任何修改',
  ], baseEnv, workspaceDir);
  assert.equal(emptyDocRevise.code, 1);
  assert.equal(JSON.parse(emptyDocRevise.stdout).error.code, 'validation_failed');

  const unreadableFile = await runNodeCli([
    'requirement', 'update', reqCode,
    '--body-file', path.join(root, 'does-not-exist.md'),
  ], baseEnv, workspaceDir);
  assert.equal(unreadableFile.code, 1);
  assert.equal(JSON.parse(unreadableFile.stdout).error.code, 'input_file_unreadable');

  // 4. tsp doctor reports healthy status, duplicate PATH conflict, workspace binding, and legacy ACP_* vars
  const bin1 = path.join(root, 'bin1');
  const bin2 = path.join(root, 'bin2');
  mkdirSync(bin1, { recursive: true });
  mkdirSync(bin2, { recursive: true });
  const shimName = process.platform === 'win32' ? 'tsp.cmd' : 'tsp';
  writeFileSync(path.join(bin1, shimName), 'stub');
  writeFileSync(path.join(bin2, shimName), 'stub');
  const doctorRes = await runNodeCli(['doctor'], {
    ...baseEnv,
    PATH: [bin1, bin2, process.env.PATH ?? ''].join(path.delimiter),
    ACP_API_URL: apiUrl,
  }, workspaceDir);
  assert.equal(doctorRes.code, 0, doctorRes.stdout + doctorRes.stderr);
  const doctor = JSON.parse(doctorRes.stdout).data;
  assert.equal(doctor.healthy, true);
  assert.equal(doctor.duplicate_conflict, true);
  assert.equal(doctor.path_binaries.length >= 2, true);
  assert.equal(doctor.connectivity.health_ok, true);
  assert.equal(doctor.connectivity.auth_ok, true);
  assert.equal(doctor.connectivity.account, 'liam');
  assert.equal(doctor.workspace.bound, true);
  assert.equal(doctor.workspace.project_code, projectA);
  assert.ok(doctor.env.legacy_env_vars.includes('ACP_API_URL'));
  assert.ok(doctor.issues.some((i) => i.code === 'duplicate_tsp_on_path'));
  assert.ok(doctor.issues.some((i) => i.code === 'legacy_env_vars_in_use'));

  // 4b. tsp doctor without any API URL (even when TSP_TOKEN is set) reports healthy=false and api_url_missing
  const emptyHome = path.join(root, 'empty-home');
  const unboundDir = path.join(root, 'unbound-dir');
  mkdirSync(emptyHome, { recursive: true });
  mkdirSync(unboundDir, { recursive: true });
  const missingApiDoctor = await runNodeCli(['doctor', '--offline'], {
    ...baseEnv,
    TSP_HOME: emptyHome,
    TSP_TOKEN: 'secret-token',
  }, unboundDir);
  assert.equal(missingApiDoctor.code, 0, missingApiDoctor.stdout + missingApiDoctor.stderr);
  const missingApiData = JSON.parse(missingApiDoctor.stdout).data;
  assert.equal(missingApiData.healthy, false);
  assert.ok(missingApiData.issues.some((i) => i.code === 'api_url_missing'));

  // 4c. tsp doctor redacts credentials if TSP_API_URL contains user:pass@
  const secretUrlDoctor = await runNodeCli(['doctor', '--offline'], {
    ...baseEnv,
    TSP_HOME: emptyHome,
    TSP_API_URL: 'https://user:supersecret@example.com/api',
  }, unboundDir);
  assert.equal(secretUrlDoctor.code, 0);
  assert.equal(secretUrlDoctor.stdout.includes('supersecret'), false);

  // 5. Legacy ACP_* / AGENTCTL_HOME env vars are no longer read (TSP_* only)
  const legacyIgnoredRes = await runNodeCli(['doctor', '--offline'], {
    ...baseEnv,
    TSP_HOME: emptyHome,
    AGENTCTL_HOME: homeDir,
    ACP_API_URL: apiUrl,
    ACP_PRINCIPAL_CODE: userCode,
  }, unboundDir);
  assert.equal(legacyIgnoredRes.code, 0, legacyIgnoredRes.stdout + legacyIgnoredRes.stderr);
  const legacyIgnoredData = JSON.parse(legacyIgnoredRes.stdout).data;
  assert.equal(legacyIgnoredData.healthy, false);
  assert.ok(legacyIgnoredData.issues.some((i) => i.code === 'api_url_missing'));
  assert.ok(legacyIgnoredData.issues.some((i) => i.code === 'legacy_env_vars_in_use'));
  assert.ok(legacyIgnoredData.env.legacy_env_vars.includes('ACP_API_URL'));
  assert.ok(legacyIgnoredData.env.legacy_env_vars.includes('AGENTCTL_HOME'));

  // 6. TSP_API_URL + TSP_PRINCIPAL_CODE work cleanly even when stale ACP_* exist
  const whoamiRes = await runNodeCli(['whoami'], {
    ...baseEnv,
    TSP_API_URL: apiUrl,
    TSP_PRINCIPAL_CODE: userCode,
    ACP_API_URL: 'http://legacy.invalid',
    ACP_PRINCIPAL_CODE: 'LEGACY'.padEnd(20, '0'),
  }, workspaceDir);
  assert.equal(whoamiRes.code, 0);
  const whoamiJson = JSON.parse(whoamiRes.stdout).data;
  assert.equal(whoamiJson.api_url, apiUrl);
  assert.equal(whoamiJson.principal_code, userCode);
});

test('Windows tsp.ps1 shim forwards JSON with spaces and --flag tokens intact without cmd.exe or PS 5.1 quote splitting', { skip: process.platform !== 'win32' }, async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'tsp-ps-shim-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let receivedPatchBody = null;
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    receivedPatchBody = raw ? JSON.parse(raw) : null;
    res.end(JSON.stringify({ ok: true, data: { requirement_code: reqCode, ...receivedPatchBody } }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const apiUrl = `http://127.0.0.1:${server.address().port}`;

  const shimPath = path.join(root, 'tsp.ps1');
  writeFileSync(
    shimPath,
    [
      "$ErrorActionPreference = 'Stop'",
      '$tspParts = New-Object System.Collections.Generic.List[string]',
      'for ($i = 0; $i -lt $args.Count; $i++) {',
      '  $tspItem = $args[$i]',
      "  $tspVal = if ($tspItem -is [System.Array]) { ($tspItem | ForEach-Object { [string]$_ }) -join ',' } else { [string]$tspItem }",
      '  $tspParts.Add((ConvertTo-Json -Compress -InputObject $tspVal))',
      '}',
      '$tspPrev = $env:TSP_ARGV_JSON',
      'try {',
      "  $env:TSP_ARGV_JSON = '[' + ($tspParts -join ',') + ']'",
      `  & '${process.execPath.replace(/'/g, "''")}' '${cli.replace(/'/g, "''")}'`,
      '  exit $LASTEXITCODE',
      '} finally {',
      '  if ($null -eq $tspPrev) { Remove-Item Env:TSP_ARGV_JSON -ErrorAction SilentlyContinue }',
      '  else { $env:TSP_ARGV_JSON = $tspPrev }',
      '}',
      '',
    ].join('\r\n'),
    'utf8',
  );
  const payloadWithSpaces = JSON.stringify([{ id: 'CLI-1', text: '支持 --timing --workspace --assigned-to <tag> & 空格与引号' }]);
  const result = await new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', [
      '-NoProfile',
      '-ExecutionPolicy', 'Bypass',
      '-Command',
      `& '${shimPath.replace(/'/g, "''")}' requirement update ${reqCode} --body '含 --timing 空格正文' --acceptance $env:TEST_JSON --open-questions '[]'`,
    ], {
      windowsHide: true,
      env: { ...process.env, TSP_API_URL: apiUrl, TSP_PRINCIPAL_CODE: userCode, TEST_JSON: payloadWithSpaces },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, stdout, stderr }));
  });
  assert.equal(result.code, 0, result.stderr + result.stdout);
  assert.equal(JSON.parse(result.stdout).ok, true);
  assert.deepEqual(receivedPatchBody, {
    body: '含 --timing 空格正文',
    acceptance_criteria: [{ id: 'CLI-1', text: '支持 --timing --workspace --assigned-to <tag> & 空格与引号' }],
    open_questions: [],
  });

  // Unquoted comma-separated values in PowerShell (e.g., --keywords alpha,beta,gamma) stay comma-joined rather than space-joined
  const docServer = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    if (req.method === 'GET') {
      res.end(JSON.stringify({ ok: true, data: { document_code: docCode, module_code: 'M'.repeat(20), module_key: 'MOD', title: 'T', summary: 'S', content: 'C', keywords: [], current_revision: 1 } }));
      return;
    }
    const body = raw ? JSON.parse(raw) : {};
    res.end(JSON.stringify({ ok: true, data: body }));
  });
  docServer.listen(0, '127.0.0.1');
  await once(docServer, 'listening');
  t.after(() => docServer.close());
  const commaRes = await new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', [
      '-NoProfile',
      '-ExecutionPolicy', 'Bypass',
      '-Command',
      `& '${shimPath.replace(/'/g, "''")}' requirement-doc revise ${docCode} --keywords alpha,beta,gamma --change '测试未加引号逗号参数'`,
    ], {
      windowsHide: true,
      env: { ...process.env, TSP_API_URL: `http://127.0.0.1:${docServer.address().port}`, TSP_PRINCIPAL_CODE: userCode },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, stdout, stderr }));
  });
  assert.equal(commaRes.code, 0, commaRes.stderr + commaRes.stdout);
  assert.deepEqual(JSON.parse(commaRes.stdout).data.keywords, ['alpha', 'beta', 'gamma']);
});
