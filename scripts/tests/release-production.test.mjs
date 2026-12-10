import assert from 'node:assert/strict';
import { test } from 'node:test';
import { releaseProduction } from '../release-production.mjs';

const repo = 'liam-junliang/team-synergy';
const sha = 'a'.repeat(40);
const releaseId = '3ba95cc1-aa88-4731-8c43-7f09a567adaa';
const run = (fields = {}) => ({
  id: 100,
  head_sha: sha,
  head_branch: 'main',
  head_repository: { full_name: repo },
  repository: { full_name: repo },
  event: 'push',
  status: 'completed',
  conclusion: 'success',
  ...fields,
});
const deployment = (fields = {}) => run({ id: 200, event: 'workflow_dispatch', display_title: `SWR release ${releaseId}`, ...fields });
const ref = (revision) => ({ ref: 'refs/heads/main', object: { type: 'commit', sha: revision } });

function stub(options = {}) {
  const calls = [], messages = [];
  let lookups = 0;
  const deps = {
    createReleaseId: () => releaseId,
    wait: async () => {},
    write: (message) => messages.push(message),
    gh: (args) => {
      calls.push(args);
      if (args[0] === 'workflow' || (args[0] === 'run' && args[1] === 'rerun')) {
        if (options.dispatchError) throw new Error(options.dispatchError);
        return '';
      }
      assert.deepEqual(args.slice(0, 3), ['api', '--hostname', 'github.com']);
      assert.ok(args[3].startsWith(`repos/${repo}/`));
      const route = args[3].slice(`repos/${repo}/`.length);
      if (route === 'git/ref/heads/main') return JSON.stringify(ref(options.main?.() ?? sha));
      if (route.startsWith('actions/workflows/ci.yml/runs?')) {
        assert.match(route, new RegExp(`branch=main&event=push&head_sha=${sha}&`));
        return JSON.stringify({ workflow_runs: options.ci ?? [run()] });
      }
      if (route.startsWith('actions/workflows/deploy.yml/runs?')) {
        assert.match(route, new RegExp(`branch=main&event=workflow_dispatch&head_sha=${sha}&`));
        lookups += 1;
        return JSON.stringify({ workflow_runs: options.findDeployment?.(lookups) ?? [deployment()] });
      }
      const completed = options.getRun?.(route);
      assert.ok(completed, `Unexpected route ${route}`);
      return JSON.stringify(completed);
    },
  };
  const dispatches = () => calls.filter((args) => args[0] === 'workflow');
  return { calls, messages, deps, dispatches };
}

test('default command follows the exact dispatch and reports the run URL', async () => {
  const { deps, messages, dispatches } = stub({
    findDeployment: (count) => [
      deployment({ id: 300, head_sha: 'b'.repeat(40) }),
      deployment({ id: 301, event: 'push' }),
      deployment({ id: 302, display_title: 'SWR release another-id' }),
      deployment({ id: 303, head_repository: { full_name: 'fork/team-synergy' } }),
      ...(count > 1 ? [deployment({ status: 'queued', conclusion: null })] : []),
    ],
    getRun: (route) => route === 'actions/runs/200' && deployment(),
  });
  await releaseProduction([], deps);
  assert.deepEqual(dispatches(), [[
    'workflow', 'run', 'deploy.yml', '--repo', `github.com/${repo}`, '--ref', 'main',
    '-f', 'swr_action=deploy', '-f', `release_id=${releaseId}`, '-f', `source_sha=${sha}`,
  ]]);
  assert.ok(messages.some((line) => line.includes(`https://github.com/${repo}/actions/runs/200`)));
  assert.match(messages.at(-1), /生产发布成功/);
});

test('preflight waits for pending CI, sends preflight only and reports a failed deploy workflow', async () => {
  const { deps, dispatches } = stub({
    ci: [run({ status: 'in_progress', conclusion: null })],
    getRun: (route) => route === 'actions/runs/100' && run(),
    findDeployment: () => [deployment({ conclusion: 'failure' })],
  });
  await assert.rejects(releaseProduction(['--preflight'], deps), /SWR 预检.*failure/);
  assert.equal(dispatches().length, 1);
  assert.ok(dispatches()[0].includes('swr_action=preflight'));
});

test('failed, unrelated or superseded main CI cannot dispatch a release', async () => {
  for (const [options, expected] of [
    [{ ci: [run({ conclusion: 'failure' })] }, /主线 CI 未通过/],
    [{ ci: [run({ event: 'pull_request' }), run({ head_sha: 'b'.repeat(40) })] }, /尚未找到/],
    [{ main: (() => { let first = true; return () => { const revision = first ? sha : 'b'.repeat(40); first = false; return revision; }; })() }, /main 已更新/],
  ]) {
    const { deps, dispatches } = stub(options);
    await assert.rejects(releaseProduction([], deps), expected);
    assert.deepEqual(dispatches(), []);
  }
});

