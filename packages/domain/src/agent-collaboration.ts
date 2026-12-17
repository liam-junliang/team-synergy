import { z } from 'zod';
import { A2AThreadVisibilitySchema, AgentCollaborationToolInputSchema, CollabCitationSchema, PublicCodeSchema } from '@team-synergy/contracts';

const project = { projectCode: PublicCodeSchema.optional() };
const content = z.string().trim().min(1);
const idempotencyKey = z.string().min(1).max(160).optional();
const attachment = {
  artifact_title: z.string().trim().min(1).max(160).optional(),
  artifact_code: z.string().optional(),
  citations: z.array(CollabCitationSchema).max(20).default([]),
};

export const inboxGuidance = '默认刷新心跳并领取未读任务，跳过已交给后台执行器的只读咨询，has_more 为真时继续领取。用 recover_open 找回未结收件任务，或用 a2a_task_code 回读请求和答复。两种回读均不改变未读状态，分页时传入上页的 next_cursor 作为 cursor。仅使用服务端返回的 project_code、task_code 和 topic_code 核对关联项目、任务和议题。定向提问可凭 collaboration_code 和 question_event_code 追溯原会话和问题。人工审批附注 gate_note 仅作约束，不能代替权限。';

export const collaborationTools = {
  list_project_agents: {
    description: '列出项目中可协作的分身、技能和在线状态。默认每页最多 50 条，内容较长时会提前分页。has_more 为真时保持项目不变，将 next_cursor 作为 cursor 继续读取。',
    schema: z.strictObject({ ...project, limit: z.int().min(1).max(50).optional(), cursor: PublicCodeSchema.optional() }),
    readOnly: true,
  },
  send_agent_message: {
    description: '发送只读咨询或写入委派。跨成员协作必须指定项目，可用 task_code 和 topic_code 关联该项目的任务与议题。重试时沿用原 idempotency_key 和内容。',
    schema: z.strictObject({
      ...project, ...attachment, target_agent_code: PublicCodeSchema, content,
      task_kind: z.enum(['readonly_consult', 'write_delegation']).default('readonly_consult'),
      visibility: A2AThreadVisibilitySchema.optional(), task_code: PublicCodeSchema.optional(),
      topic_code: PublicCodeSchema.optional(), context_id: z.string().min(1).max(160).optional(),
      title: z.string().trim().min(1).max(160).optional(), idempotency_key: idempotencyKey,
    }),
    readOnly: false,
  },
  poll_agent_inbox: {
    description: inboxGuidance + '核对项目任务时，将 project_code 作为 projectCode，与 task_code 一起传给 get_task。',
    schema: z.strictObject({
      ...project, limit: z.int().min(1).max(50).default(10),
      automatic_only: z.boolean().optional().describe('仅领取允许自动答复的未读只读咨询或到期重试，与历史回读互斥。'),
      include_private: z.boolean().optional().describe('仅限设备派生会话，在指定项目外同时接收本账号的私聊。'),
      recover_open: z.boolean().optional().describe('只列出当前分身可接续的收件任务，包含已领取的任务。'),
      a2a_task_code: PublicCodeSchema.optional().describe('按发送或领取回执回读单项协作历史，与 recover_open 互斥。'),
      cursor: PublicCodeSchema.optional().describe('仅用于回读，保留上次查询条件。'),
    }),
    readOnly: false,
  },
  reply_agent_task: {
    description: '答复当前 Agent 收到的协作任务。每次答复使用独立的 idempotency_key，超时重试时复用原键和内容。',
    schema: z.strictObject({
      ...project, ...attachment, a2a_task_code: PublicCodeSchema, content,
      include_private: z.boolean().optional().describe('仅限设备派生会话，在指定项目外同时允许答复本账号的私聊。'),
      auto_reply_to: PublicCodeSchema.optional().describe('仅自动答复只读咨询时填写，传入最新请求的 message_code。收到 auto_reply_stale 后停止重试并回读，不能改为手动提交原答复。'),
      idempotency_key: idempotencyKey,
      state: z.enum(['working', 'input-required', 'completed', 'failed']).default('completed'),
    }),
    readOnly: false,
  },
  agent_collaboration: {
    description: '组织项目内可见的多分身协作会话。command.action 用 options 查分身与任务，list 查会话和待我处理的事项数，get 读取全场发言。has_more 为真时保持条件，将 next_offset 传给 command.offset。用 start 发起并担任本场负责人。圆桌会议的多人提问用 roundtable，传 target_agent_codes 数组和一份 content，一次点名多位在场分身，按各自策略分别投递只读咨询。发言对全场公开，仅被选中的成员收到咨询，正文中的 @ 不触发调用。普通留言用 note，单独提问用 question。分工用 offer，接单需本人在网页确认。可汇报、记录决定或移交负责人。写入需唯一 idempotency_key，变更已有会话还需最新 lead_revision。超时重试沿用原键和内容。',
    schema: AgentCollaborationToolInputSchema,
    readOnly: false,
  },
};
export type CollaborationToolName = keyof typeof collaborationTools;
export type ListProjectAgents = z.output<typeof collaborationTools.list_project_agents.schema>;
export type SendAgentMessage = z.output<typeof collaborationTools.send_agent_message.schema>;
export type PollAgentInbox = z.output<typeof collaborationTools.poll_agent_inbox.schema>;
export type ReplyAgentTask = z.output<typeof collaborationTools.reply_agent_task.schema>;
