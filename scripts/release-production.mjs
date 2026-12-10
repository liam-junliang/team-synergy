import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const repository = 'liam-junliang/team-synergy';
const repoUrl = `https://github.com/${repository}`;
const platformWorkflowId = 421198106;
const pollInterval = 10_000;
const discoveryAttempts = 10;
const usage = '用法\n  node scripts/release-production.mjs [--preflight | --resume <run-id> | --help]\n\n默认发布生产。--preflight 仅推送镜像并执行服务器预检。\n--resume 用原镜像继续失败的 SWR 预检或生产发布。';

function githubCli(args) {
  const result = spawnSync('gh', args, {
    encoding: 'utf8', timeout: 30_000, windowsHide: true,
    env: { ...process.env, GH_PROMPT_DISABLED: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error?.code === 'ENOENT') throw new Error('需要安装并登录 GitHub CLI（gh）。');
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr.trim() || `GitHub CLI 退出码为 ${result.status}。`);
  return result.stdout;
}

async function poll(read, wait, attempts) {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const result = read();
    if (result) return result;
    if (attempt < attempts) await wait(pollInterval);
  }
  return null;
}

function isMainRun(run, revision, event) {
  return Number.isSafeInteger(run?.id) && run.id > 0 && run.head_sha === revision
    && run.event === event && run.head_branch === 'main'
    && run.head_repository?.full_name === repository && run.repository?.full_name === repository;
}

