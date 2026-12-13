import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createServer } from 'node:http';
import { bindProject } from '../dist/project-binding.js';
import { skillPackageHash } from '../dist/skill-sync.js';
import { eq } from 'drizzle-orm';
import { createWorkspace } from '@team-synergy/integrations';
import { schema } from '@team-synergy/persistence';
import {
  createHttpTestContext,
  insertMember,
  insertProject,
  insertTeam,
  insertUser,
  testCode,
} from './http-test-helpers.mjs';

async function seedAssignedRunTask(db, taskCode = testCode(210), status = 'assigned') {
  const team = await insertTeam(db, { code: testCode(200) });
  const owner = await insertUser(db, { code: testCode(201), legacyCode: 'owner', account: 'owner', displayName: 'o' });
  const builder = await insertUser(db, { code: testCode(202), legacyCode: 'builder', account: 'builder', displayName: 'b' });
  const project = await insertProject(db, { code: testCode(203), legacyCode: 'PROJECT-RUN', teamId: team.id });
  await insertMember(db, { principalId: owner.id, projectId: project.id, role: 'owner', displayName: 'o' });
  await insertMember(db, { principalId: builder.id, projectId: project.id, role: 'member', displayName: 'b' });

  const [overview] = await db.insert(schema.projectDocuments).values({
    code: testCode(204),
    project_id: project.id,
    title: 'Run 项目文档',
    content: '# 运行上下文\n\n执行器可以通过环境变量读取本文件。',
    revision: 1,
    created_by: owner.id,
    created_at: 't0',
    updated_by: owner.id,
    updated_at: 't0',
  }).returning();
  await db.update(schema.projects).set({ overview_document_id: overview.id }).where(eq(schema.projects.id, project.id));

  const [feature] = await db.insert(schema.features).values({
    code: testCode(205),
    legacy_code: 'FEATURE-1',
    project_id: project.id,
    title: 'f',
    status: 'active',
  }).returning();

  const [document] = await db.insert(schema.requirementDocuments).values({
    code: testCode(206),
    legacy_code: 'RDOC-RUN',
    project_id: project.id,
    module_key: 'RUN',
    title: '执行器需求',
    current_revision: 1,
    state: 'active',
    owner_principal_id: owner.id,
    created_at: 't0',
    updated_at: 't0',
  }).returning();

  await db.insert(schema.requirementDocumentRevisions).values({
    code: testCode(207),
    document_id: document.id,
    revision: 1,
    summary: '执行器所需需求上下文',
    content: '# 执行器需求\n\n读取任务关联的完整需求正文。',
    keywords: JSON.stringify(['执行器', '上下文']),
    change_summary: 'initial',
    created_by: owner.id,
    created_at: 't0',
  });

  const [requirement] = await db.insert(schema.requirements).values({
    code: testCode(208),
    legacy_code: 'REQ-RUN',
    feature_id: feature.id,
    document_id: document.id,
    title: '注入需求上下文',
    current_revision: 1,
    state: 'confirmed',
    owner_principal_id: owner.id,
  }).returning();

  await db.insert(schema.requirementRevisions).values({
    code: testCode(209),
    requirement_id: requirement.id,
    revision: 1,
    summary: '注入需求上下文',
    acceptance_criteria: JSON.stringify([{ id: 'AC-REQ-1', text: '执行器可读取需求文档' }]),
    open_questions: JSON.stringify([]),
    created_at: 't0',
  });

  const [task] = await db.insert(schema.tasks).values({
    code: taskCode,
    legacy_code: status === 'draft' ? 'TASK-DRAFT' : 'TASK-RUN',
    feature_id: feature.id,
    title: 'run loop',
    profile: 'builder',
    source: 'requirement',
    requirement_id: requirement.id,
    status,
    assignee_principal_id: status === 'assigned' ? builder.id : null,
    acceptance: JSON.stringify([{ id: 'AC-1', text: '执行循环' }]),
    base_snapshot: status === 'assigned' ? 1 : 0,
    created_at: '2026-01-01T00:00:00.000Z',
  }).returning();

  return { owner, builder, project, task, document, requirement };
}

test('run：claim → 执行命令 → 收尾检查全部经 HTTP', async t => {
  const ctx = await createHttpTestContext(import.meta.url);
  const fixture = await seedAssignedRunTask(ctx.db, testCode(210));
  const repoDir = ctx.makeRepo();
  const calls = [];
  const unrelated = createServer((request, response) => {
    calls.push(request.url);
    response.end(JSON.stringify({ ok: false, error: { code: 'unrelated', message: 'do not call' } }));
  });
  await new Promise(resolve => unrelated.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => unrelated.close(resolve)));
  bindProject(ctx.tmp, testCode(299), 'http://127.0.0.1:' + unrelated.address().port);
  try {
    const command = `node -e "const fs=require('node:fs');fs.copyFileSync(process.env.TSP_PROJECT_DOCUMENT_PATH,'seen-project-document.md');fs.copyFileSync(process.env.TSP_REQUIREMENTS_INDEX_PATH,'seen-requirements-index.md');fs.copyFileSync(process.env.TSP_REQUIREMENT_DOCUMENT_PATH,'seen-requirement-document.md');fs.writeFileSync('executed.txt','executed')"`;
    const result = await ctx.runCli(
      ['task', 'run', fixture.task.code, '--profile', 'builder', '--repo', repoDir, '--command', command],
      { TSP_PRINCIPAL_CODE: fixture.builder.code }, { cwd: ctx.tmp },
    );
    assert.equal(result.status, 0, `${result.out}\n${result.err}`);
    const envelope = JSON.parse(result.out);
    assert.equal(envelope.ok, true, result.out);
    assert.match(envelope.data.run_code, /^[0-9A-HJKMNP-TV-Z]{20}$/);
    assert.ok(existsSync(path.join(envelope.data.workspace_root, 'repo', 'executed.txt')));
    assert.equal(envelope.data.project_code, fixture.project.code);
    assert.ok(existsSync(envelope.data.project_document));
    assert.ok(existsSync(envelope.data.handoff_index));
    assert.equal(envelope.data.handoff_documents.length, 1);
    assert.match(readFileSync(envelope.data.handoff_documents[0], 'utf8'), /运行上下文/);
    assert.match(readFileSync(path.join(envelope.data.workspace_root, 'repo', 'seen-project-document.md'), 'utf8'), /执行器可以通过环境变量读取/);
    assert.match(readFileSync(path.join(envelope.data.workspace_root, 'repo', 'seen-requirements-index.md'), 'utf8'), /执行器需求/);
    assert.match(readFileSync(path.join(envelope.data.workspace_root, 'repo', 'seen-requirement-document.md'), 'utf8'), /读取任务关联的完整需求正文/);
    assert.ok(envelope.data.wrap_up.dirty_files.some((item) => item.includes('executed.txt')));
    assert.ok(envelope.data.wrap_up.next[0].includes(`tsp task submit ${fixture.task.code}`));
    assert.ok(envelope.data.wrap_up.next[0].includes(`--run-code ${envelope.data.run_code}`));
    assert.ok(existsSync(envelope.data.brief));
    assert.match(readFileSync(envelope.data.brief, 'utf8'), /Status: `running`/);
    assert.equal(envelope.data.task_status, 'running');
    assert.deepEqual(calls, [], 'claim cannot refresh guidance of a project bound to the working directory');
  } finally {
    await ctx.cleanup();
  }
});

