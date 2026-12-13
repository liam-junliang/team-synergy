import test from 'node:test';
import assert from 'node:assert/strict';
import * as application from '../dist/index.js';
import { withIntegrityFixture } from '../../../scripts/orphan-fixture.mjs';

const baseUrl = process.env.TSP_TEST_DATABASE_URL;
test('personal-memory management is exported independently of requirement use cases', () => {
  assert.equal(typeof application.createPersonalMemoryUseCases, 'function');
});

async function fixture(db) {
  const q = (text, values = []) => db.$client.query(text, values).then(result => result.rows[0]);
  const project = await q("select * from projects where name='Fixture A'");
  const user = await q("select * from users where account='integrity.fixture'");
  const actor = { projectCode: project.code, principalCode: user.code };
  return { q, project, user, actor, memory: application.createMemorySliceUseCases(db),
    personal: application.createPersonalMemoryUseCases(db) };
}

test('unbound discussions and private preferences retain provenance without inventing requirements', { skip: !baseUrl }, async () =>
  withIntegrityFixture(baseUrl, 'memoryunbound', async db => {
    const { q, actor, memory, personal } = await fixture(db);
    assert.deepEqual(await memory.inspect(actor), {});
    await assert.rejects(memory.inspect({ ...actor, topicCode: '0123456789ABCDEFGHJK' }), { code: 'memory_invalid' });
    const event = { ...actor, sessionId: 'unbound', eventId: 'one', sourceText: '先讨论退款边界。我习惯中文说明。',
      parts: [{ kind: 'discussion', text: '先讨论退款边界。' }, { kind: 'preference', text: '我习惯中文说明。' }] };
    const [a, b] = await Promise.all([memory.capture(event), memory.capture(event)]);
    assert.equal(a.receiptCode, b.receiptCode);
    assert.equal(a.expectedRevision, null); assert.equal(a.expectedHead, null);
    assert.equal((await memory.search({ ...actor, scope: 'project', query: '退款' }))[0].state, 'discussed');
    assert.equal((await memory.brief({ ...actor, scope: 'project' })).length, 1);
    assert.equal((await personal.list({ principalCode: actor.principalCode })).items.length, 1);
    assert.deepEqual(await q('select (select count(*)::int from requirements) requirements,(select count(*)::int from requirement_topics) topics'), { requirements: 0, topics: 0 });
    await assert.rejects(memory.capture({ ...actor, sessionId: 'unbound', eventId: 'adopt', sourceText: '就按这个方案做。', parts: [{ kind: 'adopt', text: '就按这个方案做。' }] }), { code: 'memory_ambiguous' });
    await assert.rejects(memory.capture({ ...event, topicCode: '0123456789ABCDEFGHJK' }), { code: 'memory_invalid' });
    await assert.rejects(memory.capture({ ...event, sourceText: '换掉来源。' }), { code: 'memory_event_conflict' });
  }));