function isSwrRun(run, id, revision) {
  return run?.id === id && isMainRun(run, revision, 'workflow_dispatch') && run.workflow_id === platformWorkflowId
    && /^SWR release [a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(run.display_title)
    && Number.isSafeInteger(run.run_attempt) && run.run_attempt > 0;
}

function hasOnlyFailedDeployment({ jobs, total_count }, run) {
  if (!Array.isArray(jobs) || jobs.length !== total_count) return false;
  const latest = new Map();
  for (const job of jobs) {
    if (job.run_id !== run.id || job.head_sha !== run.head_sha || !Number.isSafeInteger(job.run_attempt)
      || job.run_attempt < 1 || job.run_attempt > run.run_attempt) return false;
    const earlier = latest.get(job.name);
    if (earlier?.run_attempt === job.run_attempt) return false;
    if (!earlier || earlier.run_attempt < job.run_attempt) latest.set(job.name, job);
  }
  const deploy = latest.get('deploy');
  if (deploy?.conclusion !== 'failure' || deploy.run_attempt !== run.run_attempt) return false;
  return ['gate', 'build', 'import-smoke', 'publish'].every((name) => latest.get(name)?.conclusion === 'success')
    && [...latest.values()].every((job) => job.status === 'completed'
      && (job.name === 'deploy' || ['success', 'skipped'].includes(job.conclusion)));
}

async function requestRun(gh, command, read, wait, missingMessage) {
  let requestError;
  try {
    gh(command);
  } catch (error) {
    requestError = error;
  }
  const run = await poll(read, wait, discoveryAttempts);
  if (run) return run;
  const details = requestError ? ` GitHub CLI 返回 ${requestError.message}` : '';
  throw new Error(`${missingMessage}${details}`);
}

export async function releaseProduction(args, {
  gh = githubCli, write = console.log, wait = sleep, createReleaseId = randomUUID,
} = {}) {
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
    write(usage);
    return;
  }
  const resumeId = args.length === 2 && args[0] === '--resume' && /^[1-9][0-9]*$/.test(args[1]) ? Number(args[1]) : null;
  if (args.length && !(args.length === 1 && args[0] === '--preflight') && !Number.isSafeInteger(resumeId)) throw new Error(usage);
  const action = args[0] === '--preflight' ? 'preflight' : 'deploy';
  const api = (route) => JSON.parse(gh(['api', '--hostname', 'github.com', `repos/${repository}/${route}`]));
  const mainRevision = () => {
    const ref = api('git/ref/heads/main');
    if (ref.ref !== 'refs/heads/main' || ref.object?.type !== 'commit' || !/^[a-f0-9]{40}$/.test(ref.object.sha)) {
      throw new Error('GitHub 未返回有效的 main 提交。');
    }
    return ref.object.sha;
  };
  const revision = mainRevision();
  const listRuns = (workflow, event) => api(`actions/workflows/${workflow}/runs?branch=main&event=${event}&head_sha=${revision}&per_page=30`)
    .workflow_runs.filter((run) => isMainRun(run, revision, event));
  const requireSuccess = async (initial, title, minutes, expectedAttempt) => {
    const url = `${repoUrl}/actions/runs/${initial.id}`;
    write(`${title} ${url}`);
    const run = initial.status === 'completed' ? initial : await poll(() => {
      const current = api(`actions/runs/${initial.id}`);
      if (current.id !== initial.id || !isMainRun(current, revision, initial.event)) {
        throw new Error(`运行记录与提交不匹配。${url}`);
      }
      if (expectedAttempt !== undefined && current.run_attempt !== expectedAttempt) {
        throw new Error(`发布尝试已变化。请核对运行记录。${url}`);
      }
      return current.status === 'completed' ? current : null;
    }, wait, minutes * 6 + 1);
    if (!run) throw new Error(`等待 ${title} 超时。可在 GitHub 继续查看。${url}`);
    if (run.conclusion !== 'success') throw new Error(`${title} 未通过（${run.conclusion ?? '未知结果'}）。${url}`);
  };

  if (resumeId !== null) {
    const url = `${repoUrl}/actions/runs/${resumeId}`;
    const readRun = () => api(`actions/runs/${resumeId}`);
    const previous = readRun();
    if (!isSwrRun(previous, resumeId, revision) || previous.status !== 'completed' || previous.conclusion !== 'failure') {
      throw new Error(`只可续跑当前 main 上已结束且失败的 SWR 发布。${url}`);
    }
    const jobs = api(`actions/runs/${resumeId}/jobs?filter=all&per_page=100`);
    if (!hasOnlyFailedDeployment(jobs, previous)) throw new Error(`只能续跑镜像已发布且仅发布阶段失败的运行。${url}`);
    if (mainRevision() !== revision) throw new Error(`main 已更新，无法续跑原发布。${url}`);
    const nextAttempt = previous.run_attempt + 1;
    const restarted = await requestRun(gh, ['run', 'rerun', String(resumeId), '--failed', '--repo', `github.com/${repository}`], () => {
      const latest = readRun();
      if (!isSwrRun(latest, resumeId, revision) || latest.display_title !== previous.display_title || latest.run_attempt > nextAttempt) {
        throw new Error(`发布记录或尝试编号已变化。请核对后再试。${url}`);
      }
      return latest.run_attempt === nextAttempt ? latest : null;
    }, wait, `未找到续跑回执。请在 GitHub 核对后再重试。${url}`);
    await requireSuccess(restarted, 'SWR 发布续跑', 60, nextAttempt);
    write(`SWR 发布续跑完成 ${revision}`);
    return;
  }

  write(`发布候选 main ${revision}`);
  const ci = await poll(() => {
    const runs = listRuns('ci.yml', 'push');
    return runs.find((run) => run.status === 'completed' && run.conclusion === 'success')
      ?? runs.find((run) => run.status !== 'completed') ?? runs[0];
  }, wait, discoveryAttempts);
  if (!ci) throw new Error(`尚未找到 ${revision} 对应的主线 CI。${repoUrl}/actions/workflows/ci.yml`);
  await requireSuccess(ci, '主线 CI', 45);
  if (mainRevision() !== revision) throw new Error('等待 CI 时 main 已更新。请重新运行脚本以发布新的主线提交。');

  const releaseId = createReleaseId();
  const releaseTitle = `SWR release ${releaseId}`;
  write(`${action === 'preflight' ? '开始预检' : '申请生产发布'} ${releaseTitle}`);
  const command = ['workflow', 'run', 'deploy.yml', '--repo', `github.com/${repository}`, '--ref', 'main',
    '-f', `swr_action=${action}`, '-f', `release_id=${releaseId}`, '-f', `source_sha=${revision}`];
  const run = await requestRun(gh, command, () => {
    const matches = listRuns('deploy.yml', 'workflow_dispatch').filter((item) => item.display_title === releaseTitle);
    if (matches.length > 1) throw new Error(`存在多条同名发布记录。请核对 ${releaseTitle}。`);
    return matches[0];
  }, wait, `未找到 ${releaseTitle} 的回执。请在 GitHub 核对后再重试。${repoUrl}/actions/workflows/deploy.yml`);
  await requireSuccess(run, action === 'preflight' ? 'SWR 预检' : '生产发布', 60);
  write(`${action === 'preflight' ? 'SWR 预检通过' : '生产发布成功'} ${revision}`);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    await releaseProduction(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