test('run：执行器失败返回 executor_failed，Run 工作区保留', async () => {
  const ctx = await createHttpTestContext(import.meta.url);
  const fixture = await seedAssignedRunTask(ctx.db, testCode(211));
  const repoDir = ctx.makeRepo('repo-fail');
  try {
    const result = await ctx.runCli(
      ['task', 'run', fixture.task.code, '--profile', 'builder', '--repo', repoDir, '--command', 'node -e "process.exit(3)"'],
      { TSP_PRINCIPAL_CODE: fixture.builder.code },
    );
    const envelope = JSON.parse(result.out);
    assert.equal(envelope.ok, false);
    assert.equal(envelope.error.code, 'executor_failed');
  } finally {
    await ctx.cleanup();
  }
});

for (const mismatch of ['project', 'site']) {
  test(`task attach rejects an inherited ${mismatch} mismatch before claiming or writing a Run`, async t => {
    const ctx = await createHttpTestContext(import.meta.url);
    t.after(ctx.cleanup);
    const { task, builder, project } = await seedAssignedRunTask(ctx.db);
    const repo = ctx.makeRepo('shared repo');
    const workspace = path.join(repo, 'src');
    mkdirSync(workspace);
    const current = ctx.makeRepo('caller');
    bindProject(current, project.code, ctx.apiUrl);
    const otherSite = mismatch === 'site';
    const binding = bindProject(repo, otherSite ? project.code : testCode(299), otherSite ? ctx.apiUrl + '/other-site' : ctx.apiUrl);
    const before = readFileSync(binding.path);
    const flags = otherSite ? ['--workspace', path.relative(current, workspace)] : [];
    const result = await ctx.runCli(['task', 'attach', task.code, '--profile', 'builder', ...flags],
      { TSP_PRINCIPAL_CODE: builder.code }, { cwd: otherSite ? current : workspace });
    const [unchanged] = await ctx.db.select().from(schema.tasks).where(eq(schema.tasks.id, task.id));
    assert.equal(unchanged.status, 'assigned');
    assert.equal(unchanged.base_snapshot, task.base_snapshot);
    assert.equal((await ctx.db.select().from(schema.runs)).length, 0);
    assert.equal(result.status, 1);
    const { error } = JSON.parse(result.out);
    assert.equal(error.code, 'project_binding_conflict');
    assert.equal(error.details.api_changed, otherSite);
    assert.equal(error.details.requested_project_code, project.code);
    assert.match(error.message, /tsp project current/);
    assert.match(error.message, /--workspace/);
    assert.doesNotMatch(error.message, /--check|--replace/);
    if (otherSite) assert.match(error.message, /tsp auth status/);
    assert.deepEqual(readFileSync(binding.path), before);
    assert.equal(existsSync(path.join(workspace, '.agent')), false);
  });
}

