import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryCaptureInput, MemoryReadTurnInput, memoryTaskAnswerContext } from '../dist/index.js';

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
  assert.equal(MemoryReadTurnInput.safeParse({ ...step, needs: ['project_original', 'personal_preference'] }).success, true);
  assert.equal(MemoryReadTurnInput.safeParse({ ...step, needs: ['project_original', 'project_original'] }).success, false);
  for (const fields of [{ remaining: { calls: 9 } }, { principalCode: 'owner' }, { allowPersonal: true }]) {
    assert.equal(MemoryReadTurnInput.safeParse({ ...step, ...fields }).success, false);
  }
  assert.equal(MemoryReadTurnInput.safeParse({ ...step, action: { ...action, scope: undefined } }).success, false);
  assert.equal(MemoryReadTurnInput.safeParse({ ...step, action: { ...action,
    dateFrom: '2026-12-02T00:00:00Z', dateTo: '2026-12-01T00:00:00Z' } }).success, false);
});

test('the final context includes only the original excerpts referenced by a terminal proof', () => {
  const source = binding.topicCode, revoked = binding.requirementCode;
  const previous = { evidence: [
    { kind: 'navigation', source, data: { scope: 'project', text: 'directory only' } },
    { kind: 'documented', source, data: { scope: 'project', text: 'first page' } },
    { kind: 'documented', source, data: { scope: 'project', text: 'second page' } },
    { kind: 'preference', source: revoked, data: { scope: 'personal', text: 'revoked preference' } },
  ] };
  const proof = { citations: { project_original: source }, missing: ['personal_preference'] };
  assert.equal(memoryTaskAnswerContext([previous, { status: 'continue', proof }]), undefined);
  assert.deepEqual(memoryTaskAnswerContext([previous, { status: 'clarify', proof }]), {
    status: 'clarify', evidence: [{ need: 'project_original', source, text: 'first page\nsecond page' }], missing: ['personal_preference'],
  });
  assert.deepEqual(memoryTaskAnswerContext([{ status: 'finished', proof: { citations: { project_original: source }, missing: [] } }]).missing,
    ['project_original'], 'a host that has discarded the original cannot claim to hold the evidence');
});
