/** 状态展示映射（docs/02 十态 + 派生） */
export const STATUS_META: Record<string, { label: string; color: string; group: string }> = {
  draft: { label: '草稿', color: 'bg-slate-200 text-slate-700', group: 'backlog' },
  ready: { label: '待分派', color: 'bg-sky-100 text-sky-700', group: 'backlog' },
  assigned: { label: '待领取', color: 'bg-indigo-100 text-indigo-700', group: 'todo' },
  running: { label: '进行中', color: 'bg-blue-100 text-blue-700', group: 'doing' },
  self_tested: { label: '自测完成', color: 'bg-teal-100 text-teal-700', group: 'doing' },
  submitted: { label: '待验收', color: 'bg-amber-100 text-amber-700', group: 'review' },
  verified: { label: '已验收', color: 'bg-emerald-100 text-emerald-700', group: 'review' },
  closed: { label: '已关闭', color: 'bg-green-600 text-white', group: 'done' },
  blocked: { label: '阻塞', color: 'bg-red-100 text-red-700', group: 'doing' },
  failed: { label: '失败', color: 'bg-rose-600 text-white', group: 'doing' },
  cancelled: { label: '已取消', color: 'bg-slate-500 text-white', group: 'cancelled' },
};

export function taskStatusLabel(status: string, review?: { review_status?: string | null; reviewer_unavailable?: boolean; needs_evidence?: boolean }) {
  if (status === 'submitted') {
    if (review?.needs_evidence || review?.review_status === 'needs_evidence') return '待补充证据';
    if (review?.review_status === 'in_progress' && !review.reviewer_unavailable) return '验收中';
  }
  return STATUS_META[status]?.label ?? status;
}

export const BOARD_COLUMNS: Array<{ id: string; title: string; statuses: string[] }> = [
  { id: 'backlog', title: '待处理', statuses: ['draft', 'ready'] },
  { id: 'todo', title: '待领取', statuses: ['assigned'] },
  { id: 'doing', title: '执行中', statuses: ['running', 'self_tested', 'blocked', 'failed'] },
  { id: 'review', title: '验收', statuses: ['submitted', 'verified'] },
  { id: 'done', title: '已完成', statuses: ['closed'] },
  { id: 'cancelled', title: '已取消', statuses: ['cancelled'] },
];

export const PROFILE_META: Record<string, string> = {
  planner: '规划',
  builder: '构建',
  verifier: '验证',
};

export const SOURCE_META: Record<string, string> = {
  requirement: '需求',
  'defect-fix': '缺陷修复',
  'ad-hoc': '临时',
  integration: '集成',
};

/** Only closed tasks count towards completion. Never round unfinished work up to 100%. */
export function taskProgress({ total, cancelled, closed }: { total: number; cancelled: number; closed: number }) {
  const active = total - cancelled;
  const complete = active > 0 && active === closed;
  return { active, complete, percent: active <= 0 ? null : complete ? 100 : Math.min(99, Math.round(100 * closed / active)) };
}

/** stale 判定（docs/16）：最后活动超过 24h 的任务需要显眼提示 */
export function isStale(lastActivityAt: string | undefined, now = Date.now()): boolean {
  if (!lastActivityAt) return false;
  const diff = now - new Date(lastActivityAt).getTime();
  return diff > 24 * 60 * 60 * 1000;
}

export const DEFECT_STATUS: Record<string, { label: string; short: string; color: string; dot: string }> = {
  reported: { label: '待确认', short: '待确认', color: 'bg-orange-50 text-orange-700 ring-orange-200', dot: 'bg-orange-500' },
  triaged: { label: '待安排修复', short: '待修复', color: 'bg-violet-50 text-violet-700 ring-violet-200', dot: 'bg-violet-500' },
  fixing: { label: '修复中', short: '修复中', color: 'bg-blue-50 text-blue-700 ring-blue-200', dot: 'bg-blue-500' },
  retest: { label: '待回归', short: '待回归', color: 'bg-amber-50 text-amber-700 ring-amber-200', dot: 'bg-amber-500' },
  closed: { label: '已关闭', short: '已关闭', color: 'bg-emerald-50 text-emerald-700 ring-emerald-200', dot: 'bg-emerald-500' },
  rejected: { label: '不处理', short: '不处理', color: 'bg-slate-100 text-slate-600 ring-slate-200', dot: 'bg-slate-400' },
};
