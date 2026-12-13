import assert from 'node:assert/strict';
import { test } from 'node:test';
import { taskContent, taskListContent } from '../dist/remote-mcp-output.js';

const task = { task_code: 'T', projectCode: 'P', status: 'draft', url: 'https://example.test', base_snapshot: 2 };

test('content cursors never emit or accept the middle of a Unicode surrogate pair', () => {
  const prefix = JSON.stringify({ ...task, brief: '' }).length - 2;
  const item = { ...task, brief: 'x'.repeat(23999 - prefix) + '😀'.repeat(44000) };
  const first = taskContent(item);
  assert.equal(first.content_json.length, 23999);
  assert.throws(() => taskContent(item, first.content_sha256 + ':24000'), { code: 'validation_failed' });
  let body = '';
  for (let page = first; page; page = page.next_cursor ? taskContent(item, page.next_cursor) : null) {
    assert.equal(page.content_json.isWellFormed(), true);
    body += page.content_json;
  }
  assert.deepEqual(JSON.parse(body), item);
});

test('small task responses preserve their shape, oversized summaries never present partial acceptance criteria', () => {
  const item = { ...task, title: '😀'.repeat(80), brief: 'small', acceptance: [{ id: 'AC1', text: 'green' }] };
  const page = { data: [item], limit: 25, total: 1 };
  assert.deepEqual(taskContent(item), item);
  assert.deepEqual(taskListContent(page), page);
  const summary = taskListContent({ ...page, data: [{ ...item, brief: '体'.repeat(45000) }] });
  assert.equal(summary.summary_only, true);
  assert.deepEqual(summary.data, [{ ...task, title_preview: '😀'.repeat(50), acceptance_count: 1 }]);
});
