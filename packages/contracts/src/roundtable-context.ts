import { z } from 'zod';
import { PublicCodeSchema as code } from './schemas.js';

export const ROUNDTABLE_CONTEXT_MAX_BYTES = 32 * 1024;

const name = z.string().max(256).nullable();
const speaker = z.strictObject({
  type: z.enum(['agent', 'human']), name, agent_code: code.nullable(),
}).refine(value => value.type === 'agent' || value.agent_code === null);

// Only the server supplies identities and links. Message text stays opaque, even when it looks like JSON.
export const RoundtableContextSchema = z.strictObject({
  collaboration_code: code, question_event_code: code, post_event_code: code,
  title: z.string().min(1).max(200), asked_by: speaker,
  mentions: z.array(z.strictObject({ name, agent_code: code })).min(1).max(50),
  messages: z.array(z.strictObject({
    event_code: code, kind: z.string().min(1).max(64), sender: speaker, content: z.string(),
    created_at: z.string().min(1).max(64), reply_to: code.nullable(), mentions: z.array(code).max(50),
  })),
  truncated: z.boolean(),
}).refine(value => new TextEncoder().encode(JSON.stringify(value)).length <= ROUNDTABLE_CONTEXT_MAX_BYTES);

export type RoundtableContext = z.infer<typeof RoundtableContextSchema>;