test('a dispatch with uncertain response is discovered without sending again', async () => {
  const accepted = stub({ dispatchError: 'connection timed out' });
  await releaseProduction(['--preflight'], accepted.deps);
  assert.equal(accepted.dispatches().length, 1);

  const missing = stub({ dispatchError: 'connection timed out', findDeployment: () => [] });
  await assert.rejects(releaseProduction([], missing.deps), /请在 GitHub 核对后再重试/);
  assert.equal(missing.dispatches().length, 1);
});

test('help and invalid arguments never check credentials or dispatch', async () => {
  const { deps, calls, messages } = stub();
  await releaseProduction(['--help'], deps);
  assert.match(messages[0], /node scripts\/release-production.mjs/);
  await assert.rejects(releaseProduction(['--ref', 'feature'], deps), /用法/);
  await assert.rejects(releaseProduction(['--resume', '-1'], deps), /用法/);
  await assert.rejects(releaseProduction(['--resume', '9007199254740992'], deps), /用法/);
  assert.deepEqual(calls, []);
});

function resumeJob(name, conclusion = 'success', attempt = 1) {
  return { name, conclusion, status: 'completed', run_id: 200, head_sha: sha, run_attempt: attempt };
}

function resumeStub({ previous = {}, jobs = [], attempts = [], dispatchError, main } = {}) {
  const failed = deployment({ workflow_id: 421198106, run_attempt: 2, conclusion: 'failure', ...previous });
  const allJobs = [
    ...['gate', 'build', 'import-smoke', 'publish'].map((name) => resumeJob(name)),
    resumeJob('deploy', 'failure', 1),
    resumeJob('deploy', 'failure', 2),
    ...jobs,
  ];
  let reads = 0;
  return stub({ dispatchError, main, getRun: (route) => {
    if (route === 'actions/runs/200/jobs?filter=all&per_page=100') return { jobs: allJobs, total_count: allJobs.length };
    if (route === 'actions/runs/200') {
      const next = attempts[reads++] ?? {};
      return { ...failed, ...next };
    }
    return false;
  } });
}

test('resume retries only failed jobs on the original run and waits for the next attempt', async () => {
  const { deps, calls, messages } = resumeStub({
    attempts: [{}, {}, { run_attempt: 3, status: 'queued', conclusion: null }, { run_attempt: 3, conclusion: 'success' }],
    dispatchError: 'connection timed out',
  });
  await releaseProduction(['--resume', '200'], deps);
  assert.equal(calls.some(([kind]) => kind === 'workflow'), false);
  assert.deepEqual(calls.filter(([kind]) => kind === 'run'), [[
    'run', 'rerun', '200', '--failed', '--repo', `github.com/${repo}`,
  ]]);
  assert.ok(messages.some((line) => line.includes(`/actions/runs/200`)));
  assert.match(messages.at(-1), /续跑完成/);
});

test('resume rejects a stale, foreign, ambiguous or earlier-stage failure', async () => {
  for (const [options, expected] of [
    [{ previous: { head_sha: 'b'.repeat(40) } }, /当前 main/],
    [{ previous: { event: 'workflow_run' } }, /失败的 SWR 发布/],
    [{ previous: { workflow_id: 1 } }, /失败的 SWR 发布/],
    [{ previous: { display_title: 'SWR release arbitrary' } }, /失败的 SWR 发布/],
    [{ previous: { repository: { full_name: 'other/repo' } } }, /失败的 SWR 发布/],
    [{ previous: { status: 'queued' } }, /失败的 SWR 发布/],
    [{ jobs: [resumeJob('publish', 'failure', 2)] }, /仅发布阶段失败/],
    [{ jobs: [resumeJob('unexpected', 'failure', 2)] }, /仅发布阶段失败/],
  ]) {
    const { deps, calls } = resumeStub(options);
    await assert.rejects(releaseProduction(['--resume', '200'], deps), expected);
    assert.equal(calls.some(([kind]) => kind === 'workflow' || kind === 'run'), false);
  }
});

test('resume reports rerun failure and does not follow a different attempt', async () => {
  const failed = resumeStub({ attempts: [{}, { run_attempt: 3, conclusion: 'failure' }] });
  await assert.rejects(releaseProduction(['--resume', '200'], failed.deps), /续跑 未通过（failure）/);
  const changed = resumeStub({ attempts: [{}, { run_attempt: 3, status: 'queued' }, { run_attempt: 4, conclusion: 'success' }] });
  await assert.rejects(releaseProduction(['--resume', '200'], changed.deps), /发布尝试已变化/);
});
