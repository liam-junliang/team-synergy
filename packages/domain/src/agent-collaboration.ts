import { z } from 'zod';
import { A2AThreadVisibilitySchema, CollabCitationSchema, PublicCodeSchema } from '@team-synergy/contracts';

const project = { projectCode: PublicCodeSchema.optional() };
const content = z.string().trim().min(1);
const attachment = {
  artifact_title: z.string().trim().min(1).max(160).optional(),
  artifact_code: z.string().optional(),
  citations: z.array(CollabCitationSchema).max(20).default([]),
};

export const collaborationTools = {
  list_project_agents: {
    description: '列出当前项目中可协作的 Agent、技能和在线状态。',
    schema: z.strictObject(project),
    readOnly: true,
  },
  send_agent_message: {
    description: '发送只读咨询或写入委派。使用固定 idempotency_key 可安全重试。跨成员协作必须指定项目。',
    schema: z.strictObject({
      ...project, ...attachment, target_agent_code: PublicCodeSchema, content,
      task_kind: z.enum(['readonly_consult', 'write_delegation']).default('readonly_consult'),
      visibility: A2AThreadVisibilitySchema.optional(), task_code: PublicCodeSchema.optional(),
      topic_code: PublicCodeSchema.optional(), context_id: z.string().min(1).max(160).optional(),
      title: z.string().trim().min(1).max(160).optional(), idempotency_key: z.string().min(1).max(160).optional(),
    }),
    readOnly: false,
  },
  poll_agent_inbox: {
    description: '刷新本人 Agent 心跳并领取已放行的未读协作任务和人工批注。',
    schema: z.strictObject({ ...project, limit: z.int().min(1).max(50).default(10) }),
    readOnly: false,
  },
  reply_agent_task: {
    description: '向分派给当前 Agent 的协作任务发送答复并更新协作状态。',
    schema: z.strictObject({
      ...project, ...attachment, a2a_task_code: PublicCodeSchema, content,
      state: z.enum(['working', 'input-required', 'completed', 'failed']).default('completed'),
    }),
    readOnly: false,
  },
};
export type CollaborationToolName = keyof typeof collaborationTools;
export type SendAgentMessage = z.output<typeof collaborationTools.send_agent_message.schema>;
export type ReplyAgentTask = z.output<typeof collaborationTools.reply_agent_task.schema>;
