import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Client, Pool } from 'pg';
import { asc, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { schema } from '@team-synergy/persistence';
import { createProjectStructureUseCases, createProjectUseCases } from '../dist/index.js';
import { insertProject, seedWorkspaceProject, useTestDb } from './test-db.mjs';

const fixture = useTestDb(import.meta.url);

async function setup(kind) {
  const db = fixture.db;
  const { team, project, users } = await seedWorkspaceProject(db, { users: [
    { key: 'owner', account: 'order-owner', displayName: 'Owner', teamRole: 'owner', projectRole: 'owner' },
    { key: 'admin', account: 'order-admin', displayName: 'Admin', projectRole: 'admin' },
    { key: 'member', account: 'order-member', displayName: 'Member' },
    { key: 'viewer', account: 'order-viewer', displayName: 'Viewer', projectRole: 'viewer' },
  ] });
  const feature = kind === 'feature';
  const table = feature ? schema.features : schema.projectModules;
  const tableName = feature ? 'features' : 'project_modules';
  const statements = [];
  const observed = drizzle(db.$client, { schema, logger: { logQuery: sql => statements.push(sql) } });
  const list = () => db.select().from(table).where(eq(table.project_id, project.id)).orderBy(asc(table.sort_order), asc(table.id));
  const add = (count, scope = project) => db.insert(table).values(Array.from({ length: count }, (_, index) => ({
    project_id: scope.id, sort_order: index, status: index === 1 ? 'archived' : 'active',
    ...(feature ? { title: 'Feature ' + index } : { name: 'Module ' + index, created_at: 't0', updated_at: 't0' }),
  }))).returning();
  const reorder = (codes, actor = users.admin, store = observed) => {
    const args = { projectCode: project.code, principalCode: actor.code };
    return feature
      ? createProjectUseCases(store).reorderFeatures({ ...args, featureCodes: codes })
      : createProjectStructureUseCases(store).reorderModules({ ...args, moduleCodes: codes });
  };
  return { db, table, tableName, users, team, project, list, add, reorder, statements };
}

async function waitForBlock(holder, blockerPid, finished) {
  const deadline = Date.now() + 10000;
  while (true) {
    const { rows } = await holder.query(
      'select pid from pg_locks where not granted and $1::integer = any(pg_blocking_pids(pid)) limit 1',
      [blockerPid]);
    if (rows.length) return rows[0].pid;
    assert.ok(!finished() && Date.now() < deadline, 'reorder did not wait on the locked entity');
    await delay(10);
  }
}

// The blocker lives outside the application pool so the probe also runs with one pooled connection.
async function whileWaiting(ctx, blockedId, invoke, change) {
  const holder = new Client({ connectionString: fixture.databaseUrl });
  await holder.connect();
  let pending;
  try {
    await holder.query('begin');
    await holder.query('select id from ' + ctx.tableName + ' where id = $1 for update', [blockedId]);
    let finished = false;
    pending = invoke().finally(() => { finished = true; });
    const pid = await waitForBlock(holder, holder.processID, () => finished);
    await change(holder, pid);
    await holder.query('commit');
    return await pending;
  } finally {
    await holder.end();
    await pending;
  }
}

for (const kind of ['module', 'feature']) {
  test(kind + ' order: empty, duplicate, incomplete and foreign sets, permissions and archived projects', async () => {
    const ctx = await setup(kind);
    assert.equal((await ctx.reorder([], ctx.users.owner)).ok, true);
    const [a, b] = await ctx.add(2);
    const other = await insertProject(ctx.db, { teamId: ctx.team.id, name: 'Foreign' });
    const [foreign] = await ctx.add(1, other);
    const before = await ctx.list();
    for (const codes of [[], [a.code], [a.code, a.code], [a.code, foreign.code], [a.code, b.code, foreign.code]]) {
      const invalid = await ctx.reorder(codes);
      assert.equal(invalid.error?.code, kind + '_order_invalid');
      assert.doesNotMatch(invalid.error.message, /Feature/);
    }
    for (const actor of [ctx.users.member, ctx.users.viewer]) {
      assert.equal((await ctx.reorder([b.code, a.code], actor)).error?.code, kind === 'feature' ? 'feature_forbidden' : 'project_forbidden');
    }
    await ctx.db.update(schema.projects).set({ status: 'archived' }).where(eq(schema.projects.id, ctx.project.id));
    assert.equal((await ctx.reorder([b.code, a.code])).error?.code, 'project_archived');
    assert.deepEqual(await ctx.list(), before);
  });

  test(kind + ' order: one bulk update and bounded SQL for 2 and 32 records', async t => {
    const ctx = await setup(kind);
    const apply = async () => {
      const codes = (await ctx.list()).map(row => row.code).reverse();
      ctx.statements.length = 0;
      const result = await ctx.reorder(codes);
      assert.deepEqual(result, { ok: true, data: { [kind + '_codes']: codes } });
      const rows = await ctx.list();
      assert.deepEqual(rows.map(row => row.code), codes);
      assert.deepEqual(rows.map(row => row.sort_order), codes.map((_, index) => index));
      if (kind === 'module') {
        assert.notEqual(rows[0].updated_at, 't0');
        assert.equal(new Set(rows.map(row => row.updated_at)).size, 1);
      }
      return { total: ctx.statements.length, updates: ctx.statements.filter(sql => /^update /i.test(sql)).length };
    };
    await ctx.add(2);
    const small = await apply();
    await ctx.add(30);
    const large = await apply();
    t.diagnostic(kind + ' order SQL for 2 and 32 rows: ' + JSON.stringify({ small, large }));
    assert.equal(large.updates, 1);
    assert.deepEqual(large, small);
  });

  test(kind + ' order: a manager demoted while waiting cannot change the order', async () => {
    const ctx = await setup(kind);
    const [a, b] = await ctx.add(2);
    const result = await whileWaiting(ctx, b.id, () => ctx.reorder([b.code, a.code]), holder =>
      holder.query("update members set role = 'viewer' where project_id = $1 and principal_id = $2", [ctx.project.id, ctx.users.admin.id]));
    assert.equal(result.error?.code, 'project_forbidden');
    assert.deepEqual(await ctx.list(), [a, b]);
  });

  test(kind + ' order: a new item committed during the row wait invalidates the stale set', async () => {
    const ctx = await setup(kind);
    const [a, b] = await ctx.add(2);
    const result = await whileWaiting(ctx, b.id, () => ctx.reorder([b.code, a.code]), holder =>
      holder.query(kind === 'feature'
        ? "insert into features (project_id, title, sort_order) values ($1, 'New', 2)"
        : "insert into project_modules (project_id, name, sort_order, created_at, updated_at) values ($1, 'New', 2, 't0', 't0')",
      [ctx.project.id]));
    assert.equal(result.error?.code, kind + '_order_invalid');
    assert.deepEqual((await ctx.list()).slice(0, 2), [a, b]);
  });

  test(kind + ' order: moving a locked item to a different project leaves both orders untouched', async () => {
    const ctx = await setup(kind);
    const [a, b] = await ctx.add(2);
    const other = await insertProject(ctx.db, { teamId: ctx.team.id, name: 'Foreign' });
    const result = await whileWaiting(ctx, b.id, () => ctx.reorder([b.code, a.code]), holder =>
      holder.query('update ' + ctx.tableName + ' set project_id = $1 where id = $2', [other.id, b.id]));
    assert.equal(result.error?.code, kind + '_order_invalid');
    assert.deepEqual(await ctx.list(), [a]);
    assert.deepEqual(await ctx.db.select().from(ctx.table).where(eq(ctx.table.id, b.id)), [{ ...b, project_id: other.id }]);
  });

  test(kind + ' order: opposing requests lock the lower ID first and finish in a complete order', async t => {
    const ctx = await setup(kind);
    const [a, b] = await ctx.add(2);
    const pool = new Pool({ connectionString: fixture.databaseUrl, max: 1 });
    t.after(() => pool.end());
    let second;
    const first = await whileWaiting(ctx, b.id, () => ctx.reorder([b.code, a.code]), async (holder, pid) => {
      const probe = await holder.query('select id from ' + ctx.tableName + ' where id = $1 for update skip locked', [a.id]);
      assert.equal(probe.rowCount, 0, 'the lower ID must be locked even though the caller submitted it last');
      let finished = false;
      second = ctx.reorder([a.code, b.code], ctx.users.owner, drizzle(pool, { schema })).finally(() => { finished = true; });
      await waitForBlock(holder, pid, () => finished);
    });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal((await second).ok, true);
    assert.deepEqual((await ctx.list()).map(row => row.code), [a.code, b.code]);
  });
}