test('task attach rejects a redirected workspace before the Run skill directory would fail', async t => {
  const ctx = await createHttpTestContext(import.meta.url);
  t.after(ctx.cleanup);
  const { task, builder } = await seedAssignedRunTask(ctx.db);
  const repo = ctx.makeRepo();
  const alias = path.join(ctx.tmp, 'linked');
  symlinkSync(repo, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const result = await ctx.runCli(['task', 'attach', task.code, '--profile', 'builder', '--workspace', alias],
    { TSP_PRINCIPAL_CODE: builder.code }, { cwd: ctx.tmp });
  assert.equal((await ctx.db.select().from(schema.runs)).length, 0);
  assert.equal(JSON.parse(result.out).error.code, 'skill_symlink_forbidden');
  assert.equal(existsSync(path.join(repo, '.agent')), false);
});

test('task attach rechecks the workspace when its binding changes during project reads', async t => {
  const ctx = await createHttpTestContext(import.meta.url);
  t.after(ctx.cleanup);
  const { task, builder, project } = await seedAssignedRunTask(ctx.db);
  const proxy = await interruptClaim(t, ctx, 'disconnect');
  const repo = ctx.makeRepo();
  bindProject(repo, project.code, proxy.url);
  proxy.state.onHome = () => bindProject(repo, testCode(299), proxy.url, { replace: project.code });
  const result = await ctx.runCli(['task', 'attach', task.code, '--profile', 'builder'],
    { TSP_PRINCIPAL_CODE: builder.code, TSP_API_URL: proxy.url }, { cwd: repo });
  assert.equal(proxy.state.claims.length, 0);
  assert.equal(JSON.parse(result.out).error.code, 'project_binding_conflict');
  assert.equal(existsSync(path.join(repo, '.agent', 'runs')), false);
});

for (const [event, change, reason] of [
  ['onTask', 'binding removed', 'project_binding_conflict'],
  ['onHome', 'HEAD changed', 'task_attachment_git_mismatch'],
  ['onSkills', 'HEAD changed', 'task_attachment_git_mismatch'],
  ['onSkills', 'binding removed', 'project_binding_conflict'],
  ['onSkills', 'checkout moved', 'task_attachment_workspace_mismatch'],
  ['onSkills', 'checkout replaced', 'task_attachment_workspace_mismatch'],
  ['onSkills', 'manual brief', 'task_attachment_exists'],
]) {
  test(`task attach checks the original checkout after ${event}: ${change}`, async t => {
    const ctx = await createHttpTestContext(import.meta.url);
    t.after(ctx.cleanup);
    const { task, builder, project } = await seedAssignedRunTask(ctx.db);
    const proxy = await interruptClaim(t, ctx);
    const repo = ctx.makeRepo('original checkout');
    const moved = path.join(ctx.tmp, 'moved checkout');
    const runs = path.join(repo, '.agent', 'runs');
    const binding = bindProject(repo, project.code, proxy.url);
    let manual;
    proxy.state[event] = () => {
      if (change === 'binding removed') renameSync(binding.path, binding.path + '.backup');
      if (change === 'HEAD changed') execFileSync('git', ['-C', repo, 'commit', '--allow-empty', '-m', 'Change'], { stdio: 'ignore' });
      if (change.startsWith('checkout')) {
        renameSync(repo, moved);
        if (change === 'checkout replaced') {
          execFileSync('git', ['clone', '--quiet', moved, repo], { stdio: 'ignore' });
          bindProject(repo, project.code, proxy.url);
        }
      }
      if (change === 'manual brief') {
        const state = path.join(runs, proxy.state.claims[0].run_code, 'project-state');
        mkdirSync(state, { recursive: true });
        manual = path.join(state, 'brief.md');
        writeFileSync(manual, 'manual brief');
      }
    };
    const result = await ctx.runCli(['task', 'attach', task.code, '--profile', 'builder', '--workspace', repo],
      { TSP_PRINCIPAL_CODE: builder.code, TSP_API_URL: proxy.url }, { cwd: ctx.tmp });
    assert.equal(result.status, 1, result.out + result.err);
    const { error } = JSON.parse(result.out);
    const claimed = event === 'onSkills';
    const records = await ctx.db.select().from(schema.runs);
    assert.equal(proxy.state.claims.length, claimed ? 1 : 0);
    assert.equal(error.code, claimed ? 'claim_context_failed' : reason);
    if (claimed) {
      const [{ run_code, workspace_code }] = proxy.state.claims;
      assert.equal(error.details.cause, reason);
      assert.equal(error.details.run_code, run_code);
      assert.equal(error.details.workspace_code, workspace_code);
      assert.deepEqual(records.map(run => [run.code, run.status]), [[run_code, 'active']]);
      if (!manual) assert.ok(error.message.includes(`tsp task recover ${task.code} --run-code ${run_code} --workspace .`));
    } else assert.equal(records.length, 0);
    if (manual) {
      assert.equal(readFileSync(manual, 'utf8'), 'manual brief');
      assert.deepEqual(readdirSync(path.dirname(path.dirname(manual))), ['project-state']);
      assert.doesNotMatch(error.message, /tsp task recover/);
    } else assert.equal(existsSync(runs), false);
    if (change === 'checkout moved') assert.equal(existsSync(repo), false);
    assert.equal(existsSync(path.join(moved, '.agent', 'runs')), false);
  });
}

test('task attach stages a complete pack so a render failure can recover the original Run', async t => {
  const ctx = await createHttpTestContext(import.meta.url);
  t.after(ctx.cleanup);
  const { task, builder, project } = await seedAssignedRunTask(ctx.db);
  await ctx.db.insert(schema.devices).values({ principal_id: builder.id, device_name: 'Attachment retry',
    credential_hash: createHash('sha256').update(builder.code).digest('hex'), created_at: '2026-11-12T00:00:00Z' });
  const proxy = await interruptClaim(t, ctx);
  const repo = ctx.makeRepo();
  const env = { TSP_DEVICE_TOKEN: builder.code, TSP_API_URL: proxy.url };
  bindProject(repo, project.code, proxy.url);
  // Truncated HTML causes rendering to fail after the skills and document copies have been written.
  proxy.state.onTask = data => { data.design_prototypes = [{ prototype_code: testCode(299), title: 'Incomplete', content_kind: 'html' }]; };
  const initial = await ctx.runCli(['task', 'attach', task.code, '--profile', 'builder'], env, { cwd: repo });
  assert.equal(initial.status, 1, initial.out + initial.err);
  const { error } = JSON.parse(initial.out);
  assert.equal(error.code, 'claim_context_failed');
  const [{ run_code }] = proxy.state.claims;
  assert.equal(error.details.run_code, run_code);
  const runs = path.join(repo, '.agent', 'runs');
  assert.deepEqual(readdirSync(runs), []);
  proxy.state.onTask = undefined;
  const recovered = await ctx.runCli(['task', 'recover', task.code, '--run-code', run_code, '--workspace', repo], env, { cwd: ctx.tmp });
  assert.equal(recovered.status, 0, recovered.out + recovered.err);
  assert.deepEqual(readdirSync(runs), [run_code]);
  assert.ok(existsSync(JSON.parse(recovered.out).data.pack));
  assert.equal(proxy.state.claims.length, 1);
});

for (const change of ['project', 'site', 'manifest']) {
  test(`task attach keeps a single recoverable Run without writing after a late ${change} change`, async t => {
    const ctx = await createHttpTestContext(import.meta.url);
    t.after(ctx.cleanup);
    const { task, builder, project } = await seedAssignedRunTask(ctx.db);
    const proxy = await interruptClaim(t, ctx, change === 'project' ? 'disconnect' : undefined);
    const repo = ctx.makeRepo();
    const binding = bindProject(repo, project.code, proxy.url);
    let expected;
    proxy.state.onSkills = manifest => {
      if (change === 'manifest') manifest.project_code = testCode(299);
      else bindProject(repo, change === 'project' ? testCode(299) : project.code,
        change === 'site' ? proxy.url + '/other-site' : proxy.url, { replace: project.code });
      expected = readFileSync(binding.path);
    };
    const result = await ctx.runCli(['task', 'attach', task.code, '--profile', 'builder'],
      { TSP_PRINCIPAL_CODE: builder.code, TSP_API_URL: proxy.url }, { cwd: repo });
    assert.equal(proxy.state.claims.length, 1);
    assert.equal(proxy.state.reads, change === 'project' ? 1 : 0);
    const [{ run_code, workspace_code }] = proxy.state.claims;
    const runs = await ctx.db.select().from(schema.runs).where(eq(schema.runs.task_id, task.id));
    assert.deepEqual(runs.map(run => [run.code, run.status]), [[run_code, 'active']]);
    assert.deepEqual(readFileSync(binding.path), expected);
    assert.equal(existsSync(path.join(repo, '.agent', 'runs')), false);
    assert.equal(result.status, 1);
    const { error } = JSON.parse(result.out);
    assert.equal(error.code, 'claim_context_failed');
    assert.equal(error.details.cause, change === 'manifest' ? 'skill_manifest_invalid' : 'project_binding_conflict');
    assert.equal(error.details.run_code, run_code);
    assert.equal(error.details.workspace_code, workspace_code);
    assert.match(error.message, new RegExp('tsp task status ' + task.code));
    assert.match(error.message, /不要重复领取/);
    assert.doesNotMatch(error.message, /未领取任务|--replace/);
  });
}

function privateRun(ctx, projectCode) {
  return createWorkspace({
    repoPath: ctx.makeRepo(), workspaceRoot: path.join(ctx.tmp, 'private run'), baseCommit: 'HEAD',
    meta: { project_code: projectCode, feature_code: testCode(290), task_code: testCode(291), run_code: testCode(292),
      workspace_code: testCode(293), agent_profile: 'builder', project_snapshot: 1, git_base: 'HEAD' },
  });
}

async function failedAttachment(t, review = false) {
  const ctx = await createHttpTestContext(import.meta.url);
  t.after(ctx.cleanup);
  const { task, builder, project, owner } = await seedAssignedRunTask(ctx.db, testCode(210), review ? 'submitted' : 'assigned');
  for (const user of [builder, owner]) {
    await ctx.db.insert(schema.devices).values({ principal_id: user.id, device_name: 'Local recovery',
      credential_hash: createHash('sha256').update(user.code).digest('hex'), created_at: '2026-11-12T00:00:00Z' });
  }
  const proxy = await interruptClaim(t, ctx);
  const repo = ctx.makeRepo('shared checkout');
  const env = { TSP_DEVICE_TOKEN: builder.code, TSP_API_URL: proxy.url };
  const cwd = { cwd: ctx.tmp };
  if (review) bindProject(repo, project.code, proxy.url);
  proxy.state.onSkills = manifest => {
    if (review) bindProject(repo, testCode(299), proxy.url, { replace: project.code });
    else manifest.project_code = testCode(299);
  };
  const prior = await ctx.runCli(['task', 'attach', task.code, '--profile', review ? 'verifier' : 'builder', '--workspace', repo], env, cwd);
  const { error } = JSON.parse(prior.out);
  assert.equal(error.code, 'claim_context_failed', prior.out + prior.err);
  const { run_code: runCode, workspace_code: workspaceCode } = error.details;
  const runDir = path.join(repo, '.agent', 'runs', runCode);
  assert.equal(existsSync(runDir), false);
  if (review) bindProject(repo, project.code, proxy.url, { replace: testCode(299) });
  proxy.state.onSkills = undefined;
  proxy.state.methods.length = 0;
  const command = ['task', 'recover', task.code, '--run-code', runCode, '--workspace', repo];
  const recover = (args = command, overrides = {}) => ctx.runCli(args, { ...env, ...overrides }, cwd);
  return { ctx, task, builder, project, owner, proxy, repo, runCode, workspaceCode, runDir, command, recover, error };
}

for (const review of [false, true]) {
  test(`task recover prepares the missing ${review ? 'review' : 'implementation'} context once without claiming or executing`, async t => {
    const { repo, runDir, runCode, workspaceCode, task, project, proxy, recover, error } = await failedAttachment(t, review);
    const binding = bindProject(repo, project.code, proxy.url);
    const previous = readFileSync(binding.path);
    const gitHead = () => execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
    const head = gitHead();
    writeFileSync(path.join(repo, 'README.md'), 'Manual checkout change');
    const result = await recover();
    assert.equal(result.status, 0, result.out + result.err);
    const { data } = JSON.parse(result.out);
    assert.equal(data.run_code, runCode);
    assert.equal(data.workspace_code, workspaceCode);
    assert.equal(data.verification_run, review);
    assert.equal(data.pack, path.join(runDir, 'project-state', 'brief.md'));
    assert.match(readFileSync(data.pack, 'utf8'), review ? /tsp task verify/ : /tsp task submit/);
    assert.equal(JSON.parse(readFileSync(path.join(runDir, '.tsp', 'skills.lock.json'))).project_code, project.code);
    assert.ok(error.message.includes(`tsp task recover ${task.code} --run-code ${runCode} --workspace .`));
    writeFileSync(data.pack, 'Manual context change');
    const repeated = await recover();
    assert.equal(JSON.parse(repeated.out).error.code, 'task_recovery_exists');
    assert.equal(readFileSync(data.pack, 'utf8'), 'Manual context change');
    assert.equal(readFileSync(path.join(repo, 'README.md'), 'utf8'), 'Manual checkout change');
    assert.equal(gitHead(), head);
    assert.deepEqual(readFileSync(binding.path), previous);
    assert.deepEqual(readdirSync(path.dirname(runDir)), [runCode]);
    assert.equal(proxy.state.claims.length, 1);
    assert.deepEqual([...new Set(proxy.state.methods)], ['GET']);
  });
}

test('task recover requires explicit local inputs, a matching binding, an authenticated owner and the original workspace', async t => {
  const { ctx, repo, runDir, task, project, owner, builder, proxy, command, recover } = await failedAttachment(t);
  const inspect = async (args, env) => {
    const result = await recover(args, env);
    assert.equal(result.status, 1, result.out + result.err);
    assert.equal(existsSync(runDir), false);
    return JSON.parse(result.out).error;
  };
  await inspect(command.slice(0, -2));
  await inspect([...command.slice(0, 3), ...command.slice(-2)]);
  await inspect([...command, '--command', 'must-not-run']);
  const missing = await inspect();
  assert.equal(missing.code, 'project_binding_not_found');
  assert.match(missing.message, /tsp auth status/);
  assert.match(missing.message, /tsp project bind/);
  bindProject(repo, testCode(299), proxy.url);
  assert.equal((await inspect()).code, 'project_binding_conflict');
  bindProject(repo, project.code, proxy.url + '/different-site', { replace: testCode(299) });
  assert.equal((await inspect()).code, 'project_binding_conflict');
  bindProject(repo, project.code, proxy.url, { replace: project.code });
  assert.equal((await inspect(undefined, { TSP_DEVICE_TOKEN: '', TSP_PRINCIPAL_CODE: builder.code })).code, 'auth_not_logged_in');
  assert.equal((await inspect(undefined, { TSP_DEVICE_TOKEN: owner.code })).code, 'task_recovery_owner_mismatch');
  const other = ctx.makeRepo('other checkout');
  bindProject(other, project.code, proxy.url);
  assert.equal((await inspect([...command.slice(0, -1), other])).code, 'task_recovery_workspace_mismatch');
  assert.equal(existsSync(path.join(other, '.agent', 'runs')), false);
  const { workspaceRoot } = privateRun(ctx, project.code);
  assert.equal((await inspect([...command.slice(0, -1), workspaceRoot])).code, 'task_recovery_workspace_mismatch');
  assert.deepEqual(readdirSync(path.join(workspaceRoot, '.agent')), ['workspace.yaml']);
  assert.equal((await inspect(['task', 'recover', task.code, '--run-code', testCode(298), '--workspace', repo])).code, 'task_recovery_unavailable');
  execFileSync('git', ['-C', repo, 'commit', '--allow-empty', '-m', 'Local change'], { stdio: 'ignore' });
  assert.equal((await inspect()).code, 'task_recovery_git_mismatch');
  assert.deepEqual([...new Set(proxy.state.methods)], ['GET']);
  assert.equal(proxy.state.claims.length, 1);
});

test('task recover rejects late account, task, Git, project and directory changes without publishing partial files', async t => {
  const { repo, project, proxy, runDir, recover, owner } = await failedAttachment(t);
  bindProject(repo, project.code, proxy.url);
  const rejected = async code => {
    const result = await recover();
    assert.equal(result.status, 1, result.out + result.err);
    assert.equal(JSON.parse(result.out).error.code, code, result.out);
    assert.equal(existsSync(runDir), false);
    proxy.state.onTask = proxy.state.onAccount = undefined;
  };
  proxy.state.onSkills = manifest => { manifest.project_code = testCode(299); };
  await rejected('skill_manifest_invalid');
  proxy.state.onSkills = () => { proxy.state.onAccount = account => { account.user_code = owner.code; }; };
  await rejected('task_recovery_owner_mismatch');
  for (const change of [data => { data.runs[0].status = 'completed'; }, data => { data.base_snapshot++; },
    data => { data.execution_epoch++; }, data => { data.runs[0].workspace_code = testCode(299); }]) {
    proxy.state.onSkills = () => { proxy.state.onTask = change; };
    await rejected('task_recovery_unavailable');
  }
  proxy.state.onSkills = () => { proxy.state.onTask = data => { data.runs[0].workspace_path = path.join(repo, 'server-path'); }; };
  await rejected('task_recovery_workspace_mismatch');
  assert.equal(existsSync(path.join(repo, 'server-path')), false);
  proxy.state.onSkills = () => bindProject(repo, testCode(299), proxy.url, { replace: project.code });
  await rejected('project_binding_conflict');
  bindProject(repo, project.code, proxy.url, { replace: testCode(299) });
  proxy.state.onSkills = () => execFileSync('git', ['-C', repo, 'commit', '--allow-empty', '-m', 'Local change'], { stdio: 'ignore' });
  await rejected('task_recovery_git_mismatch');
  assert.deepEqual([...new Set(proxy.state.methods)], ['GET']);
  assert.equal(proxy.state.claims.length, 1);
});

test('task recover publishes verified skill files and final links only after a complete render', async t => {
  const { repo, runDir, project, proxy, recover } = await failedAttachment(t);
  bindProject(repo, project.code, proxy.url);
  const bytes = Buffer.from('---\nname: review\ndescription: Review changes\n---\nRevision 4\n');
  const files = [{ path: 'SKILL.md', content_base64: bytes.toString('base64'), size_bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex') }];
  let hash = '0'.repeat(64);
  proxy.state.onSkills = manifest => manifest.skills.push({ alias: 'review', name: 'review', description: 'Review changes',
    skill_code: testCode(297), revision: 4, scope_type: 'project', scope_code: project.code, files, package_sha256: hash });
  const failed = await recover();
  assert.equal(JSON.parse(failed.out).error.code, 'skill_hash_mismatch');
  assert.equal(existsSync(runDir), false);
  assert.deepEqual(readdirSync(path.dirname(runDir)), []);
  hash = skillPackageHash(files);
  const result = await recover();
  assert.equal(result.status, 0, result.out + result.err);
  const index = readFileSync(JSON.parse(result.out).data.skills_index, 'utf8');
  const expected = path.join(runDir, '.tsp', 'skills', 'review', 'SKILL.md');
  assert.ok(index.includes(expected.replaceAll('\\', '/')));
  assert.doesNotMatch(index, /\.recover-/);
  assert.deepEqual(readFileSync(expected), bytes);
  assert.deepEqual([...new Set(proxy.state.methods)], ['GET']);
});

test('task recover stops if a different checkout appears at the same path and commit during download', async t => {
  const { ctx, repo, project, proxy, recover } = await failedAttachment(t);
  const moved = path.join(ctx.tmp, 'original checkout');
  bindProject(repo, project.code, proxy.url);
  proxy.state.onSkills = () => {
    renameSync(repo, moved);
    execFileSync('git', ['clone', '--quiet', moved, repo], { stdio: 'ignore' });
    bindProject(repo, project.code, proxy.url);
  };
  const result = await recover();
  assert.equal(result.status, 1, result.out + result.err);
  assert.equal(JSON.parse(result.out).error.code, 'task_recovery_workspace_mismatch');
  for (const directory of [repo, moved]) assert.equal(existsSync(path.join(directory, '.agent', 'runs')), false);
  assert.equal(proxy.state.claims.length, 1);
  assert.deepEqual([...new Set(proxy.state.methods)], ['GET']);
});

test('task recover preserves files created during download and leaves only the original active Run', async t => {
  const { ctx, repo, runDir, project, proxy, recover, runCode } = await failedAttachment(t);
  bindProject(repo, project.code, proxy.url);
  proxy.state.onSkills = () => {
    mkdirSync(runDir, { recursive: true });
    writeFileSync(path.join(runDir, 'manual.txt'), 'keep me');
  };
  const result = await recover();
  assert.equal(JSON.parse(result.out).error.code, 'task_recovery_exists');
  assert.deepEqual(readdirSync(runDir), ['manual.txt']);
  assert.equal(readFileSync(path.join(runDir, 'manual.txt'), 'utf8'), 'keep me');
  assert.deepEqual((await ctx.db.select().from(schema.runs)).map(run => [run.code, run.status]), [[runCode, 'active']]);
  assert.deepEqual([...new Set(proxy.state.methods)], ['GET']);
});

for (const action of ['sync', 'attach']) {
  test(`private Run project prevents a cross-project ${action} inside its repository without a local binding`, async t => {
    const ctx = await createHttpTestContext(import.meta.url);
    t.after(ctx.cleanup);
    const { task, project, builder } = await seedAssignedRunTask(ctx.db);
    const { repoDir, workspaceRoot } = privateRun(ctx, testCode(299));
    const marker = path.join(workspaceRoot, '.agent', 'workspace.yaml');
    const before = readFileSync(marker);
    const args = action === 'sync' ? ['skill', 'sync', '--project', project.code] : ['task', 'attach', task.code, '--profile', 'builder'];
    const run = flags => ctx.runCli([...args, ...flags], { TSP_PRINCIPAL_CODE: builder.code }, { cwd: repoDir });
    const results = action === 'sync' ? [await run(['--check']), await run([])] : [await run([])];
    assert.equal((await ctx.db.select().from(schema.runs)).length, 0);
    assert.equal(existsSync(path.join(repoDir, '.tsp')), false);
    assert.equal(existsSync(path.join(repoDir, '.agent')), false);
    assert.deepEqual(readFileSync(marker), before);
    for (const result of results) {
      const { error } = JSON.parse(result.out);
      assert.equal(error.code, 'project_binding_conflict');
      assert.equal(error.details.current_project_code, testCode(299));
      assert.equal(error.details.requested_project_code, project.code);
      assert.match(error.message, /tsp workspace identify/);
      assert.match(error.message, /--workspace/);
    }
  });
}

test('private Run allows the same project and preserves unmarked worktrees and ambiguous legacy IDs', async t => {
  const ctx = await createHttpTestContext(import.meta.url);
  t.after(ctx.cleanup);
  const { task, project, builder } = await seedAssignedRunTask(ctx.db);
  const { repoDir, workspaceRoot } = privateRun(ctx, project.code);
  const marker = path.join(workspaceRoot, '.agent', 'workspace.yaml');
  const plain = path.join(ctx.tmp, 'ordinary worktree');
  execFileSync('git', ['-C', repoDir, 'worktree', 'add', '--detach', plain, 'HEAD'], { stdio: 'ignore' });
  const env = { TSP_PRINCIPAL_CODE: builder.code };
  const preview = async cwd => {
    const result = await ctx.runCli(['skill', 'sync', '--project', project.code, '--check'], env, { cwd });
    assert.equal(result.status, 0, result.out + result.err);
    assert.equal(JSON.parse(result.out).data.project_code, project.code);
    assert.equal(existsSync(path.join(cwd, '.tsp')), false);
  };
  await preview(plain);
  await preview(repoDir);
  const legacy = readFileSync(marker, 'utf8').replaceAll('_code:', '_id:').replace(project.code, testCode(299));
  writeFileSync(marker, legacy);
  await preview(repoDir);
  const attached = await ctx.runCli(['task', 'attach', task.code, '--profile', 'builder'], env, { cwd: repoDir });
  assert.equal(attached.status, 0, attached.out + attached.err);
  assert.equal(readFileSync(marker, 'utf8'), legacy);
});

test('task attach uses the selected legacy workspace over an unrelated caller and leaves its binding intact', async t => {
  const ctx = await createHttpTestContext(import.meta.url);
  t.after(ctx.cleanup);
  const { task, builder, project } = await seedAssignedRunTask(ctx.db);
  const current = ctx.makeRepo('caller');
  bindProject(current, testCode(299), ctx.apiUrl);
  const repo = ctx.makeRepo('selected repo');
  const binding = bindProject(repo, project.code, ctx.apiUrl);
  const legacy = `project_id: ${project.code}\napi_url: ${ctx.apiUrl}/\nbound_at: initial\n`;
  writeFileSync(binding.path, legacy);
  const result = await ctx.runCli(['task', 'attach', task.code, '--profile', 'builder', '--workspace', path.relative(current, repo)],
    { TSP_PRINCIPAL_CODE: builder.code }, { cwd: current });
  assert.equal(result.status, 0, result.out + result.err);
  const { data } = JSON.parse(result.out);
  assert.equal(data.workspace_root, repo);
  assert.equal(data.project_code, project.code);
  assert.equal(data.shared_workspace, true);
  const runs = path.join(repo, '.agent', 'runs');
  assert.deepEqual(readdirSync(runs), [data.run_code]);
  for (const file of [data.pack, data.project_document, data.requirements_index, data.requirement_document, data.design_index,
    data.handoff_index, ...data.handoff_documents, data.skills_index]) {
    assert.ok(file.startsWith(path.join(runs, data.run_code, 'project-state') + path.sep), file);
    assert.ok(existsSync(file), file);
  }
  assert.equal(readFileSync(binding.path, 'utf8'), legacy);
  assert.equal((await ctx.db.select().from(schema.runs)).length, 1);
});

test('task attach uses both task-pinned document revisions after later edits over the actual API', async t => {
  const ctx = await createHttpTestContext(import.meta.url);
  t.after(ctx.cleanup);
  const { owner, builder, task, document, requirement } = await seedAssignedRunTask(ctx.db);
  const [secondary] = await ctx.db.insert(schema.requirementDocuments).values({
    ...document, id: undefined, code: testCode(220), legacy_code: 'RDOC-EXTRA', module_key: 'EXTRA', title: '附加需求',
  }).returning();
  const [linked] = await ctx.db.insert(schema.requirements).values({
    ...requirement, id: undefined, code: testCode(221), legacy_code: 'REQ-EXTRA', document_id: secondary.id, title: '第二个需求点',
  }).returning();
  await ctx.db.insert(schema.requirementRevisions).values({
    code: testCode(222), requirement_id: linked.id, revision: 1, summary: '第二个需求点', acceptance_criteria: '[]', open_questions: '[]', created_at: 't0',
  });
  const revision = {
    document_id: secondary.id, code: testCode(223), revision: 1, content: '第二份旧版正文', summary: '第二份旧版摘要',
    keywords: '[]', change_summary: 'initial', created_by: owner.id, created_at: 't0',
  };
  await ctx.db.insert(schema.requirementDocumentRevisions).values(revision);
  const updated = await ctx.runCli(['task', 'update', task.code, '--requirements', [requirement.code, linked.code].join(',')],
    { TSP_PRINCIPAL_CODE: owner.code });
  assert.equal(updated.status, 0, updated.out + updated.err);
  for (const [index, doc] of [document, secondary].entries()) {
    await ctx.db.insert(schema.requirementDocumentRevisions).values({
      ...revision, code: testCode(224 + index), document_id: doc.id, revision: 2, content: '新的文档正文', summary: '新的文档摘要',
    });
    await ctx.db.update(schema.requirementDocuments).set({ current_revision: 2 }).where(eq(schema.requirementDocuments.id, doc.id));
  }
  const attached = await ctx.runCli(['task', 'attach', task.code, '--profile', 'builder', '--workspace', ctx.makeRepo()],
    { TSP_PRINCIPAL_CODE: builder.code });
  assert.equal(attached.status, 0, attached.out + attached.err);
  const data = JSON.parse(attached.out).data;
  const brief = readFileSync(data.pack, 'utf8');
  const primaryBody = readFileSync(data.requirement_document, 'utf8');
  const secondaryBody = readFileSync(path.join(path.dirname(data.requirement_document), secondary.code + '.md'), 'utf8');
  assert.match(primaryBody, /读取任务关联的完整需求正文/);
  assert.match(secondaryBody, /第二份旧版正文/);
  assert.doesNotMatch(primaryBody + secondaryBody, /新的文档正文|新的文档摘要/);
  assert.equal(brief.match(/任务固定文档版本 r1/g)?.length, 2);
  assert.equal(brief.match(/文档已有更新/g)?.length, 2);
});

test('run submits independent review instructions for a submitted task and never launches a submission automatically', async t => {
  const ctx = await createHttpTestContext(import.meta.url);
  t.after(ctx.cleanup);
  const { task, owner } = await seedAssignedRunTask(ctx.db, testCode(213), 'submitted');
  await ctx.db.update(schema.tasks).set({ requirement_id: null }).where(eq(schema.tasks.id, task.id));
  const result = await ctx.runCli([
    'task', 'run', task.code, '--profile', 'verifier', '--repo', ctx.makeRepo(),
    '--command', 'node -e "process.exit(process.env.TSP_VERIFICATION_RUN === \'1\' && !process.env.TSP_REQUIREMENT_DOCUMENT_PATH ? 0 : 1)"',
  ], { TSP_PRINCIPAL_CODE: owner.code, TSP_REQUIREMENT_DOCUMENT_PATH: 'unrelated-task.md' });
  assert.equal(result.status, 0, result.out + result.err);
  const data = JSON.parse(result.out).data;
  assert.equal(data.verification_run, true);
  assert.equal(data.task_status, 'submitted');
  assert.match(data.wrap_up.next.join(' '), new RegExp(`tsp task verify ${task.code} --run-code ${data.run_code} --evidence-result pass --acceptance-refs AC-1`));
  assert.doesNotMatch(data.wrap_up.next.join(' '), /tsp task submit|self_test/);
  assert.match(readFileSync(data.brief, 'utf8'), /Profile: `verifier`/);
  const [current] = await ctx.db.select().from(schema.tasks).where(eq(schema.tasks.id, task.id));
  assert.equal(current.status, 'submitted');
  assert.equal((await ctx.db.select().from(schema.evidences)).length, 0);
});

test('a verifier-profile assignment still gets implementation instructions and an isolated shared-workspace pack', async t => {
  const ctx = await createHttpTestContext(import.meta.url);
  t.after(ctx.cleanup);
  const { task, builder, project } = await seedAssignedRunTask(ctx.db, testCode(214));
  await ctx.db.update(schema.tasks).set({ profile: 'verifier' }).where(eq(schema.tasks.id, task.id));
  const repo = ctx.makeRepo();
  bindProject(repo, project.code, ctx.apiUrl, { schemaVersion: 2, projectWorkspaceCode: testCode(297) });
  const result = await ctx.runCli(['task', 'attach', task.code, '--profile', 'verifier', '--workspace', repo],
    { TSP_PRINCIPAL_CODE: builder.code });
  assert.equal(result.status, 0, result.out + result.err);
  const data = JSON.parse(result.out).data;
  assert.equal(data.status, 'running');
  assert.equal(data.verification_run, false);
  const brief = readFileSync(data.pack, 'utf8');
  assert.match(brief, /tsp task submit/);
  assert.doesNotMatch(brief, /tsp task verify/);
});

// Only corrupt replies *after* the real Fastify handler and PostgreSQL transaction complete.
async function interruptClaim(t, ctx, fault, readBack) {
  const state = { claims: [], reads: 0, redirected: 0, methods: [] };
  const proxy = createServer(async (request, response) => {
    state.methods.push(request.method);
    let raw = '';
    for await (const chunk of request) raw += chunk;
    if (request.url === '/redirected') {
      state.redirected++;
      response.statusCode = 409;
      return response.end('{"ok":false,"error":{"code":"claim_run_conflict","message":"already claimed"}}');
    }
    const headers = request.headers.authorization ? { authorization: request.headers.authorization }
      : { 'x-principal-code': request.headers['x-principal-code'] };
    if (raw) headers['content-type'] = 'application/json';
    const upstream = await fetch(ctx.apiUrl + request.url, { method: request.method, headers, body: raw || undefined });
    const reply = await upstream.json();
    if (request.url === '/auth/whoami' && reply.ok) state.onAccount?.(reply.data);
    if (/^\/tasks\/[^/]+$/.test(request.url) && reply.ok) state.onTask?.(reply.data);
    if (request.method === 'GET' && request.url.endsWith('/home')) state.onHome?.();
    if (request.method === 'GET' && request.url.endsWith('/skills') && reply.ok) state.onSkills?.(reply.data);
    const claimed = request.method === 'POST' && request.url.endsWith('/claim') && reply.ok;
    if (claimed) state.claims.push(JSON.parse(raw));
    if (claimed && fault) {
      if (fault === 'disconnect') return response.destroy();
      if (fault === 'redirect') {
        response.writeHead(307, { location: '/redirected' });
        return response.end();
      }
      response.statusCode = 502;
      if (fault === 'gateway-envelope') return response.end('{"ok":false,"error":{"code":"claim_run_conflict","message":"gateway"}}');
      return response.end(fault === 'html' ? '<html>blackout</html>' : '{"error":"gateway error"}');
    }
    if (state.claims.length && /^\/tasks\/[^/]+$/.test(request.url)) {
      state.reads++;
      if (readBack) readBack(reply);
    }
    response.statusCode = upstream.status;
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(reply));
  });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => proxy.close(resolve)));
  return { state, url: 'http://127.0.0.1:' + proxy.address().port };
}

