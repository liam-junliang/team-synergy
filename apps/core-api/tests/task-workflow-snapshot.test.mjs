import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sql } from 'drizzle-orm';
import { createPublicCode, createTaskWebDelivery } from '@team-synergy/application';
import { closeDb, openDb } from '@team-synergy/persistence';
import { remoteMcpTools } from '../dist/remote-mcp-tools.js';
import { setupTaskWorkflow } from './task-web-fixture.mjs';

for (const entry of ['web/CLI', 'HTTP Connector']) {
  test(`${entry} reads execution and delivery from one snapshot during evidence supplementation`, async t => {
    const { db, task, actors, project, apply, inspect, success } = await setupTaskWorkflow(t);
    await success(apply('original', {
      action: 'record_delivery', artifact_uri: 'https://example.test/review', content_hash: 'c'.repeat(40),
      acceptance_refs: ['AC-1', 'AC-2'], summary: 'Checked both cases',
    }));
    await success(apply('next', { action: 'start_review' }));
    const submission_code = (await inspect()).delivery.submission_code;
    await success(apply('next', { action: 'finish_review', result: 'request_evidence', submission_code,
      acceptance_refs: ['AC-2'], summary: 'Show the test log for AC-2' }));
    const before = await inspect('original');
    const tools = remoteMcpTools(db, {
      connectionCode: createPublicCode(), principalCode: actors.original.code, projectCode: project.code,
      allowPersonalMemory: false, allowTaskWrite: true,
    }, async () => { throw new Error('Unexpected bridge call'); }, 'https://example.test');
    const read = entry === 'web/CLI' ? () => inspect('original')
      : () => tools.find(tool => tool.name === 'get_task_workflow').execute({ task_code: task.code });

    // Use a second pool so the writer can commit even with a one-connection reader pool.
    const writer = await openDb({ databaseUrl: process.env.TSP_TEST_DATABASE_URL, migrate: false, poolMax: 1 });
    t.after(() => closeDb(writer));
    // The first response must still describe the outstanding request, including its version.
    const transaction = db.transaction.bind(db);
    let snapshots = 0;
    const spy = t.mock.method(db, 'transaction', (operation, options) => transaction(async tx => {
      if (options?.accessMode === 'read only') {
        snapshots++;
        const [state] = (await tx.execute(sql`select current_setting('transaction_isolation') as isolation,
          current_setting('transaction_read_only') as readonly, base_snapshot from tasks where code = ${task.code}`)).rows;
        assert.deepEqual(state, { isolation: 'repeatable read', readonly: 'on', base_snapshot: before.base_snapshot });
        await createTaskWebDelivery(writer).apply(task.code, actors.original.code, { action: 'supplement_evidence',
          base_snapshot: before.base_snapshot, submission_code,
          acceptance_refs: ['AC-2'], summary: 'Confirmed the second run succeeded' });
      }
      return operation(tx);
    }, options));
    const first = await read().finally(() => spy.mock.restore());
    assert.equal(snapshots, 1, 'both views must share a single read-only transaction');
    assert.equal(first.status, 'submitted');
    assert.equal(first.execution.base_snapshot, before.base_snapshot);
    assert.equal(first.base_snapshot, first.execution.base_snapshot);
    assert.equal(first.delivery.base_snapshot, first.base_snapshot);
    assert.equal(first.delivery.review_status, 'needs_evidence');
    assert.equal(first.delivery.can_record_delivery, true);
    assert.equal(first.delivery.review_reason, 'Show the test log for AC-2');

    const next = await read();
    assert.equal(next.base_snapshot, before.base_snapshot + 1);
    assert.equal(next.execution.base_snapshot, next.base_snapshot);
    assert.equal(next.delivery.base_snapshot, next.base_snapshot);
    assert.equal(next.delivery.review_status, 'waiting');
    assert.equal(next.delivery.can_record_delivery, false);
    assert.equal(next.delivery.submission_code, submission_code);
  });
}
