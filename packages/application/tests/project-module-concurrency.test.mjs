import assert from 'node:assert/strict';
import { test } from 'node:test';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { schema } from '@team-synergy/persistence';
import { createProjectStructureUseCases, createProjectUseCases } from '../dist/index.js';
import { insertFeature, insertProject, seedWorkspaceProject, useTestDb } from './test-db.mjs';

const fixture = useTestDb(import.meta.url);

function success(result) {
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.data;
}

// The independent holder owns the transaction until the other writer waits or finishes.
function onHolder(holder) {
  const db = drizzle(holder, { schema });
  db.transaction = work => work(db);
  return db;
}

async function setup() {
  const { db } = fixture;
  const { project, team, users } = await seedWorkspaceProject(db, { users: [
    { key: 'owner', account: 'owner', displayName: 'Owner', teamRole: 'owner', projectRole: 'owner' },
    { key: 'admin', account: 'admin', displayName: 'Admin', projectRole: 'admin' },
    { key: 'member', account: 'member', displayName: 'Member' },
  ] });
  const access = { projectCode: project.code, principalCode: users.admin.code };
  const structure = createProjectStructureUseCases(db);
  const list = async () => success(await structure.listModules({ ...access, principalCode: users.owner.code }));
  const add = (name, store = db) => createProjectStructureUseCases(store).createModule({ ...access, name, description: 'Original' });
  const { module_code: moduleCode } = success(await add('Export'));
  const [module] = await db.select().from(schema.projectModules).where(eq(schema.projectModules.code, moduleCode));
  const update = (fields, store = db) => createProjectStructureUseCases(store).updateModule({ ...access, moduleCode, ...fields });
  const audit = () => db.select().from(schema.auditEvents).orderBy(schema.auditEvents.id);
  return { db, users, project, team, access, structure, module, moduleCode, add, list, update, audit };
}

test('a module patch only changes requested fields and uses the committed row in its audit', async () => {
  const { users, list, update, audit } = await setup();
  const saved = success(await fixture.overlap(async holder => {
    success(await update({ principalCode: users.owner.code, description: 'Current', status: 'archived', sortOrder: 8 }, onHolder(holder)));
  }, () => update({ name: '  Renamed  ' })));
  assert.equal(saved.name, 'Renamed');
  assert.equal(saved.description, 'Current');
  assert.equal(saved.status, 'archived');
  assert.equal(saved.sort_order, 8);
  assert.deepEqual(await list(), [saved]);
  const events = await audit();
  assert.deepEqual(events.map(row => row.action), ['project_module.created', 'project_module.updated', 'project_module.updated']);
  assert.equal(events.at(-1).principal_id, users.admin.id);
  assert.deepEqual(JSON.parse(events.at(-1).payload), { name: saved.name, status: saved.status });
});

test('concurrent default module appends do not reuse a position', async () => {
  const { add, list } = await setup();
  success(await fixture.overlap(async holder => {
    success(await add('Second', onHolder(holder)));
  }, () => add('Third')));
  assert.deepEqual((await list()).map(row => [row.name, row.sort_order]), [['Export', 0], ['Second', 1], ['Third', 2]]);
});

test('module editing preserves a concurrent reorder, supports explicit zero, blank and null', async () => {
  const { add, update, moduleCode, list, access } = await setup();
  const second = success(await add('Second'));
  const saved = success(await fixture.overlap(async holder => {
    success(await createProjectStructureUseCases(onHolder(holder)).reorderModules({ ...access, moduleCodes: [second.module_code, moduleCode] }));
  }, () => update({ description: '' })));
  assert.equal(saved.description, null);
  assert.equal(saved.sort_order, 1);
  assert.deepEqual((await list()).map(row => row.module_code), [second.module_code, moduleCode]);
  assert.equal(success(await update({ description: '  Restored  ', sortOrder: 0 })).description, 'Restored');
  const cleared = success(await update({ description: null }));
  assert.equal(cleared.description, null);
  assert.equal(cleared.sort_order, 0);
});

test('invalid module changes retain existing errors and leave no side effects', async () => {
  const { access, users, structure, update, add, audit } = await setup();
  assert.equal((await add('  ')).error.code, 'module_name_required');
  assert.equal((await update({ name: ' ' })).error.code, 'module_name_required');
  assert.equal((await update({ moduleCode: 'ABSENT', name: 'Import' })).error.code, 'module_not_found');
  assert.equal((await update({ principalCode: users.member.code, description: '' })).error.code, 'project_forbidden');
  assert.equal((await structure.createModule({ ...access, principalCode: users.member.code, name: 'Secret' })).error.code, 'project_forbidden');
  assert.equal((await audit()).length, 1);
});

test('audit failure rolls back the module edit as well as its status', async () => {
  const { db, update, list, audit } = await setup();
  const before = await list();
  let attempted = false;
  const observed = drizzle(db.$client, { schema, logger: { logQuery(statement) {
    if (/^insert into "audit_events"/i.test(statement)) {
      attempted = true;
      throw new Error('Injected audit failure');
    }
  } } });
  const result = await update({ name: 'Uncommitted', status: 'archived' }, observed);
  assert.equal(attempted, true);
  assert.equal(result.error?.code, 'internal_error');
  assert.deepEqual(await list(), before);
  assert.equal((await audit()).length, 1);
});