for (const [operation, fault] of [['claim', 'disconnect'], ['attach', 'html'], ['claim', 'redirect'], ['claim', 'gateway-envelope']]) {
  test(`${operation} confirms one committed Run after a ${fault} response, without a second claim`, async t => {
    const ctx = await createHttpTestContext(import.meta.url);
    t.after(ctx.cleanup);
    const review = operation === 'attach';
    const { task, builder } = await seedAssignedRunTask(ctx.db, testCode(215), review ? 'submitted' : 'assigned');
    const proxy = await interruptClaim(t, ctx, fault);
    const result = await ctx.runCli([
      'task', operation, task.code, '--profile', review ? 'verifier' : 'builder', review ? '--workspace' : '--repo', ctx.makeRepo(),
    ], { TSP_PRINCIPAL_CODE: builder.code, TSP_API_URL: proxy.url });
    assert.equal(proxy.state.redirected, 0, 'never forward a claim POST after a redirect');
    assert.equal(result.status, 0, result.out + result.err);
    assert.equal(proxy.state.claims.length, 1);
    assert.equal(proxy.state.reads, 1);
    const { run_code, workspace_code, workspace_path } = proxy.state.claims[0];
    const data = JSON.parse(result.out).data;
    assert.equal(data.run_code, run_code);
    assert.equal(data.workspace_code, workspace_code);
    assert.equal(data.verification_run, review);
    assert.equal(data.recovered, true);
    assert.match(readFileSync(data.pack, 'utf8'), review ? /tsp task verify/ : /tsp task submit/);
    if (!review) assert.ok(existsSync(path.join(workspace_path, 'repo', 'README.md')));
    assert.equal((await ctx.db.select().from(schema.runs)).length, 1);
  });
}