test('personal edits serialize, invalidate old citations and keep immutable provenance; withdrawal can be restored', { skip: !baseUrl }, async () =>
  withIntegrityFixture(baseUrl, 'personalrevision', async db => {
    const { q, actor, memory, personal } = await fixture(db);
    const captured = await memory.capture({ ...actor, sessionId: 'personal', eventId: 'one', sourceText: '我习惯中文说明。', parts: [{ kind: 'preference', text: '我习惯中文说明。' }] });
    const source = captured.items[0].source;
    await q("update memory_projection_jobs set status='processing',generation=4,lease_until=now()+interval '5 minutes',external_ref='old-private-ref'");
    const changes = await Promise.allSettled([
      personal.edit({ principalCode: actor.principalCode, source, expectedRevision: 1, text: '提交说明应使用中文。' }),
      personal.edit({ principalCode: actor.principalCode, source, expectedRevision: 1, text: '提交说明使用双语。' }),
    ]);
    assert.equal(changes.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(changes.find(result => result.status === 'rejected').reason.code, 'memory_revision_conflict');
    const current = await personal.read({ principalCode: actor.principalCode, source });
    assert.equal(current.revision, 2); assert.notEqual(current.revisionSource, source);
    const beforeInvalidTarget = await q('select (select count(*)::int from memory_fragments) fragments,(select sum(generation)::int from memory_projection_jobs) generations');
    for (const operation of [() => personal.read({ principalCode: actor.principalCode, source: current.revisionSource }),
      () => personal.edit({ principalCode: actor.principalCode, source: current.revisionSource, expectedRevision: 2, text: '不得产生假失败。' }),
      () => personal.withdraw({ principalCode: actor.principalCode, source: current.revisionSource, expectedRevision: 2 })]) {
      await assert.rejects(operation(), { code: 'memory_not_found' });
    }
    assert.deepEqual(await q('select (select count(*)::int from memory_fragments) fragments,(select sum(generation)::int from memory_projection_jobs) generations'), beforeInvalidTarget);
    assert.equal(current.history.length, 2); assert.equal(current.history[0].text, '我习惯中文说明。');
    assert.deepEqual(await memory.readSources({ ...actor, sources: [source] }), []);
    assert.deepEqual(await memory.search({ ...actor, scope: 'personal', query: '只有向量可命中的旧词', engineRefs: ['old-private-ref'] }), []);
    assert.equal((await memory.readSources({ ...actor, sources: [current.revisionSource] })).length, 1);
    assert.equal((await memory.replay({ ...actor, sessionId: 'personal', eventId: 'one', sourceText: '我习惯中文说明。' })).items.length, 1);
    const withdrawn = await personal.withdraw({ principalCode: actor.principalCode, source, expectedRevision: 2, reason: '暂不适用' });
    assert.equal(withdrawn.status, 'withdrawn'); assert.equal(withdrawn.revision, 3);
    assert.deepEqual(await memory.brief({ ...actor, scope: 'personal' }), []);
    assert.deepEqual(await memory.readSources({ ...actor, sources: [current.revisionSource] }), []);
    assert.equal((await personal.list({ principalCode: actor.principalCode })).items.length, 0);
    assert.equal((await personal.list({ principalCode: actor.principalCode, status: 'withdrawn' })).items.length, 1);
    const restored = await personal.edit({ principalCode: actor.principalCode, source, expectedRevision: 3, text: '恢复中文提交说明。', reason: '重新启用' });
    assert.equal(restored.revision, 4); assert.equal(restored.status, 'active');
    assert.equal(restored.applicability, 'project'); assert.equal(restored.provenance.eventId, 'one');
    assert.deepEqual(await q("select count(*)::int count from memory_projection_jobs where operation='delete' and status='pending'"), { count: 3 });
    assert.equal((await q('select min(generation)::int generation from memory_projection_jobs where generation>1')).generation, 2);
    assert.equal((await q("select count(*)::int count from memory_projection_jobs where operation='delete' and lease_until is not null")).count, 0);
  }));

test('personal ownership and scope never expand to another member or project', { skip: !baseUrl }, async () =>
  withIntegrityFixture(baseUrl, 'personalscope', async db => {
    const { q, actor, project, memory, personal } = await fixture(db);
    const other = await q("insert into users(account,display_name,created_at) values('other','Other',now()) returning id,code");
    await q("insert into members(project_id,principal_id,role,display_name,created_at) values($1,$2,'member','Other',now())", [project.id, other.id]);
    await assert.rejects(memory.capture({ ...actor, principalCode: other.code, sessionId: 'unbound-member', eventId: 'adopt',
      sourceText: '就按这个方案做。', parts: [{ kind: 'adopt', text: '就按这个方案做。' }] }), { code: 'memory_ambiguous' });
    assert.deepEqual(await q('select (select count(*)::int from memory_capture_receipts) receipts,(select count(*)::int from memory_projection_jobs) jobs'), { receipts: 0, jobs: 0 });
    const capture = await memory.capture({ ...actor, sessionId: 'private', eventId: 'one', sourceText: '只在本项目使用中文。', parts: [{ kind: 'preference', text: '只在本项目使用中文。' }] });
    const source = capture.items[0].source;
    assert.deepEqual((await personal.list({ principalCode: other.code })).items, []);
    for (const operation of [() => personal.read({ principalCode: other.code, source }),
      () => personal.edit({ principalCode: other.code, source, expectedRevision: 1, text: '盗改。' }),
      () => personal.withdraw({ principalCode: other.code, source, expectedRevision: 1 })]) await assert.rejects(operation(), { code: 'memory_not_found' });
    const projectB = await q("select code from projects where name='Fixture B'");
    assert.deepEqual(await memory.brief({ ...actor, projectCode: projectB.code, scope: 'personal' }), []);
    const updated = await personal.edit({ principalCode: actor.principalCode, source, expectedRevision: 1, text: '在所有项目中，我都偏好中文。' });
    assert.equal(updated.applicability, 'project');
    assert.deepEqual(await memory.brief({ ...actor, projectCode: projectB.code, scope: 'personal' }), []);
    const global = await memory.capture({ ...actor, sessionId: 'private', eventId: 'global', sourceText: '在所有项目中我习惯先读摘要。',
      parts: [{ kind: 'preference', text: '在所有项目中我习惯先读摘要。', applicability: 'account' }] });
    const globalEdit = await personal.edit({ principalCode: actor.principalCode, source: global.items[0].source, expectedRevision: 1, text: '先阅读当前背景摘要。' });
    assert.equal(globalEdit.applicability, 'account');
    assert.deepEqual((await memory.brief({ ...actor, projectCode: projectB.code, scope: 'personal' })).map(row => row.text), ['先阅读当前背景摘要。']);
  }));

test('private history stays editable after project access is revoked without revealing later project names',
  { skip: !baseUrl }, async () => withIntegrityFixture(baseUrl, 'personalhistory', async db => {
    const { q, project, memory, personal } = await fixture(db);
    const member = await q("insert into users(account,display_name,created_at) values('former.member','Former member',now()) returning id,code");
    await q("update projects set member_policy='private' where id=$1", [project.id]);
    await q("insert into members(project_id,principal_id,role,display_name,created_at) values($1,$2,'member','Member',now())", [project.id, member.id]);
    const actor = { principalCode: member.code, projectCode: project.code };
    const text = '我习惯先复核原始资料。';
    const capture = await memory.capture({ ...actor, sessionId: 'history', eventId: 'before', sourceText: text, parts: [{ kind: 'preference', text }] });
    const target = { principalCode: actor.principalCode, source: capture.items[0].source };
    await q("update projects set name='历史项目' where id=$1", [project.id]);
    const named = await personal.read(target);
    assert.equal(named.projectName, '历史项目');
    assert.ok(!named.historicalProject, 'a literal project name must not be translated as a fallback');

    await q('delete from members where project_id=$1 and principal_id=$2', [project.id, member.id]);
    await q("update projects set name='PRIVATE_RENAME_AFTER_EXIT' where id=$1", [project.id]);
    await assert.rejects(memory.brief({ ...actor, scope: 'personal' }), { code: 'project_forbidden' });
    const details = [
      (await personal.list(actor)).items[0],
      (await personal.list({ ...actor, query: '原始资料' })).items[0],
      await personal.read(target),
      await personal.edit({ ...target, expectedRevision: 1, text: '我习惯先查来源。' }),
      await personal.renew({ ...target, expectedRevision: 2 }),
      await personal.withdraw({ ...target, expectedRevision: 2 }),
      (await personal.list({ ...actor, status: 'withdrawn' })).items[0],
      (await personal.list({ ...actor, status: 'withdrawn', query: '查来源' })).items[0],
    ];
    assert.deepEqual((await personal.list({ ...actor, status: 'all', query: '原始资料' })).items, []);
    await assert.rejects(personal.list({ ...actor, query: ' ' }), { code: 'memory_invalid' });
    for (const item of details) {
      assert.equal(item.history[0].text, text);
      assert.equal(item.projectCode, project.code);
      assert.equal(item.projectName, '历史项目');
      assert.equal(item.historicalProject, true);
    }
    assert.doesNotMatch(JSON.stringify(details), /PRIVATE_RENAME_AFTER_EXIT/);
  }));

test('a full preferences page preserves current revision order and history with a bounded query count',
  { skip: !baseUrl }, async t => withIntegrityFixture(baseUrl, 'personalpage', async db => {
    const { q, project, user, actor, personal } = await fixture(db);
    const receipt = await q(`insert into memory_capture_receipts (project_id, principal_id, session_key, event_key, source_hash)
      values ($1, $2, 'fixture-session', 'fixture-event', 'fixture') returning id`, [project.id, user.id]);
    await q(`insert into memory_fragments (receipt_id, state, text)
      select $1, 'preference', '私有偏好 ' || i from generate_series(1, 105) as i`, [receipt.id]);
    const oldest = await q('select code from memory_fragments where receipt_id=$1 order by id limit 1', [receipt.id]);
    const edited = await personal.edit({ principalCode: user.code, source: oldest.code, expectedRevision: 1, text: '最新修订' });

    let query;
    db.$client.once('acquire', client => { query = t.mock.method(client, 'query'); });
    const page = await personal.list(actor);
    const calls = query.mock.callCount();
    query.mock.restore();
    t.diagnostic(`Loaded ${page.items.length} complete histories in ${calls} database calls including transaction boundaries`);
    assert.equal(page.truncated, true);
    assert.equal(page.items.length, 100);
    assert.deepEqual(page.items[0], edited);
    assert.equal(page.items[1].text, '私有偏好 105');
    assert.equal(page.items.at(-1).text, '私有偏好 7');
    assert.ok(calls <= 8, `expected a bounded number of queries, got ${calls}`);
    assert.equal(page.nextCursor, page.items.at(-1).revisionSource);
    const summary = await personal.list({ ...actor, view: 'summary' });
    assert.equal(summary.nextCursor, page.nextCursor);
    assert.deepEqual(summary.items, page.items.map(({ history: _history, ...item }) => item));
    const anchor = page.items.at(-1);
    await personal.edit({ principalCode: user.code, source: anchor.source, expectedRevision: 1, text: '并发更新' });
    await personal.withdraw({ principalCode: user.code, source: anchor.source, expectedRevision: 2 });
    db.$client.once('acquire', client => { query = t.mock.method(client, 'query'); });
    const tail = await personal.list({ ...actor, cursor: page.nextCursor });
    const tailCalls = query.mock.callCount();
    query.mock.restore();
    assert.deepEqual(tail.items.map(item => item.text), [6, 5, 4, 3, 2].map(i => '私有偏好 ' + i));
    assert.equal(tail.truncated, false);
    assert.equal(tail.nextCursor, undefined);
    assert.ok(tailCalls <= 8, `expected a bounded number of queries, got ${tailCalls}`);
    db.$client.once('acquire', client => { query = t.mock.method(client, 'query'); });
    const shortTail = await personal.list({ ...actor, cursor: page.nextCursor, view: 'summary' });
    const shortCalls = query.mock.callCount();
    query.mock.restore();
    assert.deepEqual(shortTail.items, tail.items.map(({ history: _history, ...item }) => item));
    t.diagnostic('Unedited summary page with cursor, SQL calls=' + shortCalls);
    assert.ok(shortCalls <= tailCalls, 'an unedited summary needs no separate old job lookup');
    t.diagnostic(`Loaded the next page after its anchor changed in ${tailCalls} database calls`);
  }));

test('summary pages keep live projection state without selecting old revisions or their text',
  { skip: !baseUrl }, async t => withIntegrityFixture(baseUrl, 'personalsummary', async db => {
    const { q, project, user, actor, personal } = await fixture(db);
    const receipt = await q(`insert into memory_capture_receipts (project_id, principal_id, session_key, event_key, source_hash)
      values ($1, $2, 'fixture-session', 'fixture-event', 'fixture') returning id`, [project.id, user.id]);
    const root = await q(`insert into memory_fragments(receipt_id, state, text)
      values ($1,'preference',repeat('旧版',1900)) returning id,code`, [receipt.id]);
    let latest = root;
    for (let i = 2; i <= 50; i++) {
      latest = await q(`insert into memory_fragments(receipt_id,state,text,root_id,supersedes_id,revision,change_reason)
        values ($1,'preference',$2,$3,$4,$5,'历史修改原因') returning id,code`,
      [receipt.id, i === 50 ? '当前的偏好' : '旧版'.repeat(1900), root.id, latest.id, i]);
    }
    await q(`insert into memory_projection_jobs(fragment_id, engine, operation, status, last_error)
      values ($1, 'openviking', 'delete', 'needs_reconcile', 'cleanup delayed'), ($2, 'openviking', 'upsert', 'synced', null)`,
    [root.id, latest.id]);
    const full = await personal.list(actor);
    assert.equal(full.items[0].history.length, 50);
    let query;
    db.$client.once('acquire', client => { query = t.mock.method(client, 'query'); });
    const summary = await personal.list({ ...actor, view: 'summary' });
    const results = await Promise.all(query.mock.calls.map(call => call.result));
    query.mock.restore();
    t.diagnostic('Raw JSON bytes, 50 revisions, full=' + Buffer.byteLength(JSON.stringify(full))
      + ' summary=' + Buffer.byteLength(JSON.stringify(summary)) + ' SQL calls=' + results.length);
    const { history, ...expected } = full.items[0];
    assert.equal(history[0].text, '旧版'.repeat(1900));
    assert.deepEqual(expected.projection, { status: 'needs_reconcile', operation: 'upsert', generation: 1,
      cleanupPending: true, lastError: 'cleanup delayed' });
    assert.deepEqual(summary, { items: [expected], truncated: false });
    assert.ok(results.length <= 8);
    for (const result of results) {
      assert.doesNotMatch(JSON.stringify(result?.rows, (_, v) => typeof v === 'bigint' ? String(v) : v), /旧版|历史修改原因/);
    }
    assert.deepEqual(await personal.list({ ...actor, view: 'summary', query: '当前' }), summary);
    assert.deepEqual((await personal.list({ ...actor, view: 'summary', query: '旧版' })).items, []);
    assert.deepEqual(await personal.read({ ...actor, source: root.code }), full.items[0]);
    const selected = { principalCode: user.code, source: root.code, view: 'summary' };
    db.$client.once('acquire', client => { query = t.mock.method(client, 'query'); });
    const current = await personal.read(selected);
    const reads = await Promise.all(query.mock.calls.map(call => call.result));
    query.mock.restore();
    assert.deepEqual(current, expected);
    t.diagnostic('Selected summary bytes=' + Buffer.byteLength(JSON.stringify(current)) + ' SQL calls=' + reads.length);
    assert.ok(reads.length <= 6, 'single-source polling should select the latest revision by the stable source code');
    for (const result of reads) {
      assert.doesNotMatch(JSON.stringify(result?.rows, (_, v) => typeof v === 'bigint' ? String(v) : v), /旧版|历史修改原因/);
    }
    await assert.rejects(personal.read({ ...selected, source: latest.code }), { code: 'memory_not_found' });
    const withdrawn = await personal.withdraw({ ...actor, source: root.code, expectedRevision: 50 });
    const { history: archivedHistory, ...archived } = withdrawn;
    assert.equal(archivedHistory.length, 51);
    assert.deepEqual(await personal.read(selected), archived);
    assert.deepEqual(await personal.list({ ...actor, view: 'summary', status: 'withdrawn' }), { items: [archived], truncated: false });
  }));