for (const target of ['account', 'project']) {
  test('module creation rechecks a concurrent ' + target + ' change before inserting', async () => {
    const { project, users, add, audit, list } = await setup();
    const result = await fixture.overlap(holder => target === 'project'
      ? holder.query("update projects set status = 'archived' where id = $1", [project.id])
      : holder.query("update users set status = 'disabled' where id = $1", [users.admin.id]),
    () => add('Blocked'));
    assert.equal(result.error?.code, target === 'project' ? 'project_archived' : 'project_forbidden', JSON.stringify(result));
    assert.equal((await list()).length, 1);
    assert.equal((await audit()).length, 1);
  });
}

for (const target of ['membership', 'project association']) {
  test('module update rechecks ' + target + ' after a row wait', async () => {
    const { db, module, project, team, update, users, audit } = await setup();
    const other = await insertProject(db, { teamId: team.id, name: 'Private' });
    const result = await fixture.overlap(
      holder => holder.query('select id from project_modules where id = $1 for update', [module.id]),
      () => update({ name: 'Blocked' }),
      async (holder, blocked) => {
        assert.ok(blocked);
        if (target === 'membership') {
          await holder.query("update members set role = 'viewer' where project_id = $1 and principal_id = $2", [project.id, users.admin.id]);
        } else await holder.query('update project_modules set project_id = $1 where id = $2', [other.id, module.id]);
      });
    assert.equal(result.error?.code, 'project_forbidden', JSON.stringify(result));
    assert.equal((await db.select().from(schema.projectModules))[0].name, module.name);
    assert.equal((await audit()).length, 1);
  });
}

test('only unarchived features still in the same project prevent module archival', async () => {
  const { db, module, project, team, update, audit } = await setup();
  const row = await insertFeature(db, { projectId: project.id, moduleId: module.id, title: 'Linked', status: 'delivered' });
  assert.equal((await update({ status: 'archived' })).error.code, 'module_has_active_features');
  assert.equal((await audit()).length, 1);
  const other = await insertProject(db, { teamId: team.id, name: 'Private' });
  await db.update(schema.features).set({ project_id: other.id }).where(eq(schema.features.id, row.id));
  assert.equal(success(await update({ status: 'archived' })).status, 'archived');
});

async function bindingSetup(action) {
  const context = await setup();
  const { db, module, project, moduleCode, access } = context;
  const restore = action === 'restore';
  const feature = action === 'create' ? null : await insertFeature(db, {
    projectId: project.id, title: 'Existing', moduleId: restore ? module.id : null, status: restore ? 'archived' : 'active',
  });
  function bind(store = db) {
    const features = createProjectUseCases(store);
    if (!feature) return features.createFeature({ ...access, title: 'New', moduleCode });
    return features.updateFeature({ ...access, featureCode: feature.code, ...(restore ? { status: 'active' } : { moduleCode }) });
  }
  return { ...context, feature, bind };
}

for (const action of ['create', 'update', 'restore']) {
  test('module archival waits for feature ' + action + ' and rechecks live links', async () => {
    const { update, list, bind, audit } = await bindingSetup(action);
    const result = await fixture.overlap(async holder => {
      success(await bind(onHolder(holder)));
    }, () => update({ status: 'archived' }));
    assert.equal(result.error?.code, 'module_has_active_features', JSON.stringify(result));
    assert.equal((await list())[0].status, 'active');
    assert.equal((await audit()).length, 2);
  });

  test('feature ' + action + ' cannot activate a link to a concurrently archived module', async () => {
    const { db, update, feature, bind, audit } = await bindingSetup(action);
    const result = await fixture.overlap(async holder => {
      success(await update({ status: 'archived' }, onHolder(holder)));
    }, () => bind());
    assert.equal(result.error?.code, 'module_archived', JSON.stringify(result));
    assert.deepEqual(await db.select().from(schema.features), feature ? [feature] : []);
    assert.equal((await audit()).length, 2);
  });
}

test('historical archived bindings can be retained, cleared or replaced but not newly selected', async () => {
  const { db, access, update, add, moduleCode, feature } = await bindingSetup('restore');
  success(await update({ status: 'archived' }));
  const features = createProjectUseCases(db);
  const edit = patch => features.updateFeature({ ...access, featureCode: feature.code, ...patch });
  assert.equal(success(await edit({ goal: 'Update history' })).module_code, moduleCode);
  const kept = success(await edit({ moduleCode, goal: null }));
  assert.equal(kept.module_code, moduleCode);
  assert.equal(kept.goal, null);
  assert.equal(success(await edit({ moduleCode: null, status: 'active' })).module_code, null);
  assert.equal((await edit({ moduleCode })).error?.code, 'module_archived');
  const current = success(await add('Current'));
  assert.equal(success(await edit({ moduleCode: current.module_code })).module_code, current.module_code);
});

for (const action of ['create', 'update']) {
  test('feature ' + action + ' must not report module status after losing access during the archive wait', async () => {
    const { module, project, users, bind, audit } = await bindingSetup(action);
    const result = await fixture.overlap(
      holder => holder.query("update project_modules set status = 'archived' where id = $1", [module.id]),
      () => bind(),
      async (holder, blocked) => {
        assert.ok(blocked);
        await holder.query("update members set role = 'viewer' where project_id = $1 and principal_id = $2", [project.id, users.admin.id]);
      });
    assert.equal(result.error?.code, 'project_forbidden');
    assert.equal((await audit()).length, 1);
  });
}

test('two features can still be assigned to the same active module without blocking each other', async () => {
  const { moduleCode, bind } = await bindingSetup('create');
  const result = await fixture.overlap(async holder => {
    success(await bind(onHolder(holder)));
  }, () => bind(), (_holder, blocked) => assert.equal(blocked, undefined));
  assert.equal(success(result).module_code, moduleCode);
});
