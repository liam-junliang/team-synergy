import { execFileSync } from 'node:child_process';
import type { WorkThreadDetail } from '@team-synergy/contracts';
import { sameHarnessWorkspace } from './memory-harness-install.js';

const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/iu;

// Only local, fixed commands. Neither paths nor Git arguments come from a work event.
export function gitProgress(root: string) {
  if (process.env.GIT_DIR || process.env.GIT_WORK_TREE || process.env.GIT_INDEX_FILE) return;
  const git = (args: string[], cwd = root) => execFileSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], {
    cwd, windowsHide: true, timeout: 1200, maxBuffer: 512 * 1024, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    // A nested checkout can inherit its parent's project marker.
    const top = git(['rev-parse', '--show-toplevel'], process.cwd()).trim();
    if (!sameHarnessWorkspace(top, root)) return;
    const head = git(['rev-parse', '--verify', 'HEAD']).trim();
    if (!objectId.test(head)) return;
    const status = git(['status', '--porcelain=v1', '-z', '-uno', '--no-renames', '--ignore-submodules=all']);
    return { head, changes: status.split('\0').length - 1 };
  } catch { return; }
}

function lastGitReference(artifacts: string[]) {
  for (let i = artifacts.length - 1; i >= 0; i--) {
    const ref = artifacts[i];
    if (!ref?.startsWith('git:')) continue;
    const id = ref.slice(4);
    if (objectId.test(id) && !/^0+$/u.test(id)) return id.toLowerCase();
  }
}

// Events arrive newest first. Snapshot evidence is accumulated oldest first.
// Compare full IDs as strings only, including when the local clone lacks the older object.
export function compareLocalGit(root: string, detail: WorkThreadDetail) {
  const current = gitProgress(root);
  if (!current) return;
  let eventHead: string | undefined;
  for (const event of detail.events) {
    eventHead = lastGitReference(event.artifacts);
    if (eventHead) break;
  }
  const previous = eventHead ?? lastGitReference(detail.thread.checkpoint?.artifacts ?? []);
  const changed = previous ? previous !== current.head : null;
  return {
    head: current.head, tracked_changes: current.changes,
    recorded_head: previous ?? null, recorded_from: eventHead ? 'event' : previous ? 'checkpoint' : null, head_changed: changed,
    guidance: (changed === null ? '没有完整的 Git 版本引用，无法判断提交是否变化。'
      : changed ? '当前 HEAD 与记录不同，请核对差异后再继续。' : '当前 HEAD 与记录一致。') +
      '改动数仅含已跟踪文件，不含未跟踪文件和子模块。',
  };
}