for (const operation of ['run', 'attach']) {
  test(`${operation} keeps the local workspace and reports the original identifiers on an unconfirmed write`, async t => {
    const ctx = await createHttpTestContext(import.meta.url);
    t.after(ctx.cleanup);
    const { task, builder } = await seedAssignedRunTask(ctx.db, testCode(216));
    const proxy = await interruptClaim(t, ctx, 'gateway', reply => {
      if (operation === 'run') reply.data.runs[0].workspace_code = testCode(999);
      else reply.data.runs = [];
    });
    const repo = ctx.makeRepo();
    const result = await ctx.runCli([
      'task', operation, task.code, '--profile', 'builder', ...(operation === 'run'
        ? ['--repo', repo, '--command', 'node -e "require(\'node:fs\').writeFileSync(\'executed\',\'yes\')"']
        : ['--workspace', repo]),
    ], { TSP_PRINCIPAL_CODE: builder.code, TSP_API_URL: proxy.url });
    assert.equal(result.status, 1, result.out + result.err);
    const { error } = JSON.parse(result.out);
    assert.equal(error.code, 'claim_outcome_unknown');
    assert.equal(proxy.state.claims.length, 1);
    assert.equal(proxy.state.reads, 1);
    const { run_code, workspace_code, workspace_path } = proxy.state.claims[0];
    assert.equal(error.details.task_code, task.code);
    assert.equal(error.details.run_code, run_code);
    assert.equal(error.details.workspace_code, workspace_code);
    assert.equal(error.details.workspace_path, workspace_path);
    assert.match(error.message, new RegExp('tsp task status ' + task.code));
    assert.ok(existsSync(path.join(workspace_path, operation === 'run' ? 'repo' : '.', 'README.md')));
    assert.equal(existsSync(path.join(workspace_path, 'repo', 'executed')), false);
  });
}

