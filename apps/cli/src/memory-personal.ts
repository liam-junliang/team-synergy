import { DomainError } from '@team-synergy/domain';
import { PersonalMemoryApplicableCursor, PersonalMemoryEditInput, PersonalMemoryRenewInput, PersonalMemorySearchInput, PersonalMemoryWithdrawInput,
  PublicCodeSchema, type PersonalMemoryApplicableInput, type PersonalMemoryApplicablePage, type PersonalMemoryListView,
  type PersonalMemorySummary, type PersonalMemoryView } from '@team-synergy/contracts';
import { valueOf, type personalMemoryContext } from './memory.js';

type Context = Pick<ReturnType<typeof personalMemoryContext>, 'client' | 'route'>;
const invalidInput = () => new DomainError('memory_personal_invalid_input', '请核对本人记忆编码、当前版本号和正文。修改原因可选。');
const invalidView = () => new DomainError('memory_personal_invalid_response', '平台返回的个人记忆版本或生命周期状态无效。');
const sourcePath = (context: Context, source: unknown) => {
  const parsed = PublicCodeSchema.safeParse(source);
  if (!parsed.success) throw invalidInput();
  return context.route + '/' + encodeURIComponent(parsed.data);
};

function summary(value: unknown, expectedSource?: string): PersonalMemorySummary {
  const row = value as PersonalMemorySummary | null;
  if (!row || typeof row !== 'object' || !PublicCodeSchema.safeParse(row.source).success ||
      !PublicCodeSchema.safeParse(row.revisionSource).success || (expectedSource && row.source !== expectedSource) ||
      !Number.isSafeInteger(row.revision) || row.revision < 1 || typeof row.text !== 'string' || row.text.length > 4000 ||
      !['active', 'withdrawn'].includes(row.status) || !['account', 'project'].includes(row.applicability) ||
      !PublicCodeSchema.safeParse(row.projectCode).success || !row.provenance || !row.projection ||
      !['not_queued', 'pending', 'processing', 'synced', 'needs_reconcile'].includes(row.projection.status) ||
      !['upsert', 'delete'].includes(row.projection.operation) || typeof row.projection.cleanupPending !== 'boolean') throw invalidView();
  return row;
}

function view(value: unknown, expectedSource?: string): PersonalMemoryView {
  const row = summary(value, expectedSource) as PersonalMemoryView;
  if (!Array.isArray(row.history)) throw invalidView();
  return row;
}

export function missingMemoryRoute(error: { code: string; message: string }) {
  return error.code === 'api_http_error' && error.message.includes('HTTP 404');
}

/** Agent reads never fall back to the owner's full management history. */
export async function applicablePersonalMemory(context: Context, input: PersonalMemoryApplicableInput) {
  const response = await context.client.request<PersonalMemoryApplicablePage>('POST', context.route + '/applicable', input);
  if (!response.ok && missingMemoryRoute(response.error)) {
    throw new DomainError('memory_personal_upgrade_required', '平台暂不支持按适用范围读取偏好。请更新服务后重试。');
  }
  const page = valueOf(response);
  if (!page || page.currentSourcesVerified !== true || page.projectCode !== (input.projectCode ?? null) ||
      !Array.isArray(page.items) || typeof page.truncated !== 'boolean' ||
      (input.source && (page.items.length !== 1 || page.truncated))) throw invalidView();
  if (page.truncated) {
    const cursor = PersonalMemoryApplicableCursor.safeParse(page.nextCursor);
    if (!cursor.success || cursor.data === input.cursor || cursor.data.split('.')[1] !== page.items.at(-1)?.revisionSource) throw invalidView();
  } else if (page.nextCursor !== undefined) throw invalidView();
  for (const item of page.items) {
    const row = summary(item, input.source);
    if ('history' in row || row.status !== 'active' || (row.applicability === 'project' && row.projectCode !== input.projectCode)) throw invalidView();
  }
  return {
    verifyProjectSources: page.projectSourceReadEnabled !== false,
    page: { items: page.items, truncated: page.truncated, ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) },
  };
}

const listInput = PersonalMemorySearchInput.omit({ view: true }).partial({ query: true });
export async function listPersonalMemory(context: Context, input: unknown = {}): Promise<PersonalMemoryListView> {
  const parsed = listInput.safeParse(input);
  if (!parsed.success) throw new DomainError('memory_personal_invalid_input', '请检查来源项目、状态、分页游标和搜索词。搜索词须为 1 到 120 个字符。');
  const query = new URLSearchParams();
  if (parsed.data.projectCode) query.set('projectCode', parsed.data.projectCode);
  if (parsed.data.status) query.set('status', parsed.data.status);
  if (parsed.data.cursor) query.set('cursor', parsed.data.cursor);
  const result = valueOf(await (parsed.data.query
    ? context.client.request<PersonalMemoryListView>('POST', context.route + '/search', parsed.data)
    : context.client.request<PersonalMemoryListView>('GET', context.route + (query.size ? '?' + query : ''))));
  if (!result || !Array.isArray(result.items) || typeof result.truncated !== 'boolean') throw invalidView();
  if (result.nextCursor !== undefined && !PublicCodeSchema.safeParse(result.nextCursor).success) throw invalidView();
  for (const row of result.items) view(row);
  return result;
}

export async function readPersonalMemory(context: Context, source: string) {
  return view(valueOf(await context.client.request<PersonalMemoryView>('GET', sourcePath(context, source))), source);
}

export async function editPersonalMemory(context: Context, source: string, input: unknown) {
  const parsed = PersonalMemoryEditInput.safeParse(input);
  if (!parsed.success) throw invalidInput();
  return view(valueOf(await context.client.request<PersonalMemoryView>('PATCH', sourcePath(context, source), parsed.data)), source);
}

export async function withdrawPersonalMemory(context: Context, source: string, input: unknown) {
  const parsed = PersonalMemoryWithdrawInput.safeParse(input);
  if (!parsed.success) throw invalidInput();
  return view(valueOf(await context.client.request<PersonalMemoryView>('POST', sourcePath(context, source) + '/withdraw', parsed.data)), source);
}

export async function renewPersonalMemory(context: Context, source: string, input: unknown) {
  const parsed = PersonalMemoryRenewInput.safeParse(input);
  if (!parsed.success) throw invalidInput();
  return view(valueOf(await context.client.request<PersonalMemoryView>('POST', sourcePath(context, source) + '/renew', parsed.data)), source);
}
