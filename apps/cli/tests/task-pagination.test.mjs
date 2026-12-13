import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApiClient } from '../dist/api-client.js';

test('CLI task array consumer follows pages without dropping filters or tasks', async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async url => {
    const parsed = new URL(String(url));
    calls.push(parsed);
    const offset = Number(parsed.searchParams.get('offset'));
    return new Response(JSON.stringify({ ok: true, data: [{ task_code: `task-${offset}` }], total: 3,
      page: offset + 1, has_more: offset < 2 }), { headers: { 'content-type': 'application/json' } });
  };
  try {
    const result = await createApiClient({ baseUrl: 'http://localhost', principalCode: 'test' })
      .listTasks('?project_code=PROJECT&status=running&limit=1');
    assert.deepEqual(result, { ok: true, data: [{ task_code: 'task-0' }, { task_code: 'task-1' }, { task_code: 'task-2' }] });
    assert.deepEqual(calls.map(url => url.searchParams.get('offset')), ['0', '1', '2']);
    assert.ok(calls.every(url => url.searchParams.get('project_code') === 'PROJECT' && url.searchParams.get('status') === 'running'));
  } finally { globalThis.fetch = originalFetch; }
});

test('需求过滤必须每页获得同一需求的回显，忽略筛选的旧服务不能冒充成功，单页保留继续读取的信息', async t => {
  let ack;
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    const params = new URL(url).searchParams;
    calls++;
    assert.equal(params.get('requirement_code'), 'R1');
    assert.equal(params.get('project_code'), 'P1');
    const offset = Number(params.get('offset'));
    return Response.json({ ok: true, requirement_code: ack, data: [{ task_code: 'T' + offset, project_code: 'P1' }],
      page: offset + 1, total: 2, has_more: offset === 0 });
  });
  const client = createApiClient({ baseUrl: 'http://localhost', principalCode: 'test' });
  const list = options => client.listTasks('?project_code=P1&requirement_code=R1&limit=1', options);
  for (const value of [undefined, 'R2']) {
    ack = value;
    const result = await list();
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'task_filter_not_supported');
    assert.equal(result.data, undefined);
  }
  assert.equal(calls, 2);
  ack = 'R1';
  const first = await list({ singlePage: true });
  assert.equal(first.has_more, true);
  assert.equal(first.page, 1);
  assert.equal(first.total, 2);
  assert.deepEqual((await list()).data.map(row => row.task_code), ['T0', 'T1']);
  assert.equal(calls, 5);
});
