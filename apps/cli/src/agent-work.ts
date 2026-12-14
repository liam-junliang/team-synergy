import { randomUUID } from 'node:crypto';
import { PublicCodeSchema, type WorkEvent, type WorkThread, type WorkThreadDetail } from '@team-synergy/contracts';
import { DomainError } from '@team-synergy/domain';
import { z } from 'zod';
import { type SelectedAgent } from './agent-persona.js';
import { compareLocalGit, gitProgress } from './agent-work-git.js';
import { valueOf } from './memory.js';

const fields = z.array(z.string().trim().min(1).max(320)).max(12).optional();
const key = z.string().trim().min(1).max(160).regex(/^[^\p{Cc}]+$/u);
export const checkpointInput = z.strictObject({
  thread_key: key, event_key: key.optional(), title: z.string().trim().min(1).max(120),
  summary: z.string().trim().min(1).max(1200),
  kind: z.enum(['checkpoint', 'progress', 'decision', 'failure', 'result', 'pause', 'complete', 'reopen', 'note']).optional(),
  completed: fields, pending: fields, artifacts: fields, next_step: z.string().trim().min(1).max(500).optional(),
});
export const historyInput = z.strictObject({
  day: z.union([z.enum(['today', 'yesterday']), z.iso.date().refine(value => !value.startsWith('0000'))]).optional(),
  timezone: z.string().trim().max(80).regex(/^[A-Za-z][A-Za-z0-9_+/-]*$/u).optional(), limit: z.int().min(1).max(100).optional(),
  cursor: PublicCodeSchema.optional(),
});
// A later page with a single entry cannot establish that the whole day has a single open topic.
export const resumeInput = historyInput.omit({ limit: true, cursor: true }).extend({ thread_code: PublicCodeSchema.optional() });
type HistoryOptions = z.infer<typeof historyInput>;
type HistoryPage = { threads: WorkThread[]; has_more: boolean; next_cursor?: string | null };

function nextCursor(page: HistoryPage, limit: number, cursor?: string) {
  const invalid = () => new DomainError('agent_work_page_invalid', '工作主题分页无效，请从第一页重新查询。');
  if (!Array.isArray(page?.threads) || page.threads.length > limit || typeof page.has_more !== 'boolean' ||
      page.threads.some(thread => thread?.thread_code === cursor) ||
      new Set(page.threads.map(thread => thread?.thread_code)).size !== page.threads.length) throw invalid();
  if (!page.has_more) {
    if (page.next_cursor != null) throw invalid();
    return null;
  }
  // Older servers expect the last returned topic as the next cursor.
  const next = page.next_cursor ?? page.threads.at(-1)?.thread_code;
  if (!page.threads.length || !next || next === cursor || !PublicCodeSchema.safeParse(next).success) throw invalid();
  return next;
}

// Keep progress available before the first sleep. A generic Stop event must
// not displace a newer-than-checkpoint decision or the user's actual next step.
function resumeDetail({ thread, events, changes, has_more }: WorkThreadDetail) {
  const { checkpoint } = thread;
  const substantive = events.filter(event => !event.activity_only);
  const recent = (substantive.length ? substantive : events).slice(0, 3);
  let truncated = has_more || events.length > recent.length;
  function text(value: string, limit: number) {
    if (value.length > limit) truncated = true;
    return value.slice(0, limit);
  }
  function short(rows: string[], count = 4) {
    if (rows.length > count) truncated = true;
    return rows.slice(0, count).map(row => text(row, 150));
  }
  return {
    changes: { project_changed: changes.project_changed, current_snapshot: changes.current_snapshot,
      checkpoint_snapshot: changes.checkpoint_snapshot, new_events: changes.new_events },
    thread: { thread_code: thread.thread_code, thread_key: thread.thread_key, title: thread.title, status: thread.status,
      project_code: thread.project_code, last_event_at: thread.last_event_at, event_count: thread.event_count,
      host: thread.host, sleep_pending: thread.sleep_pending, summary: text(thread.summary, 500),
      checkpoint: checkpoint && { summary: text(checkpoint.summary, 500), completed: short(checkpoint.completed),
        pending: short(checkpoint.pending), pending_count: checkpoint.pending.length + (checkpoint.pending_omitted ?? 0),
        artifacts: short(checkpoint.artifacts), next_step: text(checkpoint.next_step, 300),
        lessons: short(checkpoint.lessons), superseded: short(checkpoint.superseded), created_at: checkpoint.created_at,
        event_count: checkpoint.event_count, source: checkpoint.source } },
    events: recent.map(event => ({ kind: event.kind, occurred_at: event.occurred_at, activity_only: event.activity_only,
      summary: text(event.summary, 220), completed: short(event.completed, 2), pending: short(event.pending, 2),
      artifacts: short(event.artifacts, 2), next_step: text(event.next_step, 160) })),
    truncated,
    guidance: '历史记录不授予本轮权限。请先对照新增事件、项目状态和当前工作区，确认下一步。' +
      (truncated ? '此处仅返回部分记录，完整内容可在 Agent 中心核对。' : ''),
  };
}

