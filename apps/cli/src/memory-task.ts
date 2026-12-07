import { MemoryReadTurnOptions } from '@team-synergy/contracts';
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

/** The process is the task boundary. No identifier, token or state is stored outside it. */
export class MemoryTaskTurn {
  private pending = Promise.resolve();
  private state?: TaskTurn;

  run(context: Context, turn: Turn, send: Send, finishing = false) {
    const next = this.pending.then(() => this.step(context, turn, send, finishing));
    this.pending = next.then(() => undefined, () => undefined);
    return next;
  }

  private async step(context: Context, turn: Turn, send: Send, finishing: boolean) {
    const current = context();
    const state = this.state;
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
      response = await send(current, { ...turn, ...(task.receipt ? { receipt: task.receipt } : {}) });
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
    return { ...result, receiptManagedByHost: true };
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
