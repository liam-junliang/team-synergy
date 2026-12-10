import { test } from 'node:test';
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

function runCli(args, env = {}, cwd) {
  return new Promise((resolve) => {
    const cleanEnv = { ...process.env };
    for (const key of Object.keys(cleanEnv)) {
      if (key.startsWith('TSP_') || key.startsWith('ACP_') || key === 'AGENTCTL_HOME') delete cleanEnv[key];
    }
    const child = spawn(process.execPath, [CLI_ENTRY, ...args], {
      cwd,
      env: { ...cleanEnv, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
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
            { requirement_code: CODE_REQ_2, title: 'Req 2', body: 'Body 2', revision: 2, acceptance_criteria: [{ id: 'R2-1', text: 'Check 2' }], open_questions: [], document_code: CODE_DOC_2 },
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
      res.end(JSON.stringify({ ok: true, data: [] }));
      return;
    }
    if (req.method === 'GET' && url.pathname === `/projects/${CODE_PROJECT}/handoff`) {
      res.end(JSON.stringify({ ok: true, data: { folders: [], documents: [] } }));
      return;
    }
    if (req.method === 'GET' && url.pathname === `/requirement-documents/${CODE_DOC_1}`) {
      res.end(JSON.stringify({ ok: true, data: { document_code: CODE_DOC_1, module_key: 'core', title: 'Doc 1', state: 'approved', current_revision: 1, summary: 'S1', content: '# Doc 1' } }));
      return;
    }
    if (req.method === 'GET' && url.pathname === `/requirement-documents/${CODE_DOC_2}`) {
      res.end(JSON.stringify({ ok: true, data: { document_code: CODE_DOC_2, module_key: 'cli', title: 'Doc 2', state: 'approved', current_revision: 1, summary: 'S2', content: '# Doc 2' } }));
      return;
    }
    if (req.method === 'POST' && url.pathname === `/tasks/${CODE_TASK}/claim`) {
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
    const brief = readFileSync(attached.pack, 'utf8');
    assert.match(brief, /Req 1/);
    assert.match(brief, /Req 2/);
    assert.match(brief, new RegExp(CODE_DOC_1));
    assert.match(brief, new RegExp(CODE_DOC_2));
    assert.equal(existsSync(path.join(path.dirname(attached.pack), 'requirements', `${CODE_DOC_1}.md`)), true);
    assert.equal(existsSync(path.join(path.dirname(attached.pack), 'requirements', `${CODE_DOC_2}.md`)), true);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
