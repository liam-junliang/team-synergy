import { createHash } from 'node:crypto';
import type { DefectUseCases, TaskService } from '@team-synergy/application';
import { DomainError } from '@team-synergy/domain';

export const agentOutputBytes = 128_000;
type TaskPage = Awaited<ReturnType<TaskService['listTaskPage']>>;
export type DefectPage = Awaited<ReturnType<DefectUseCases['listDefectPage']>>;

function take(value: string, offset: number, length: number) {
  let end = offset + length;
  const last = value.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return value.slice(offset, end);
}

// Reads are re-authorized and regenerated on each call. The digest covers all returned
// fields, including evidence and review changes that do not advance a task snapshot.
function content(json: string, cursor?: string) {
  const hash = createHash('sha256').update(json).digest('hex');
  const [expected, position] = cursor?.split(':') ?? [];
  if (cursor && hash !== expected) {
    throw new DomainError('agent_content_changed', '记录已变化。请丢弃之前的片段，去掉 content_cursor 从头读取。');
  }
  const offset = Number(position ?? 0);
  const first = json.charCodeAt(offset);
  if (offset >= json.length || (first >= 0xdc00 && first <= 0xdfff)) {
    throw new DomainError('validation_failed', '读取位置无效，请使用上次返回的 next_cursor。');
  }
  // JSON already escaped control characters. Each UTF-16 unit costs at most three UTF-8 bytes,
  // including quoting the serialized payload as a single JSON string on the wire.
  const part = take(json, offset, 24000);
  const end = offset + part.length;
  return {
    partial: true, content_json: part, content_sha256: hash,
    next_cursor: end < json.length ? hash + ':' + end : null,
    nextStep: '请保持其余参数不变，将 next_cursor 传给 content_cursor，直到 next_cursor 为 null。按顺序拼接全部 content_json 后解析 JSON，再核对任务或缺陷。',
  };
}

export function taskContent<T extends { task_code: string; projectCode: string; status: string; base_snapshot: number; url: string }>(
  task: T, cursor?: string,
) {
  const json = JSON.stringify(task);
  if (!cursor && Buffer.byteLength(json) <= agentOutputBytes) return task;
  const { task_code, projectCode, status, base_snapshot, url } = task;
  return { task_code, projectCode, status, base_snapshot, url, ...content(json, cursor) };
}

export function taskListContent<T extends TaskPage>(page: T) {
  if (Buffer.byteLength(JSON.stringify(page)) <= agentOutputBytes) return page;
  return {
    ...page, summary_only: true,
    nextStep: '清单省略正文和验收项。请用 get_task 读取目标任务的完整约定。',
    data: page.data.map(({ title, brief: _brief, acceptance, ...item }) => ({
      ...item, title_preview: take(title, 0, 100), acceptance_count: acceptance.length,
    })),
  };
}

export function defectContent(page: DefectPage, code?: string, cursor?: string) {
  const compact = 'summary_only' in page;
  const record = code && !compact ? page.data[0] : undefined;
  if (cursor && (!code || record?.defect_code !== code)) {
    throw new DomainError('agent_content_changed', '请核对原缺陷编码和筛选条件，去掉 content_cursor 从头读取。');
  }
  const json = record && JSON.stringify(record);
  if (!cursor && !compact) {
    const bytes = json ? Buffer.byteLength(json) + Buffer.byteLength(JSON.stringify({ ...page, data: [] }))
      : Buffer.byteLength(JSON.stringify(page));
    if (bytes <= agentOutputBytes) return page;
  }
  const data = page.data.map(row => {
    const { defect_code, feature_code, title, severity, status, round_code, fix_tasks } = row;
    const recent = [];
    for (const { task_code, status, current_round } of fix_tasks) {
      if (current_round) recent.push({ task_code, status, current_round });
      if (recent.length === 3) break;
    }
    return {
      defect_code, feature_code, title_preview: take(title, 0, 100), severity, status, round_code,
      fix_tasks: recent, fix_tasks_omitted: ('fix_task_count' in row ? row.fix_task_count : fix_tasks.length) - recent.length,
    };
  });
  const summary = { ...page, data, summary_only: true };
  if (json) return { ...summary, ...content(json, cursor) };
  return { ...summary, nextStep: '清单只保留本轮最近三条修复记录。再次调用 list_project_defects 时请去掉 offset，传入单个 defect_code 读取证据和完整修复历史。' };
}