test('run：未分派任务 claim 失败且不创建孤儿 worktree', async () => {
  const ctx = await createHttpTestContext(import.meta.url);
  const fixture = await seedAssignedRunTask(ctx.db, testCode(212), 'draft');
  const repoDir = ctx.makeRepo('repo-draft');
  try {
    const result = await ctx.runCli(
      ['task', 'run', fixture.task.code, '--profile', 'builder', '--repo', repoDir, '--command', 'echo hi'],
      { TSP_PRINCIPAL_CODE: fixture.owner.code },
    );
    const envelope = JSON.parse(result.out);
    assert.equal(envelope.ok, false);
    assert.equal(envelope.error.code, 'claim_not_assigned');
    const orphanRuns = existsSync(ctx.workspacesDir)
      ? readdirSync(ctx.workspacesDir, { withFileTypes: true }).filter((entry) => entry.isDirectory() && /^[0-9A-HJKMNP-TV-Z]{20}$/.test(entry.name)).length
      : 0;
    assert.equal(orphanRuns, 0);
  } finally {
    await ctx.cleanup();
  }
});

test('missing dependency rejects the claim and recycles only the new private worktree', async t => {
  const ctx = await createHttpTestContext(import.meta.url);
  t.after(ctx.cleanup);
  const { task, builder, project } = await seedAssignedRunTask(ctx.db);
  const other = await insertProject(ctx.db, { code: testCode(814), legacyCode: 'OTHER', teamId: project.team_id, name: 'Other' });
  const [feature] = await ctx.db.insert(schema.features).values({ project_id: project.id, title: 'Prepare' }).returning();
  const [dependency] = await ctx.db.insert(schema.tasks).values({
    feature_id: feature.id, title: 'Old private task', brief: '', profile: 'builder', source: 'ad-hoc', status: 'closed',
    acceptance: JSON.stringify([{ id: 'A', text: 'Done' }]), base_snapshot: 1, created_at: new Date().toISOString(),
  }).returning();
  await ctx.db.insert(schema.taskDependencies).values({ task_id: task.id, depends_on_task_id: dependency.id });
  await ctx.db.update(schema.features).set({ project_id: other.id }).where(eq(schema.features.id, feature.id));
  const repo = ctx.makeRepo();
  for (const action of ['claim', 'attach']) {
    const args = ['task', action, task.code, '--profile', 'builder', action === 'claim' ? '--repo' : '--workspace', repo];
    const result = await ctx.runCli(args, { TSP_PRINCIPAL_CODE: builder.code });
    assert.equal(result.status, 1);
    assert.equal(JSON.parse(result.out).error.code, 'dependency_missing');
    assert.ok(!result.out.includes(dependency.code));
    assert.ok(existsSync(path.join(repo, 'README.md')));
    const runs = readdirSync(ctx.workspacesDir).filter(name => /^[0-9A-HJKMNP-TV-Z]{20}$/.test(name));
    assert.deepEqual(runs, []);
  }
  assert.deepEqual(await ctx.db.select().from(schema.runs), []);
});
