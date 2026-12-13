import assert from 'node:assert/strict';
import test from 'node:test';
import { agentWorkspaceActionByName, agentWorkspaceInputSchema, agentWorkspaceRequest } from '../dist/agent-actions.js';
import { DefectSchema } from '../dist/schemas.js';

const projectCode = '00000000000000000001';
const defect_code = '00000000000000000002';
const roundCode = '00000000000000000003';

test('缺陷列表保留首次和回退后的轮次、当前与历史任务', () => {
  const legacy = {
    defect_code, feature_code: projectCode, title: '导出为空', severity: 'high',
    reported_by_user_code: projectCode, description: '', status: 'triaged',
  };
  assert.equal(DefectSchema.parse(legacy).round_code, undefined);
  assert.equal(DefectSchema.parse({ ...legacy, round_code: null }).round_code, null);
  const fix_tasks = [false, true].map((current_round, i) => ({
    task_code: '0000000000000000000' + (4 + i), title: '修复导出', status: 'verified',
    current_round, assignee_principal_code: null, created_at: '2026-12-01T00:00:00Z',
  }));
  const row = DefectSchema.parse({ ...legacy, round_code: roundCode, fix_tasks });
  assert.equal(row.round_code, roundCode);
  assert.deepEqual(row.fix_tasks, fix_tasks);
});

test('缺陷流转工具保留显式 null 与编码，旧客户端可省略轮次', () => {
  const action = agentWorkspaceActionByName('transition_defect');
  for (const fixed of [null, projectCode]) {
    const schema = agentWorkspaceInputSchema(action, fixed);
    const input = { ...(fixed ? {} : { projectCode }), defect_code, to: 'triaged' };
    for (const extra of [{}, { expected_round_code: null }, { expected_round_code: roundCode }]) {
      const parsed = schema.parse({ ...input, ...extra });
      assert.deepEqual(agentWorkspaceRequest(action, parsed), {
        method: 'POST', url: '/defects/' + defect_code + '/transition', payload: { to: 'triaged', ...extra },
      });
    }
    for (const invalid of ['first', '', false, 0]) {
      assert.equal(schema.safeParse({ ...input, expected_round_code: invalid }).success, false);
    }
  }
});
