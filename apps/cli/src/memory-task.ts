import { MemoryReadTurnOptions, type MemoryEvidenceNeed } from '@team-synergy/contracts';
import { DomainError } from '@team-synergy/domain';
import type { z } from 'zod';
import { valueOf, type MemoryContext } from './memory.js';

type Turn = z.output<typeof MemoryReadTurnOptions>;
type Context = () => MemoryContext;
type Send = (context: MemoryContext, turn: Turn) => Promise<unknown>;
export type RunToolMemoryTurn = (turn: Turn, send: Send, finishing?: boolean) => Promise<unknown>;

const terminalStates = new Set(['finished', 'clarify', 'budget_exhausted']);
const uncertainFailure = new Set(['api_unreachable', 'api_bad_response', 'api_http_error', 'internal_error']);
type TaskTurn = { context: Context; owner: string; projectCode: string; goal: Turn['goal']; receipt?: string; closed: boolean };

/** Suggestions for a tool-calling host. The server retains the full authorized catalog. */
function suggestedTools(result: object, closed: boolean) {
  if (closed || !('proof' in result) || !result.proof || typeof result.proof !== 'object' ||
      !('available' in result.proof) || !Array.isArray(result.proof.available)) return;
  const tools = new Set<string>();
  const actions = 'actions' in result && Array.isArray(result.actions) ? result.actions : [];
  for (const action of result.proof.available) {
    if (!action || typeof action !== 'object') continue;
    if (action.kind === 'material') { tools.add('read_project_material'); tools.add('read_memory_source'); }
    if (action.kind === 'search' || action.kind === 'brief') {
      const lanes = action.kind === 'brief' ? ['brief', 'search'] : ['search', 'brief'];
      const untried = lanes.filter(lane => !actions.includes(lane + ':' + action.scope));
      for (const lane of untried.length ? untried : lanes) tools.add(lane === 'brief' ? 'read_memory_brief' : 'search_memory');
    }
  }
  return [...tools, 'finish_memory_read'];
}

/** The process is the task boundary. No identifier, token or state is stored outside it. */
export class MemoryTaskTurn {
  private pending = Promise.resolve();
  private state?: TaskTurn;

  constructor(readonly needs?: MemoryEvidenceNeed[]) {}

  run(context: Context, turn: Turn, send: Send, finishing = false) {
    const next = this.pending.then(() => this.step(context, turn, send, finishing));
    this.pending = next.then(() => undefined, () => undefined);
    return next;
  }

  private async step(context: Context, turn: Turn, send: Send, finishing: boolean) {
    const current = context();
    const state = this.state;
    const suppliedNeeds = turn.needs;
    if (this.needs && suppliedNeeds && (this.needs.length !== suppliedNeeds.length || this.needs.some(need => !suppliedNeeds.includes(need)))) {
      throw new DomainError('memory_task_context_mismatch', '本题要求的证据类别已由宿主指定。');
    }
    if (state && (state.owner !== current.owner || state.projectCode !== current.projectCode || state.goal !== turn.goal)) {
      throw new DomainError('memory_task_context_mismatch', '此单题轮次的账号、项目和 goal 已固定。');
    }
    if (state?.closed) throw new DomainError('memory_task_closed', '此单题轮次已关闭。');
    if (turn.receipt !== undefined && turn.receipt !== state?.receipt) {
      throw new DomainError('memory_task_receipt_mismatch', '该回执与宿主保存的当前回执不一致。请只传 goal。');
    }
    if (finishing && !state?.receipt) throw new DomainError('memory_task_not_started', '请先读取所需依据，再结束任务轮次。');

    const task: TaskTurn = state ?? { context, owner: current.owner, projectCode: current.projectCode, goal: turn.goal, closed: false };
    let response: unknown;
    try {
      response = await send(current, { ...turn, ...(!task.receipt && this.needs ? { needs: this.needs } : {}),
        ...(task.receipt ? { receipt: task.receipt } : {}) });
    } catch (error) {
      // A lost response may have advanced the server turn. Avoid restarting it.
      if (!(error instanceof DomainError) || uncertainFailure.has(error.code)) {
        task.closed = true;
        this.state = task;
      }
      throw error;
    }
    if (!response || typeof response !== 'object' || !('status' in response) || !('receipt' in response) ||
        typeof response.receipt !== 'string' || !MemoryReadTurnOptions.shape.receipt.safeParse(response.receipt).success ||
        typeof response.status !== 'string' || (!terminalStates.has(response.status) && response.status !== 'continue' && response.status !== 'duplicate')) {
      task.closed = true;
      this.state = task;
      throw new DomainError('api_bad_response', '轮次回执无效，请重新开启宿主任务。');
    }
    const { receipt, ...result } = response;
    task.receipt = receipt;
    task.closed = terminalStates.has(response.status);
    this.state = task;
    const nextTools = suggestedTools(result, task.closed);
    return { ...result, receiptManagedByHost: true, ...(nextTools ? { nextTools } : {}) };
  }

  async close() {
    await this.pending;
    const state = this.state;
    if (!state?.receipt || state.closed) return;
    try {
      await this.run(state.context, { goal: state.goal, gap: '宿主已结束该任务，尚未收到明确的取证结论。' },
        (context, options) => context.client.request('POST', context.route + '/read-turn', {
          ...options, action: { kind: 'finish', reason: 'clarify' },
        }).then(valueOf), true);
    } catch {
      // The next process never resumes this task implicitly. The server expires its receipt.
    }
  }
}