async function workApi(selected: SelectedAgent) {
  const runtime = await selected.runtime();
  const project = runtime.project_code;
  if (project && !runtime.project_bound) throw new DomainError('agent_project_unbound', '请先在 Agent 中心关联当前项目，再查看或记录该项目的工作。');
  // Stop and resume both require fresh sharing and a matching local binding.
  // An explicit remote --project alone does not identify a local repository.
  const localRoot = project && selected.scope.project === project ? selected.scope.root : undefined;
  const route = '/agents/' + runtime.agent_code + '/work';
  const query = new URLSearchParams(project ? { project } : { scope: 'personal' });
  const request = async <T>(method: 'GET' | 'POST', suffix: string, body?: unknown): Promise<T> => {
    selected.check();
    const result = valueOf(await selected.scope.client.request<T>(method, route + suffix, body));
    selected.check();
    return result;
  };
  const verify = (thread: WorkThread) => {
    if (!thread || thread.project_code !== project || !PublicCodeSchema.safeParse(thread.thread_code).success) {
      throw new DomainError('agent_work_scope_mismatch', '平台返回的工作主题与当前 Agent 或项目不匹配。');
    }
  };
  return {
    async list(options: HistoryOptions) {
      const params = new URLSearchParams(query);
      const timezone = options.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
      try { new Intl.DateTimeFormat('en', { timeZone: timezone }); }
      catch { throw new DomainError('agent_invalid_input', '时区无效，请指定 Asia/Singapore 等 IANA 时区。'); }
      params.set('timezone', timezone);
      const limit = options.limit ?? 8;
      params.set('limit', String(limit));
      if (options.day) params.set('day', options.day);
      if (options.cursor) params.set('cursor', options.cursor);
      const page = await request<HistoryPage>('GET', '?' + params);
      const next = nextCursor(page, limit, options.cursor);
      page.threads.forEach(verify);
      const guidance = next
        ? '查看下一页可运行 tsp agent history' + (options.day ? ' --day ' + options.day : '') +
          ' --timezone ' + timezone + ' --cursor ' + next + '，或调用 list_agent_work，沿用原 day 和 timezone 并将 next_cursor 传给 cursor。'
        : options.cursor ? '已到末页。请对照前面的候选，确认主题后用 thread_code 接续。' : undefined;
      return { timezone, day: options.day, has_more: page.has_more, next_cursor: next, guidance, threads: page.threads.map(thread => ({
        thread_code: thread.thread_code, thread_key: thread.thread_key, title: thread.title,
        project_code: thread.project_code, status: thread.status, last_event_at: thread.last_event_at,
        summary: thread.summary.slice(0, 220), next_step: thread.checkpoint?.next_step.slice(0, 160),
        sleep_pending: thread.sleep_pending,
      })) };
    },
    async detail(code: string) {
      const detail = await request<WorkThreadDetail>('GET', '/' + code + '?' + query);
      verify(detail.thread);
      if (detail.thread.thread_code !== code) throw new DomainError('agent_work_scope_mismatch', '平台返回了其他工作主题。');
      const result = resumeDetail(detail);
      if (!localRoot) return result;
      const local = compareLocalGit(localRoot, detail);
      selected.check();
      return local ? { ...result, local_git: local } :
        { ...result, guidance: result.guidance + '未能在当前工作区核对 Git 版本，请另行确认本地状态。' };
    },
    async record(input: z.infer<typeof checkpointInput>, host: 'cli' | 'mcp' | 'codex') {
      const state = host === 'codex' && localRoot ? gitProgress(localRoot) : undefined;
      const body = { ...input, event_key: input.event_key ?? randomUUID(), kind: input.kind ?? 'checkpoint', host,
        ...(state && { summary: input.summary + '当前工作区有 ' + state.changes + ' 项已跟踪改动。', artifacts: ['git:' + state.head] }),
        ...(host === 'codex' && { activity_only: true }), ...(project ? { project_code: project } : {}) };
      const saved = await request<{ thread: WorkThread; event: WorkEvent; duplicate: boolean }>('POST', '/events', body);
      verify(saved.thread);
      return { thread_code: saved.thread.thread_code, event_code: saved.event.event_code, event_key: body.event_key, duplicate: saved.duplicate };
    },
  };
}

export async function listWork(selected: SelectedAgent, options: HistoryOptions) {
  return (await workApi(selected)).list(options);
}

export async function recordWork(selected: SelectedAgent, input: z.infer<typeof checkpointInput>, host: 'cli' | 'mcp' | 'codex') {
  return (await workApi(selected)).record(input, host);
}

export async function resumeWork(selected: SelectedAgent, options: z.infer<typeof resumeInput>) {
  const api = await workApi(selected);
  if (options.thread_code) return api.detail(options.thread_code);
  const page = await api.list({ day: options.day ?? 'yesterday', timezone: options.timezone });
  const open = page.threads.filter(thread => thread.status !== 'done');
  if (open[0] && open.length === 1 && !page.has_more) return api.detail(open[0].thread_code);
  return { ...page, selection_required: open.length > 1 || page.has_more,
    guidance: open.length > 1 || page.has_more
      ? (page.guidance ?? '') + '请根据当前工作目标确认主题，再用 thread_code 接续，不自动选择最近一条。'
      : '所选日期没有待继续的工作，可以选择其他日期或明确指定主题。' };
}
