import { PUBLIC_CODE_BYTE_LENGTH, publicCodeFromBytes } from '../../../packages/contracts/src/public-code';
import type { CreateTaskInput } from './api';

export type TaskDraftRequest = CreateTaskInput & { idempotency_key: string };

// Keep receipts only for submissions or Agent previews of this open form.
export function createTaskAttempt() {
  const keys = new Map<string, string>();
  return (input: CreateTaskInput): TaskDraftRequest => {
    const payload = JSON.stringify(input);
    let key = keys.get(payload);
    if (!key) {
      key = 'draft-' + publicCodeFromBytes(crypto.getRandomValues(new Uint8Array(PUBLIC_CODE_BYTE_LENGTH)));
      keys.set(payload, key);
    }
    return { ...input, idempotency_key: key };
  };
}
