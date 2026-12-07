import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryCaptureInput, MemoryReadTurnInput } from '../dist/index.js';

const bare = { sessionId: 'session', eventId: 'event', sourceText: '先讨论项目背景。' };
const binding = { topicCode: '0123456789ABCDEFGHJK', requirementCode: '0123456789ABCDEFGHJM', expectedHead: null, expectedRevision: 1 };

test('capture supports project/session provenance without requirement binding', () => {
  assert.equal(MemoryCaptureInput.safeParse(bare).success, true);
  assert.equal(MemoryCaptureInput.safeParse({ ...bare, ...binding }).success, true);
});

test('capture rejects every incomplete requirement/version binding', () => {
  for (const missing of Object.keys(binding)) {
    const partial = { ...bare, ...binding }; delete partial[missing];
    assert.equal(MemoryCaptureInput.safeParse(partial).success, false, missing);
  }
  assert.equal(MemoryCaptureInput.safeParse({ ...bare, expectedHead: null }).success, false);
});

test('read steps declare their goal and scope while the server owns the turn identity and balances', () => {
  const action = { kind: 'search', scope: 'project', query: 'PoolTimeout' };
  const step = { goal: 'diagnosis', action };
  assert.equal(MemoryReadTurnInput.safeParse(step).success, true);
  for (const fields of [{ remaining: { calls: 9 } }, { principalCode: 'owner' }, { allowPersonal: true }]) {
    assert.equal(MemoryReadTurnInput.safeParse({ ...step, ...fields }).success, false);
  }
  assert.equal(MemoryReadTurnInput.safeParse({ ...step, action: { ...action, scope: undefined } }).success, false);
  assert.equal(MemoryReadTurnInput.safeParse({ ...step, action: { ...action,
    dateFrom: '2026-12-02T00:00:00Z', dateTo: '2026-12-01T00:00:00Z' } }).success, false);
});
