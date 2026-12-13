import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { createPublicCode } from '../dist/public-code.js';
import { schema } from '@team-synergy/persistence';
import { createHandoverUseCases, createProjectUseCases, createTaskService, createRequirementBaselineUseCases, createTaskBaselineUseCases, createDesignPrototypeUseCases, createProjectHomeUseCases, createProjectDocumentUseCases, createAuthUseCases, hashPassword, hashToken } from '../dist/index.js';
import {
  addProjectMember,
  insertFeature,
  insertProject,
  insertRequirement,
  insertTask,
  seedWorkspaceProject,
  useTestDb,
} from './test-db.mjs';

const fixture = useTestDb(import.meta.url);
const BASE_COMMIT = 'a'.repeat(40);
const SNAPSHOT_COMMIT = 'b'.repeat(40);
const SNAPSHOT_TREE = 'c'.repeat(40);

function success(result, operation) {
  assert.equal(result.ok, true, `${operation}: ${JSON.stringify(result)}`);
  return result.data;
}

function rejected(result, operation) {
  assert.equal(result.ok, false, `${operation} must be rejected`);
  assert.notEqual(result.error.code, 'internal_error', `${operation}: ${JSON.stringify(result)}`);
  return result.error;
}

test('verified cookie sessions retain shared handover access while legacy declarations stay denied', async () => {
  const ctx = await seededDb();
  const identity = { ...ctx.identities.source, authKind: 'cookie' };
  success(await ctx.handovers.list({ task_code: ctx.task.code, identity }), 'cookie shared handover access');
  assert.equal(rejected(await ctx.handovers.list({ task_code: ctx.task.code, identity: { ...identity, authKind: 'legacy' } }), 'legacy handover access').code, 'handover_forbidden');
});

async function seededDb(options = {}) {
  const db = fixture.db;
  const seeded = await seedWorkspaceProject(db, {
    teamLegacyCode: 'TEAM-HANDOVER',
    projectLegacyCode: 'PROJECT-HANDOVER',
    users: [
      { key: 'owner', account: 'owner', displayName: 'Owner', teamRole: 'owner', projectRole: 'owner' },
      { key: 'source', account: 'source', displayName: 'Source' },
      { key: 'target', account: 'target', displayName: 'Target' },
      { key: 'observer', account: 'observer', displayName: 'Observer' },
    ],
  });
  const identities = {};
  const devices = {};
  for (const [key, user] of Object.entries(seeded.users)) {
    const [device] = await db.insert(schema.devices).values({
      principal_id: user.id,
      device_name: `${key}-computer`,
      credential_hash: `fixture-${key}`,
      created_at: new Date().toISOString(),
    }).returning();
    devices[key] = device;
    identities[key] = { principalCode: user.code, deviceCode: device.code, authKind: 'bearer' };
  }
  const feature = await insertFeature(db, { projectId: seeded.project.id, title: 'Portable collaboration' });
  const requirement = await insertRequirement(db, {
    featureId: feature.id,
    title: 'Continue on another computer',
    ownerPrincipalId: seeded.users.owner.id,
  });
  const [revision] = await db.insert(schema.requirementRevisions).values({
    requirement_id: requirement.id,
    revision: 1,
    summary: 'Original requirement',
    acceptance_criteria: JSON.stringify([{ id: 'AC-1', text: 'Restore exact code' }]),
    created_at: new Date().toISOString(),
  }).returning();
  const task = await insertTask(db, {
    featureId: feature.id,
    requirementId: requirement.id,
    title: 'Continue implementation',
    brief: 'Do not lose the original author or immutable baseline.',
    profile: 'builder',
    acceptance: [{ id: 'AC-1', text: 'Restore exact code' }, { id: 'AC-2', text: 'Retain provenance' }],
  });
  await db.update(schema.tasks).set({ source_requirement_revision_id: revision.id }).where(eq(schema.tasks.id, task.id));
  const [repository] = await db.insert(schema.projectRepositories).values({
    project_id: seeded.project.id,
    name: 'backend',
    remote_url: 'https://example.com/team/backend.git',
    default_branch: 'main',
    created_by: seeded.users.owner.id,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  }).returning();
  const tasks = createTaskService(db);
  let baseline = null;
  if (options.baseline) {
    baseline = success(await createRequirementBaselineUseCases(db).create({ projectCode: seeded.project.code,
      principalCode: seeded.users.owner.code, name: 'Cross-person V1', scope: 'handover-v1', reason: 'Approve exact continuation scope',
      requirements: [{ requirement_code: requirement.code, revision: 1 }] }), 'freeze baseline');
    success(await createTaskBaselineUseCases(db).bind({ taskCode: task.code, baselineCode: baseline.baseline_code,
      principalCode: seeded.users.owner.code, baseSnapshot: task.base_snapshot }), 'bind baseline');
  }
  const [beforeAssignment] = await db.select().from(schema.tasks).where(eq(schema.tasks.id, task.id));
  const assigned = success(await tasks.assignTask({
    taskCode: task.code,
    assigneePrincipalCode: seeded.users.source.code,
    principalCode: seeded.users.owner.code,
    baseSnapshot: beforeAssignment.base_snapshot,
  }), 'assign');
  const claimed = success(await tasks.claimTask({
    taskCode: task.code,
    principalCode: seeded.users.source.code,
    profile: 'builder',
    baseSnapshot: assigned.base_snapshot,
    workspacePath: '/source/workspace',
    gitBase: BASE_COMMIT,
    runCode: '11111111111111111111',
    workspaceCode: '22222222222222222222',
  }), 'claim');
  const [sourceRun] = await db.select().from(schema.runs).where(eq(schema.runs.code, claimed.run_code));
  assert.ok(sourceRun);
  return {
    db, ...seeded, identities, devices, feature, requirement, task, repository, sourceRun, baseline,
    tasks, handovers: createHandoverUseCases(db),
    workspaceManifest: {
      repository_code: repository.code,
      remote_url: repository.remote_url,
      base_commit: BASE_COMMIT,
      snapshot_commit: SNAPSHOT_COMMIT,
      snapshot_tree: SNAPSHOT_TREE,
      snapshot_ref: 'refs/heads/acp-handover-test',
      files: [{ path: 'src/login.ts', hash: 'd'.repeat(64) }],
    },
    summary: {
      goal: 'Continue the login implementation',
      completed: ['Interface implemented'],
      remaining: ['Concurrency tests'],
      decisions_applied: ['Use uniform errors'],
      assumptions: ['Lock duration is still undecided'],
      open_questions: ['Confirm lock duration'],
      failed_attempts: ['Timer-based expiry raced with requests'],
      next_actions: ['Inspect the interface and add tests'],
      evidence_refs: [],
    },
  };
}

async function prepareCommand(ctx) {
  const [task] = await ctx.db.select().from(schema.tasks).where(eq(schema.tasks.id, ctx.task.id));
  return {
    identity: ctx.identities.source,
    idempotencyKey: 'prepare-1',
    task_code: ctx.task.code,
    source_run_code: ctx.sourceRun.code,
    target_user_code: ctx.users.target.code,
    base_snapshot: task.base_snapshot,
  };
}

async function prepare(ctx, overrides = {}) {
  return success(await ctx.handovers.prepare({ ...await prepareCommand(ctx), ...overrides }), 'prepare');
}

async function detail(ctx, prepared, identity = ctx.identities.source) {
  return success(await ctx.handovers.get({ identity, handover_code: prepared.handover_code }), 'get handover');
}

async function draft(ctx, prepared) {
  const current = await detail(ctx, prepared);
  return success(await ctx.handovers.draft({
    identity: ctx.identities.source,
    handover_code: prepared.handover_code,
    preparation_grant: prepared.preparation_grant,
    version: current.version,
    summary: ctx.summary,
    workspace_manifest: ctx.workspaceManifest,
  }), 'draft');
}

async function readyToPublish(ctx) {
  const prepared = await prepare(ctx);
  await draft(ctx, prepared);
  success(await ctx.handovers.ackStop({
    identity: ctx.identities.source,
    handover_code: prepared.handover_code,
    preparation_grant: prepared.preparation_grant,
    stopped: true,
    assurance: 'manual_confirmation',
  }), 'ack stop');
  const current = await detail(ctx, prepared);
  const command = { identity: ctx.identities.owner, handover_code: prepared.handover_code, version: current.version };
  return { prepared, command };
}

async function published(ctx) {
  const { prepared, command } = await readyToPublish(ctx);
  success(await ctx.handovers.publish(command), 'publish');
  return prepared;
}

async function restored(ctx, prepared = null) {
  const handover = prepared ?? await published(ctx);
  const current = await detail(ctx, handover, ctx.identities.target);
  success(await ctx.handovers.accept({
    identity: ctx.identities.target,
    handover_code: handover.handover_code,
    version: current.version,
  }), 'accept');
  const restoration = success(await ctx.handovers.restore({
    identity: ctx.identities.target,
    idempotencyKey: 'restore-1',
    handover_code: handover.handover_code,
    workspace_path: '/target/independent-worktree',
    git_base: SNAPSHOT_COMMIT,
  }), 'restore');
  return { ...handover, ...restoration, ...(await detail(ctx, handover, ctx.identities.target)) };
}

async function ready(ctx, handover) {
  return success(await ctx.handovers.ready({
    identity: ctx.identities.target,
    handover_code: handover.handover_code,
    attempt_code: handover.attempt_code,
    workspace_digest: 'e'.repeat(64),
    snapshot_commit: SNAPSHOT_COMMIT,
    context_snapshot_hash: handover.context_snapshot_hash,
    assurance: 'client_reported',
  }), 'ready');
}

function activation(ctx, handover, idempotencyKey = 'activate-1') {
  return ctx.handovers.activate({
    identity: ctx.identities.target,
    idempotencyKey,
    handover_code: handover.handover_code,
    attempt_code: handover.attempt_code,
    context_snapshot_hash: handover.context_snapshot_hash,
  });
}

test('handover: a different person restores a new linked Run without rewriting source authorship', async () => {
  const ctx = await seededDb();
  const handover = await restored(ctx);
  await ready(ctx, handover);
  const activated = success(await activation(ctx, handover), 'activate');
  const [source] = await ctx.db.select().from(schema.runs).where(eq(schema.runs.id, ctx.sourceRun.id));
  const [target] = await ctx.db.select().from(schema.runs).where(eq(schema.runs.code, activated.run_code));
  const [task] = await ctx.db.select().from(schema.tasks).where(eq(schema.tasks.id, ctx.task.id));
  assert.equal(source.principal_id, ctx.users.source.id);
  assert.equal(source.status, 'transferred');
  assert.equal(target.principal_id, ctx.users.target.id);
  assert.equal(target.continued_from_run_id, source.id);
  assert.equal(target.status, 'active');
  assert.notEqual(target.workspace_id, source.workspace_id);
  assert.equal(task.assignee_principal_id, ctx.users.target.id);
  assert.equal(task.status, 'running');
  assert.ok(activated.execution_epoch > source.execution_epoch);
  assert.ok(activated.lease);
  assert.equal((await detail(ctx, handover, ctx.identities.target)).status, 'completed');
});

test('handover: prepare fences the legacy source submit path immediately', async () => {
  const ctx = await seededDb();
  await prepare(ctx);
  const [task] = await ctx.db.select().from(schema.tasks).where(eq(schema.tasks.id, ctx.task.id));
  const result = await ctx.tasks.submitTask({
    taskCode: task.code,
    runCode: ctx.sourceRun.code,
    principalCode: ctx.users.source.code,
    baseSnapshot: task.base_snapshot,
    artifact: { kind: 'patch', uri: 'file:///source/change.patch', contentHash: 'x' },
    evidence: { type: 'self_test', result: 'pass', acceptanceRefs: ['AC-1', 'AC-2'], command: 'test' },
  });
  rejected(result, 'paused source submit');
  assert.equal((await ctx.db.select().from(schema.artifacts)).length, 0);
  assert.equal((await ctx.db.select().from(schema.evidences)).length, 0);
});

test('handover: only the Owner publishes and only the selected person accepts', async () => {
  const ctx = await seededDb();
  const prepared = await prepare(ctx);
  await draft(ctx, prepared);
  success(await ctx.handovers.ackStop({ identity: ctx.identities.source, handover_code: prepared.handover_code,
    preparation_grant: prepared.preparation_grant, stopped: true, assurance: 'manual_confirmation' }), 'ack stop');
  rejected(await ctx.handovers.publish({ identity: ctx.identities.source, handover_code: prepared.handover_code }), 'source publish');
  success(await ctx.handovers.publish({ identity: ctx.identities.owner, handover_code: prepared.handover_code }), 'Owner publish');
  rejected(await ctx.handovers.accept({ identity: ctx.identities.observer, handover_code: prepared.handover_code }), 'observer accept');
  success(await ctx.handovers.accept({ identity: ctx.identities.target, handover_code: prepared.handover_code }), 'target accept');
});

test('handover: publication requires an explicit source stop acknowledgement', async () => {
  const ctx = await seededDb();
  const prepared = await prepare(ctx);
  await draft(ctx, prepared);
  rejected(await ctx.handovers.publish({ identity: ctx.identities.owner, handover_code: prepared.handover_code }), 'publish before stop');
  assert.equal((await detail(ctx, prepared)).status, 'preparing');
});

test('handover: unpublished summaries and context are not visible to the selected recipient', async () => {
  const ctx = await seededDb();
  const prepared = await prepare(ctx);
  await draft(ctx, prepared);
  const own = await detail(ctx, prepared);
  rejected(await ctx.handovers.get({ identity: ctx.identities.target, handover_code: prepared.handover_code }), 'target read draft');
  rejected(await ctx.handovers.getContext({ identity: ctx.identities.target, snapshot_code: own.context_snapshot_code }), 'target read draft context');
});

test('handover lists keep a bounded query count without leaking unpublished summaries or fetching every frozen document', async t => {
  const ctx = await seededDb({ baseline: true });
  const draft = await prepare(ctx);
  const [row] = await ctx.db.select().from(schema.taskHandovers).where(eq(schema.taskHandovers.code, draft.handover_code));
  let calls = [];
  const service = createHandoverUseCases(drizzle(ctx.db.$client, { schema, logger: { logQuery(sql) { calls.push(sql); } } }));
  async function read(identity) {
    calls = [];
    const task = success(await service.list({ task_code: ctx.task.code, identity }), 'task list');
    const taskCount = calls.length;
    const project = success(await service.listProject({ project_code: ctx.project.code, identity }), 'project list');
    return { task, project, counts: [taskCount, calls.length - taskCount] };
  }
  const one = await read(ctx.identities.source);
  assert.equal(one.task[0].requirement_baseline_code, ctx.baseline.baseline_code);
  assert.equal(one.project[0].source_user_name, 'Source');
  assert.equal(one.project[0].target_user_name, 'Target');
  const values = Array.from({ length: 12 }, () => ({
    ...row, id: undefined, code: createPublicCode(), published_by: ctx.users.owner.id, status: 'cancelled',
  }));
  await ctx.db.insert(schema.taskHandovers).values(values);
  const many = await read(ctx.identities.source);
  const target = await read(ctx.identities.target);
  assert.equal(many.project.length, 13);
  assert.equal(many.task.length, 13);
  assert.equal(many.task[0].handover_code, draft.handover_code);
  assert.equal(many.project.at(-1).handover_code, draft.handover_code);
  for (const list of [target.project, target.task]) {
    assert.equal(list.length, 12);
    assert.ok(list.every(entry => entry.handover_code !== draft.handover_code
      && entry.requirement_baseline_code === ctx.baseline.baseline_code && entry.target_user_code === ctx.users.target.code));
  }
  t.diagnostic(`Task / project SQL statements for 1 and 13 handovers: ${one.counts.join(' / ')} and ${many.counts.join(' / ')}`);
  assert.deepEqual(many.counts, one.counts);
  assert.deepEqual(target.counts, one.counts);
  assert.equal(calls.some(query => /select [^;]*"context_snapshots"\."manifest"\s*,/i.test(query)), false);
});

test('handover: published context remains byte-for-byte fixed when upstream requirements change', async () => {
  const ctx = await seededDb();
  const prepared = await published(ctx);
  const current = await detail(ctx, prepared, ctx.identities.target);
  const request = { identity: ctx.identities.target, snapshot_code: current.context_snapshot_code };
  const before = success(await ctx.handovers.getContext(request), 'context before change');
  await ctx.db.insert(schema.requirementRevisions).values({ requirement_id: ctx.requirement.id, revision: 2,
    summary: 'Changed requirement', acceptance_criteria: '[{"id":"AC-NEW","text":"New contract"}]', created_at: new Date().toISOString() });
  await ctx.db.update(schema.requirements).set({ current_revision: 2 }).where(eq(schema.requirements.id, ctx.requirement.id));
  const after = success(await ctx.handovers.getContext(request), 'context after change');
  assert.deepEqual(after, before);
  assert.ok(current.context_snapshot_hash);
  const drift = success(await ctx.handovers.diffContext({ identity: ctx.identities.target, handover_code: prepared.handover_code }), 'context drift');
  assert.match(JSON.stringify(drift), /requirement/);
});

test('handover: prototype sources freeze URL and file revision metadata without embedding file bytes', async () => {
  const ctx = await seededDb();
  const prototypes = createDesignPrototypeUseCases(ctx.db);
  const file = success(await prototypes.createPrototype({ projectCode: ctx.project.code, title: 'Source design', contentKind: 'file',
    fileName: 'source.fig', fileContentBase64: Buffer.from('original design').toString('base64'), principalCode: ctx.users.source.code }), 'file prototype');
  const url = success(await prototypes.createPrototype({ projectCode: ctx.project.code, title: 'Online design', contentKind: 'url',
    externalUrl: 'https://example.com/prototype#frame', principalCode: ctx.users.source.code }), 'URL prototype');
  const prepared = await published(ctx);
  const current = await detail(ctx, prepared, ctx.identities.target);
  const request = { identity: ctx.identities.target, snapshot_code: current.context_snapshot_code };
  const before = success(await ctx.handovers.getContext(request), 'frozen context');
  const fileSource = before.manifest.sources.find(source => source.kind === 'prototype' && source.code === file.prototype_code);
  assert.equal(fileSource.content_kind, 'file');
  assert.equal(fileSource.download_path, `/design-prototypes/${file.prototype_code}/file?revision=1`);
  assert.equal(fileSource.file_sha256, file.file_sha256);
  assert.equal(fileSource.file_name, 'source.fig');
  assert.equal('file_content_base64' in fileSource, false);
  assert.equal(before.manifest.sources.find(source => source.code === url.prototype_code).external_url, url.external_url);
  success(await prototypes.revisePrototype({ prototypeCode: file.prototype_code, title: file.title, summary: '', changeSummary: 'New source',
    contentKind: 'file', fileContentBase64: Buffer.from('new design').toString('base64'), principalCode: ctx.users.source.code }), 'replace file');
  const after = success(await ctx.handovers.getContext(request), 'unchanged frozen context');
  assert.deepEqual(after, before);
  const original = success(await prototypes.getPrototypeFile(file.prototype_code, ctx.users.target.code, 1), 'original source download');
  assert.equal(original.bytes.toString(), 'original design');
});

test('handover: home document roles freeze in context and reassignment produces project drift', async () => {
  const ctx = await seededDb();
  const documents = createProjectDocumentUseCases(ctx.db);
  const home = createProjectHomeUseCases(ctx.db);
  const homeView = success(await home.getHome(ctx.project.code, ctx.users.owner.code), 'standards folder');
  const overview = success(await documents.createDocument({ projectCode: ctx.project.code, principalCode: ctx.users.owner.code,
    folderCode: homeView.overview_folder_code, title: 'Overview and onboarding', content: 'Approved project introduction', kind: 'general' }), 'overview document');
  const standards = success(await documents.createDocument({ projectCode: ctx.project.code, principalCode: ctx.users.owner.code,
    title: 'Standards', content: 'Approved working rules', kind: 'general', folderCode: homeView.standards_folder_code }), 'standards document');
  // Preserve coverage of standards trees created before system folders disallowed children.
  const [standardsRoot] = await ctx.db.select().from(schema.projectDocumentFolders).where(eq(schema.projectDocumentFolders.code, homeView.standards_folder_code));
  const [legacyChild] = await ctx.db.insert(schema.projectDocumentFolders).values({ project_id: ctx.project.id, parent_id: standardsRoot.id,
    name: 'Frontend', created_by: ctx.users.owner.id, created_at: 'legacy', updated_at: 'legacy' }).returning();
  const child = { ...legacyChild, folder_code: legacyChild.code };
  const second = success(await documents.createDocument({ projectCode: ctx.project.code, principalCode: ctx.users.owner.code,
    title: 'Web UI', content: 'Approved UI rules', kind: 'general', folderCode: child.folder_code }), 'nested standards document');
  success(await home.updateHome({ projectCode: ctx.project.code, principalCode: ctx.users.owner.code, bindings: {
    overview_document_code: overview.document_code, guide_document_code: overview.document_code,
  } }), 'home binding');
  const prepared = await published(ctx);
  const current = await detail(ctx, prepared, ctx.identities.target);
  const request = { identity: ctx.identities.target, snapshot_code: current.context_snapshot_code };
  const frozen = success(await ctx.handovers.getContext(request), 'frozen home context');
  const sources = frozen.manifest.sources.filter(source => source.kind === 'project_document');
  assert.deepEqual(sources.find(source => source.code === overview.document_code).home_roles, ['overview', 'guide']);
  assert.deepEqual(sources.find(source => source.code === standards.document_code).home_roles, ['standards']);
  assert.deepEqual(sources.find(source => source.code === second.document_code).home_roles, ['standards']);
  assert.equal(sources.find(source => source.code === second.document_code).revision, 1);
  const replacement = success(await documents.createDocument({ projectCode: ctx.project.code, principalCode: ctx.users.owner.code,
    folderCode: homeView.overview_folder_code, title: 'Replacement guide', content: 'Replacement onboarding', kind: 'general' }), 'replacement overview document');
  success(await home.updateHome({ projectCode: ctx.project.code, principalCode: ctx.users.owner.code, bindings: {
    guide_document_code: replacement.document_code,
  } }), 'reassign home without changing document content');
  assert.deepEqual(success(await ctx.handovers.getContext(request), 'frozen home unchanged'), frozen);
  const drift = success(await ctx.handovers.diffContext({ identity: ctx.identities.target, handover_code: prepared.handover_code }), 'home drift');
  assert.match(JSON.stringify(drift), /"source":"project"/);
});

test('handover: standards folder membership changes block readiness while frozen roles and bodies stay unchanged', async () => {
  const ctx = await seededDb();
  const documents = createProjectDocumentUseCases(ctx.db);
  const home = createProjectHomeUseCases(ctx.db);
  const homeView = success(await home.getHome(ctx.project.code, ctx.users.owner.code), 'standards folder');
  // Preserve coverage of standards trees created before system folders disallowed children.
  const [standardsRoot] = await ctx.db.select().from(schema.projectDocumentFolders).where(eq(schema.projectDocumentFolders.code, homeView.standards_folder_code));
  const [legacyChild] = await ctx.db.insert(schema.projectDocumentFolders).values({ project_id: ctx.project.id, parent_id: standardsRoot.id,
    name: 'Frontend', created_by: ctx.users.owner.id, created_at: 'legacy', updated_at: 'legacy' }).returning();
  const child = { ...legacyChild, folder_code: legacyChild.code };
  const standard = success(await documents.createDocument({ projectCode: ctx.project.code, principalCode: ctx.users.owner.code,
    title: 'Web UI', content: 'Fixed UI rules', kind: 'general', folderCode: child.folder_code }), 'nested standard');
  const handover = await restored(ctx);
  const request = { identity: ctx.identities.target, snapshot_code: handover.context_snapshot_code };
  const frozen = success(await ctx.handovers.getContext(request), 'frozen standards');
  assert.deepEqual(frozen.manifest.sources.find(source => source.code === standard.document_code).home_roles, ['standards']);
  success(await documents.updateFolder({ folderCode: child.folder_code, principalCode: ctx.users.owner.code,
    parentFolderCode: null }), 'move branch out of standards without changing document revision');
  const current = success(await home.getHome(ctx.project.code, ctx.users.owner.code), 'current standards');
  assert.deepEqual(current.standards, []);
  const unchanged = success(await documents.getDocument(standard.document_code, ctx.users.owner.code), 'same document');
  assert.equal(unchanged.current_revision, 1);
  assert.deepEqual(success(await ctx.handovers.getContext(request), 'frozen standards unchanged'), frozen);
  const drift = success(await ctx.handovers.diffContext({ identity: ctx.identities.target, handover_code: handover.handover_code }), 'folder drift');
  assert.ok(JSON.stringify(drift).includes('project_standards'));
  const error = rejected(await ctx.handovers.ready({ identity: ctx.identities.target,
    handover_code: handover.handover_code, attempt_code: handover.attempt_code,
    workspace_digest: 'e'.repeat(64), snapshot_commit: SNAPSHOT_COMMIT,
    context_snapshot_hash: handover.context_snapshot_hash, assurance: 'client_reported' }), 'ready after standards membership change');
  assert.equal(error.code, 'context_source_changed');
});

test('handover: provisioning an empty standards directory does not invalidate the frozen context', async () => {
  const ctx = await seededDb();
  const handover = await restored(ctx);
  const home = success(await createProjectHomeUseCases(ctx.db).getHome(ctx.project.code, ctx.users.owner.code), 'open home for the first time');
  assert.ok(home.standards_folder_code);
  assert.deepEqual(home.standards, []);
  await ready(ctx, handover);
  const activated = success(await activation(ctx, handover), 'activate after harmless directory provisioning');
  assert.ok(activated.run_code);
});

test('handover: named requirement baseline survives another person activating an independent Run', async () => {
  const ctx = await seededDb({ baseline: true });
  await ctx.db.update(schema.requirementRevisions).set({ summary: 'Maintenance changed old revision text',
    acceptance_criteria: '[]', open_questions: '["Unrelated maintenance note"]' }).where(eq(schema.requirementRevisions.requirement_id, ctx.requirement.id));
  const handover = await restored(ctx);
  const frozen = success(await ctx.handovers.getContext({ identity: ctx.identities.target, snapshot_code: handover.context_snapshot_code }), 'frozen context');
  assert.deepEqual(frozen.manifest.requirement_baseline, ctx.baseline);
  assert.equal(frozen.manifest.task_contract.requirement_baseline_code, ctx.baseline.baseline_code);
  const baselineSource = frozen.manifest.sources.find(item => item.kind === 'requirement_baseline');
  assert.deepEqual(JSON.parse(baselineSource.content), ctx.baseline);
  const requirementSource = frozen.manifest.sources.find(item => item.kind === 'requirement');
  assert.equal(requirementSource.content, ctx.baseline.requirements[0].body);
  assert.deepEqual(requirementSource.acceptance, ctx.baseline.requirements[0].acceptance_criteria);
  assert.deepEqual(JSON.parse(requirementSource.open_questions), ctx.baseline.requirements[0].open_questions);
  assert.equal(handover.requirement_baseline_code, ctx.baseline.baseline_code);
  await ready(ctx, handover);
  const activated = success(await activation(ctx, handover), 'activation with baseline');
  const task = success(await ctx.tasks.getTaskStatus(ctx.task.code, ctx.users.target.code), 'task after activation');
  assert.deepEqual(task.requirement_baseline, ctx.baseline);
  assert.equal(task.runs.find(run => run.run_code === activated.run_code).principal_code, ctx.users.target.code);
});

test('handover: later baselines never rewrite a published handover or its requirement metadata', async () => {
  const ctx = await seededDb({ baseline: true });
  const prepared = await published(ctx);
  const original = await detail(ctx, prepared, ctx.identities.target);
  const request = { identity: ctx.identities.target, snapshot_code: original.context_snapshot_code };
  const frozen = success(await ctx.handovers.getContext(request), 'before revision');
  await ctx.db.insert(schema.requirementRevisions).values({ requirement_id: ctx.requirement.id, revision: 2,
    summary: 'New scope', acceptance_criteria: '[{"id":"AC-NEW","text":"New scope"}]', created_at: new Date().toISOString() });
  await ctx.db.update(schema.requirements).set({ current_revision: 2, title: 'Renamed future requirement' }).where(eq(schema.requirements.id, ctx.requirement.id));
  const next = success(await createRequirementBaselineUseCases(ctx.db).create({ projectCode: ctx.project.code, principalCode: ctx.users.owner.code,
    name: 'Future V2', scope: 'handover-v2', reason: 'Change the requirement target', parentBaselineCode: ctx.baseline.baseline_code,
    requirements: [{ requirement_code: ctx.requirement.code, revision: 2 }] }), 'next baseline');
  assert.notEqual(next.content_hash, ctx.baseline.content_hash);
  assert.deepEqual(success(await ctx.handovers.getContext(request), 'after revision'), frozen);
  const task = success(await ctx.tasks.getTaskStatus(ctx.task.code, ctx.users.source.code), 'task remains bound');
  assert.equal(task.requirement_baseline_code, ctx.baseline.baseline_code);
  assert.equal(task.requirement_title, ctx.baseline.requirements[0].title);
  assert.equal(task.requirement_body, 'Original requirement');
  assert.equal(task.requirement_source_changed, true);
  const drift = success(await ctx.handovers.diffContext({ identity: ctx.identities.target, handover_code: prepared.handover_code }), 'baseline drift');
  assert.ok(drift.changes.some(change => change.source === `baseline_requirement:${ctx.requirement.code}`));
  const denied = await createTaskBaselineUseCases(ctx.db).bind({ taskCode: ctx.task.code, baselineCode: next.baseline_code,
    principalCode: ctx.users.owner.code, baseSnapshot: task.base_snapshot });
  assert.equal(denied.ok, false);
});

test('handover: upstream revision drift blocks readiness without silently refreshing the package', async () => {
  const ctx = await seededDb();
  const handover = await restored(ctx);
  await ctx.db.update(schema.requirements).set({ current_revision: 2 }).where(eq(schema.requirements.id, ctx.requirement.id));
  rejected(await ctx.handovers.ready({ identity: ctx.identities.target, handover_code: handover.handover_code,
    attempt_code: handover.attempt_code, workspace_digest: 'e'.repeat(64), snapshot_commit: SNAPSHOT_COMMIT,
    context_snapshot_hash: handover.context_snapshot_hash, assurance: 'client_reported' }), 'ready after requirement drift');
  const [target] = await ctx.db.select().from(schema.runs).where(eq(schema.runs.code, handover.target_run_code));
  assert.equal(target.status, 'preparing');
});

test('handover: drift occurring after ready is checked again during activation', async () => {
  const ctx = await seededDb();
  const handover = await restored(ctx);
  await ready(ctx, handover);
  await ctx.db.update(schema.requirements).set({ current_revision: 2 }).where(eq(schema.requirements.id, ctx.requirement.id));
  rejected(await activation(ctx, handover), 'activate after drift');
  assert.equal((await ctx.db.select().from(schema.runs).where(and(eq(schema.runs.task_id, ctx.task.id), eq(schema.runs.status, 'active')))).length, 0);
});

test('handover: ready requires exact attempt, code snapshot and context hash', async () => {
  const ctx = await seededDb();
  const handover = await restored(ctx);
  const command = { identity: ctx.identities.target, handover_code: handover.handover_code,
    attempt_code: handover.attempt_code, workspace_digest: 'e'.repeat(64), snapshot_commit: SNAPSHOT_COMMIT,
    context_snapshot_hash: handover.context_snapshot_hash, assurance: 'client_reported' };
  for (const override of [{ attempt_code: 'not-the-attempt' }, { snapshot_commit: BASE_COMMIT }, { context_snapshot_hash: '0'.repeat(64) }]) {
    rejected(await ctx.handovers.ready({ ...command, ...override }), 'mismatching readiness proof');
  }
  success(await ctx.handovers.ready(command), 'ready with matching client report');
});

test('handover: cancellation invalidates preparation grant and resume is explicit', async () => {
  const ctx = await seededDb();
  const prepared = await prepare(ctx);
  success(await ctx.handovers.cancel({ identity: ctx.identities.source, handover_code: prepared.handover_code }), 'cancel');
  const [suspended] = await ctx.db.select().from(schema.runs).where(eq(schema.runs.id, ctx.sourceRun.id));
  assert.equal(suspended.status, 'suspended');
  rejected(await ctx.handovers.ackStop({ identity: ctx.identities.source, handover_code: prepared.handover_code,
    preparation_grant: prepared.preparation_grant, stopped: true, assurance: 'manual_confirmation' }), 'cancelled preparation grant');
  const resumed = success(await ctx.handovers.resume({ identity: ctx.identities.source, idempotencyKey: 'resume-1', run_code: ctx.sourceRun.code }), 'resume');
  const [source] = await ctx.db.select().from(schema.runs).where(eq(schema.runs.id, ctx.sourceRun.id));
  assert.equal(source.status, 'active');
  assert.ok(resumed.execution_epoch > prepared.source_epoch);
  assert.ok(resumed.lease);
});

test('handover: concurrent activation never creates two active Runs', async () => {
  const ctx = await seededDb();
  const handover = await restored(ctx);
  await ready(ctx, handover);
  const results = await Promise.all([activation(ctx, handover, 'activate-a'), activation(ctx, handover, 'activate-b')]);
  assert.ok(results.some((result) => result.ok), JSON.stringify(results));
  const active = await ctx.db.select().from(schema.runs).where(and(eq(schema.runs.task_id, ctx.task.id), eq(schema.runs.status, 'active')));
  assert.equal(active.length, 1);
  assert.equal(active[0].principal_id, ctx.users.target.id);
  const leases = await ctx.db.select().from(schema.runLeases).where(and(eq(schema.runLeases.run_id, active[0].id)));
  assert.equal(leases.filter((lease) => lease.revoked_at === null).length, 1);
});

test('handover: restore and activate retries reuse their original attempt and Run', async () => {
  const ctx = await seededDb();
  const handover = await restored(ctx);
  const repeatedRestore = success(await ctx.handovers.restore({
    identity: ctx.identities.target,
    idempotencyKey: 'restore-1',
    handover_code: handover.handover_code,
    workspace_path: '/target/independent-worktree',
    git_base: SNAPSHOT_COMMIT,
  }), 'restore retry');
  assert.equal(repeatedRestore.attempt_code, handover.attempt_code);
  assert.equal(repeatedRestore.target_run_code, handover.target_run_code);
  await ready(ctx, handover);
  const first = success(await activation(ctx, handover), 'activation first');
  const repeated = success(await activation(ctx, handover), 'activation retry');
  assert.equal(repeated.run_code, first.run_code);
  assert.equal(repeated.execution_epoch, first.execution_epoch);
  assert.deepEqual(repeated.lease, first.lease, 'an activation retry must not rotate an unexpired lease');
  const [receipt] = await ctx.db.select().from(schema.commandReceipts).where(eq(schema.commandReceipts.operation, 'handover.activate'));
  assert.ok(receipt);
  assert.equal(receipt.result.includes(first.lease.lease_token), false, 'the replay receipt must not persist the bearer token');
  assert.equal((await ctx.db.select().from(schema.runs).where(eq(schema.runs.task_id, ctx.task.id))).length, 2);
});

test('handover: a ready receipt cannot be submitted by another device of the recipient', async () => {
  const ctx = await seededDb();
  const handover = await restored(ctx);
  const [otherDevice] = await ctx.db.insert(schema.devices).values({
    principal_id: ctx.users.target.id,
    device_name: 'target-second-computer',
    credential_hash: 'fixture-target-second',
    created_at: new Date().toISOString(),
  }).returning();
  rejected(await ctx.handovers.ready({
    identity: { ...ctx.identities.target, deviceCode: otherDevice.code },
    handover_code: handover.handover_code,
    attempt_code: handover.attempt_code,
    workspace_digest: 'e'.repeat(64),
    snapshot_commit: SNAPSHOT_COMMIT,
    context_snapshot_hash: handover.context_snapshot_hash,
    assurance: 'client_reported',
  }), 'ready from another target device');
  assert.equal((await detail(ctx, handover, ctx.identities.target)).status, 'restoring');
});

test('handover: identical prepare retries are safe and reusing a key for another request is rejected', async () => {
  const ctx = await seededDb();
  const command = await prepareCommand(ctx);
  const first = success(await ctx.handovers.prepare(command), 'prepare first');
  const second = success(await ctx.handovers.prepare(command), 'prepare retry');
  assert.equal(second.handover_code, first.handover_code);
  assert.equal(second.preparation_grant, first.preparation_grant, 'retry must not revoke the grant held by the first client');
  assert.equal((await ctx.db.select().from(schema.taskHandovers)).length, 1);
  rejected(await ctx.handovers.prepare({ ...command, target_user_code: ctx.users.observer.code }), 'changed prepare with same key');
});

test('handover: legacy authentication cannot prepare a device-bound transfer', async () => {
  const ctx = await seededDb();
  const identity = { principalCode: ctx.users.source.code, authKind: 'legacy' };
  rejected(await ctx.handovers.prepare({ ...await prepareCommand(ctx), identity }), 'legacy prepare');
  assert.equal((await ctx.db.select().from(schema.taskHandovers)).length, 0);
});

async function advanceRequirement(ctx, revision) {
  await ctx.db.insert(schema.requirementRevisions).values({
    requirement_id: ctx.requirement.id,
    revision,
    summary: `Requirement revision ${revision}`,
    acceptance_criteria: JSON.stringify([{ id: 'AC-NEW', text: `Changed at r${revision}` }]),
    created_at: new Date().toISOString(),
  });
  await ctx.db.update(schema.requirements).set({ current_revision: revision, title: `Changed requirement r${revision}` })
    .where(eq(schema.requirements.id, ctx.requirement.id));
}

test('handover: saving the draft retains prepare-time sources and does not approve upstream changes', async () => {
  const ctx = await seededDb();
  const prepared = await prepare(ctx);
  const initial = await detail(ctx, prepared);
  const original = success(await ctx.handovers.getContext({ identity: ctx.identities.source,
    snapshot_code: initial.context_snapshot_code }), 'prepare context');
  await advanceRequirement(ctx, 2);
  await draft(ctx, prepared);
  const saved = await detail(ctx, prepared);
  const drafted = success(await ctx.handovers.getContext({ identity: ctx.identities.source,
    snapshot_code: saved.context_snapshot_code }), 'draft context');
  assert.deepEqual(drafted.manifest.sources, original.manifest.sources);
  assert.deepEqual(drafted.material_revision_vector, original.material_revision_vector);
  assert.equal(drafted.manifest.sources.find((source) => source.kind === 'requirement').revision, 1);
  assert.deepEqual(drafted.summary, ctx.summary);
  success(await ctx.handovers.ackStop({ identity: ctx.identities.source, handover_code: prepared.handover_code,
    preparation_grant: prepared.preparation_grant, stopped: true, assurance: 'manual_confirmation' }), 'stop source');
  const error = rejected(await ctx.handovers.publish({ identity: ctx.identities.owner,
    handover_code: prepared.handover_code }), 'publish stale draft');
  assert.equal(error.code, 'context_source_changed');
  assert.equal((await detail(ctx, prepared)).status, 'preparing');
});

test('handover: Owner drift approval applies only to the explicitly reviewed source versions', async () => {
  const ctx = await seededDb();
  const handover = await restored(ctx);
  await advanceRequirement(ctx, 2);
  rejected(await ctx.handovers.ready({ identity: ctx.identities.target, handover_code: handover.handover_code,
    attempt_code: handover.attempt_code, workspace_digest: 'e'.repeat(64), snapshot_commit: SNAPSHOT_COMMIT,
    context_snapshot_hash: handover.context_snapshot_hash, assurance: 'client_reported' }), 'ready before approval');
  rejected(await ctx.handovers.approveDrift({ identity: ctx.identities.target, handover_code: handover.handover_code,
    reason: 'I would like to continue' }), 'recipient approving their own drift');
  const approved = success(await ctx.handovers.approveDrift({ identity: ctx.identities.owner,
    handover_code: handover.handover_code, reason: 'Finish the existing r1 contract; r2 is a separate task.' }), 'Owner drift approval');
  assert.equal(approved.drift_approval.actor_code, ctx.users.owner.code);
  assert.equal(approved.context_snapshot_hash, handover.context_snapshot_hash);
  await ready(ctx, handover);
  await advanceRequirement(ctx, 3);
  const error = rejected(await activation(ctx, handover), 'activation after another upstream change');
  assert.equal(error.code, 'context_source_changed');
  const [source] = await ctx.db.select().from(schema.runs).where(eq(schema.runs.id, ctx.sourceRun.id));
  assert.equal(source.status, 'suspended');
});

test('handover: expiry blocks activation and never automatically resumes the source Run', async () => {
  const ctx = await seededDb();
  const handover = await restored(ctx);
  await ready(ctx, handover);
  await ctx.db.update(schema.taskHandovers).set({ expires_at: new Date(Date.now() - 60_000).toISOString() })
    .where(eq(schema.taskHandovers.code, handover.handover_code));
  rejected(await activation(ctx, handover), 'expired activation');
  const [source] = await ctx.db.select().from(schema.runs).where(eq(schema.runs.id, ctx.sourceRun.id));
  const [target] = await ctx.db.select().from(schema.runs).where(eq(schema.runs.code, handover.target_run_code));
  assert.equal(source.status, 'suspended');
  assert.equal(target.status, 'cancelled');
  assert.equal((await detail(ctx, handover, ctx.identities.owner)).status, 'expired');
  const cancelled = success(await ctx.handovers.cancel({ identity: ctx.identities.owner,
    handover_code: handover.handover_code }), 'resolve expired handover');
  assert.equal(cancelled.status, 'expired');
  assert.equal((await ctx.db.select().from(schema.runs).where(and(eq(schema.runs.task_id, ctx.task.id),
    eq(schema.runs.status, 'active')))).length, 0);
});

test('handover: removed project membership invalidates an existing restoration attempt', async () => {
  const ctx = await seededDb();
  const handover = await restored(ctx);
  await ctx.db.delete(schema.members).where(and(eq(schema.members.project_id, ctx.project.id),
    eq(schema.members.principal_id, ctx.users.target.id)));
  const error = rejected(await ctx.handovers.ready({ identity: ctx.identities.target, handover_code: handover.handover_code,
    attempt_code: handover.attempt_code, workspace_digest: 'e'.repeat(64), snapshot_commit: SNAPSHOT_COMMIT,
    context_snapshot_hash: handover.context_snapshot_hash, assurance: 'client_reported' }), 'revoked member ready');
  assert.equal(error.code, 'handover_forbidden');
  assert.equal((await detail(ctx, handover, ctx.identities.owner)).status, 'restoring');
});

test('handover: a revoked device cannot activate a previously ready Run', async () => {
  const ctx = await seededDb();
  const handover = await restored(ctx);
  await ready(ctx, handover);
  await ctx.db.delete(schema.devices).where(eq(schema.devices.id, ctx.devices.target.id));
  const error = rejected(await activation(ctx, handover), 'revoked device activation');
  assert.equal(error.code, 'handover_forbidden');
  assert.equal((await detail(ctx, handover, ctx.identities.owner)).status, 'ready');
  assert.equal((await ctx.db.select().from(schema.runLeases)).length, 0);
});

test('handover: the target submit path requires its current lease and preserves both authors', async () => {
  const ctx = await seededDb();
  const handover = await restored(ctx);
  await ready(ctx, handover);
  const activated = success(await activation(ctx, handover), 'activate');
  const command = {
    taskCode: ctx.task.code,
    runCode: activated.run_code,
    principalCode: ctx.users.target.code,
    baseSnapshot: activated.base_snapshot,
    artifact: { kind: 'commit', uri: `git:${SNAPSHOT_COMMIT}`, contentHash: 'f'.repeat(64) },
    evidence: { type: 'self_test', result: 'pass', acceptanceRefs: ['AC-1', 'AC-2'], command: 'pnpm test' },
  };
  const error = rejected(await ctx.tasks.submitTask(command), 'target submit without lease');
  assert.equal(error.code, 'execution_lease_invalid');
  assert.equal((await ctx.db.select().from(schema.artifacts)).length, 0);
  const submitted = success(await ctx.tasks.submitTask({ ...command, deviceCode: ctx.devices.target.code,
    executionEpoch: activated.execution_epoch, leaseToken: activated.lease.lease_token }), 'target submit with lease');
  assert.equal(submitted.status, 'submitted');
  const [source] = await ctx.db.select().from(schema.runs).where(eq(schema.runs.id, ctx.sourceRun.id));
  const [target] = await ctx.db.select().from(schema.runs).where(eq(schema.runs.code, activated.run_code));
  assert.equal(source.principal_id, ctx.users.source.id);
  assert.equal(source.status, 'transferred');
  assert.equal(target.principal_id, ctx.users.target.id);
  assert.equal(target.status, 'completed');
  const [evidence] = await ctx.db.select().from(schema.evidences);
  assert.equal(evidence.run_id, target.id);
  assert.deepEqual(JSON.parse(evidence.acceptance_refs), ['AC-1', 'AC-2']);
});

test('handover: the project material trigger fences real concurrent writes until the context reader commits', async () => {
  const ctx = await seededDb();
  const handover = await restored(ctx);
  const reader = await ctx.db.$client.connect();
  const writer = await ctx.db.$client.connect();
  let readerTransaction = false;
  let writerTransaction = false;
  let pendingWrite;
  try {
    const installed = await reader.query(`
      select rel.relname as table_name, t.tgtype, t.tgenabled
      from pg_trigger t
      join pg_class rel on rel.oid = t.tgrelid
      join pg_namespace ns on ns.oid = rel.relnamespace
      join pg_proc proc on proc.oid = t.tgfoid
      where ns.nspname = 'public'
        and t.tgname = 'acp_context_material_fence'
        and proc.proname = 'acp_lock_context_materials'
        and not t.tgisinternal
      order by rel.relname
    `);
    assert.deepEqual(installed.rows.map((row) => row.table_name), [
      'design_prototype_revisions', 'design_prototypes', 'project_document_folders', 'project_document_revisions', 'project_documents',
      'project_repositories', 'projects', 'requirement_document_revisions', 'requirement_documents',
      'requirement_revisions', 'requirement_topic_entries', 'requirement_topics', 'requirements',
    ]);
    assert.equal(installed.rows.length, 13);
    for (const trigger of installed.rows) {
      assert.equal(trigger.tgtype, 31, `${trigger.table_name} must use BEFORE ROW INSERT/UPDATE/DELETE`);
      assert.equal(trigger.tgenabled, 'O');
    }

    await reader.query('begin');
    readerTransaction = true;
    await reader.query("select pg_advisory_xact_lock_shared(hashtext($1)::bigint)", [`project:${ctx.project.id}`]);
    const baseline = await reader.query('select current_revision from requirements where id = $1', [ctx.requirement.id.toString()]);
    assert.equal(baseline.rows[0].current_revision, 1);
    const readerPid = (await reader.query('select pg_backend_pid() as pid')).rows[0].pid;

    await writer.query('begin');
    writerTransaction = true;
    await writer.query("set local statement_timeout = '15000ms'");
    const writerPid = (await writer.query('select pg_backend_pid() as pid')).rows[0].pid;
    const exclusiveProbe = await writer.query("select pg_try_advisory_xact_lock(hashtext($1)::bigint) as acquired", [`project:${ctx.project.id}`]);
    assert.equal(exclusiveProbe.rows[0].acquired, false, 'the material writer lock must conflict with the context read lock');

    let writeSettled = false;
    pendingWrite = writer.query('update requirements set current_revision = 2 where id = $1 returning current_revision',
      [ctx.requirement.id.toString()]).then(
      (value) => { writeSettled = true; return { value }; },
      (error) => { writeSettled = true; return { error }; },
    );
    // Wait for PostgreSQL to report the actual UPDATE waiting in the trigger.
    // This observes a database barrier, rather than assuming a slow UPDATE after a fixed sleep.
    let waiting = false;
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const lock = await reader.query(`
        select pg_blocking_pids($1::integer) as blockers
        from pg_locks
        where pid = $1::integer and locktype = 'advisory'
          and not granted
      `, [writerPid]);
      if (lock.rows.some((row) => row.blockers.includes(readerPid))) {
        waiting = true;
        break;
      }
      assert.equal(writeSettled, false, 'the real material UPDATE must not finish while the shared lock is held');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(waiting, true, 'PostgreSQL must report the UPDATE blocked by the context reader');
    assert.equal(writeSettled, false);
    const unchanged = await reader.query('select current_revision from requirements where id = $1', [ctx.requirement.id.toString()]);
    assert.equal(unchanged.rows[0].current_revision, 1);

    await reader.query('commit');
    readerTransaction = false;
    const written = await pendingWrite;
    assert.equal(written.error, undefined, written.error?.message);
    assert.equal(written.value.rows[0].current_revision, 2);
    await writer.query('commit');
    writerTransaction = false;

    const drift = rejected(await ctx.handovers.ready({ identity: ctx.identities.target,
      handover_code: handover.handover_code, attempt_code: handover.attempt_code,
      workspace_digest: 'e'.repeat(64), snapshot_commit: SNAPSHOT_COMMIT,
      context_snapshot_hash: handover.context_snapshot_hash, assurance: 'client_reported' }),
    'ready after the serialized material update');
    assert.equal(drift.code, 'context_source_changed');
  } finally {
    // Release the barrier before awaiting the writer, including assertion failures.
    if (readerTransaction) await reader.query('rollback');
    if (pendingWrite) await pendingWrite;
    if (writerTransaction) await writer.query('rollback');
    reader.release();
    writer.release();
  }
});

test('handover preparation retains its device and signed grant across session logout/relogin and rejects device revocation', async () => {
  const ctx = await seededDb();
  const auth = createAuthUseCases(ctx.db);
  const legacyToken = 'source-original-bearer';
  await ctx.db.update(schema.devices).set({ credential_hash: hashToken(legacyToken) }).where(eq(schema.devices.id, ctx.devices.source.id));
  await ctx.db.update(schema.users).set({ password_hash: await hashPassword('SourcePassword123!') }).where(eq(schema.users.id, ctx.users.source.id));
  const identity = { installation_id: randomUUID(), installation_secret: randomBytes(32).toString('base64url'), client_type: 'cli', platform: 'win32' };
  success(await auth.bindIdentity(legacyToken, identity), 'bind existing installation');
  const [before] = await ctx.db.select().from(schema.tasks).where(eq(schema.tasks.id, ctx.task.id));
  const prepared = await prepare(ctx);
  const login = success(await auth.loginWithPassword('source', 'SourcePassword123!', 'Source computer', identity), 'relogin');
  assert.equal(login.device_code, ctx.devices.source.code);
  success(await auth.logout(legacyToken), 'logout original session');
  const retry = await prepare(ctx, { base_snapshot: before.base_snapshot });
  assert.equal(retry.preparation_grant, prepared.preparation_grant);
  await draft(ctx, retry);
  success(await auth.revokeDevice(login.device_code), 'revoke installation');
  const denied = await ctx.handovers.ackStop({ identity: ctx.identities.source, handover_code: prepared.handover_code, preparation_grant: prepared.preparation_grant, stopped: true, assurance: 'manual_confirmation' });
  assert.equal(rejected(denied, 'revoked preparation').code, 'handover_forbidden');
});

const holdProject = ctx => holder =>
  holder.query('select pg_advisory_xact_lock(hashtext($1)::bigint)', ['project:' + ctx.project.id]);

test('handover prepare keeps identities distinct when only one account matches', async () => {
  const ctx = await seededDb();
  const command = await prepareCommand(ctx);
  const identity = { ...ctx.identities.target, principalCode: createPublicCode() };
  const missingActor = await ctx.handovers.prepare({ ...command, identity });
  assert.equal(rejected(missingActor, 'unknown actor').code, 'handover_forbidden');
  for (const target_user_code of [createPublicCode(), ctx.users.source.code]) {
    const invalid = await ctx.handovers.prepare({ ...command, target_user_code });
    assert.equal(rejected(invalid, 'unknown or identical recipient').code, 'handover_target_invalid');
  }
  assert.equal((await ctx.db.select().from(schema.taskHandovers)).length, 0);
});

test('handover prepare locks participants in ownership order before the device or task', async () => {
  const ctx = await seededDb();
  const { owner, source } = ctx.users;
  assert.ok(owner.id < source.id);
  const result = await fixture.overlap(
    holder => holder.query('select id from users where id=$1 for update', [owner.id]),
    () => prepare(ctx, { target_user_code: owner.code }),
    async (holder, blocked) => {
      assert.ok(blocked, 'the earlier recipient row must block preparation');
      await holder.query('select id from users where id=$1 for update nowait', [source.id]);
      await holder.query('select id from devices where id=$1 for update nowait', [ctx.devices.source.id]);
      await holder.query('select id from tasks where id=$1 for update nowait', [ctx.task.id]);
    });
  assert.equal(result.target_user_code, owner.code);
  assert.equal(result.source_user_code, source.code);
});

for (const operation of ['prepare', 'publish']) {
  test(`handover ${operation} rechecks a recipient disabled while acquiring the account locks`, async () => {
    const ctx = await seededDb();
    const publication = operation === 'publish' && await readyToPublish(ctx);
    const command = publication ? publication.command : await prepareCommand(ctx);
    const result = await fixture.overlap(
      holder => holder.query("update users set status='disabled' where id=$1", [ctx.users.target.id]),
      () => ctx.handovers[operation](command),
      async (holder, blocked) => {
        assert.ok(blocked, 'the recipient change must commit before the handover proceeds');
        await holder.query('select id from tasks where id=$1 for update nowait', [ctx.task.id]);
      });
    assert.equal(rejected(result, operation).code, 'handover_target_invalid');
    if (publication) assert.equal((await detail(ctx, publication.prepared)).status, 'preparing');
    else assert.equal((await ctx.db.select().from(schema.taskHandovers)).length, 0);
  });
}

for (const operation of ['prepare', 'list', 'get', 'context', 'resume']) {
  test(`handover ${operation} waits for project governance before locking the user or device`, async () => {
    const ctx = await seededDb();
    const identity = ctx.identities.source;
    const prepared = ['prepare', 'list'].includes(operation) ? null : await prepare(ctx);
    const [task] = await ctx.db.select().from(schema.tasks).where(eq(schema.tasks.id, ctx.task.id));
    if (operation === 'resume') success(await ctx.handovers.cancel({ identity, handover_code: prepared.handover_code }), 'cancel');
    const run = {
      prepare: () => ctx.handovers.prepare({ identity, task_code: ctx.task.code, source_run_code: ctx.sourceRun.code,
        target_user_code: ctx.users.target.code, base_snapshot: task.base_snapshot }),
      list: () => ctx.handovers.list({ identity, task_code: ctx.task.code }),
      get: () => ctx.handovers.get({ identity, handover_code: prepared.handover_code }),
      context: () => ctx.handovers.getContext({ identity, snapshot_code: prepared.context_snapshot_code }),
      resume: () => ctx.handovers.resume({ identity, run_code: ctx.sourceRun.code, idempotencyKey: 'resume' }),
    };
    const result = await fixture.overlap(holdProject(ctx), run[operation], async (holder, blocked) => {
      assert.ok(blocked, 'the handover operation must be waiting for the project lock');
      await holder.query('select id from users where id=$1 for update nowait', [ctx.users.source.id]);
      await holder.query('select id from devices where id=$1 for update nowait', [ctx.devices.source.id]);
    });
    success(result, operation);
  });
}

async function destinationFeature(ctx) {
  const project = await insertProject(ctx.db, { teamId: ctx.team.id, name: 'Another project' });
  for (const user of [ctx.users.source, ctx.users.observer]) {
    await addProjectMember(ctx.db, { principalId: user.id, projectId: project.id, role: 'admin', displayName: user.display_name });
  }
  return insertFeature(ctx.db, { projectId: project.id, title: 'New home' });
}

test('handover context refuses snapshots linked to a different task through the source run', async () => {
  const ctx = await seededDb(), prepared = await prepare(ctx);
  const other = await insertTask(ctx.db, { featureId: ctx.feature.id, title: 'Unrelated task', profile: 'builder', acceptance: [] });
  await ctx.db.update(schema.runs).set({ task_id: other.id }).where(eq(schema.runs.id, ctx.sourceRun.id));
  const response = await ctx.handovers.getContext({ identity: ctx.identities.owner, snapshot_code: prepared.context_snapshot_code });
  assert.equal(rejected(response, 'wrong source run').code, 'context_not_found');
});

test('handover context refuses destination project administrators after a task move', async () => {
  const ctx = await seededDb(), prepared = await prepare(ctx);
  const destination = await destinationFeature(ctx);
  await ctx.db.update(schema.tasks).set({ feature_id: destination.id }).where(eq(schema.tasks.id, ctx.task.id));
  const response = await ctx.handovers.getContext({ identity: ctx.identities.observer, snapshot_code: prepared.context_snapshot_code });
  assert.equal(rejected(response, 'foreign snapshot').code, 'context_not_found');
});

test('handover context is not copied to a different project by a subsequent draft', async () => {
  const ctx = await seededDb(), prepared = await prepare(ctx);
  const destination = await destinationFeature(ctx);
  await ctx.db.update(schema.tasks).set({ feature_id: destination.id }).where(eq(schema.tasks.id, ctx.task.id));
  await ctx.db.update(schema.projectRepositories).set({ project_id: destination.project_id }).where(eq(schema.projectRepositories.id, ctx.repository.id));
  const drafted = await ctx.handovers.draft({ identity: ctx.identities.source, handover_code: prepared.handover_code,
    preparation_grant: prepared.preparation_grant, version: prepared.version, summary: ctx.summary, workspace_manifest: ctx.workspaceManifest });
  assert.equal(rejected(drafted, 'cross-project draft').code, 'handover_not_found');
  const contexts = await ctx.db.select().from(schema.contextSnapshots);
  assert.deepEqual(contexts.map(row => row.project_id), [ctx.project.id]);
  const current = success(await ctx.handovers.list({ identity: ctx.identities.observer, task_code: ctx.task.code }), 'moved task list');
  assert.deepEqual(current, []);
});

test('handover context rechecks the task project after waiting on the original project lock', async () => {
  const ctx = await seededDb(), prepared = await prepare(ctx);
  const destination = await destinationFeature(ctx);
  const result = await fixture.overlap(holdProject(ctx),
    () => ctx.handovers.getContext({ identity: ctx.identities.observer, snapshot_code: prepared.context_snapshot_code }),
    async (holder, blocked) => {
      assert.ok(blocked, 'read must overlap the task move');
      await holder.query('update tasks set feature_id=$1 where id=$2', [destination.id, ctx.task.id]);
    });
  const error = rejected(result, 'moved during read');
  assert.ok(['task_not_found', 'context_not_found'].includes(error.code));
});

async function linkedDocuments(ctx) {
  const { db, project, task, users, feature, requirement } = ctx;
  const docs = await db.insert(schema.requirementDocuments).values(['Original', 'Secondary'].map(title => ({
    project_id: project.id, module_key: 'archive', title, current_revision: 2,
    owner_principal_id: users.owner.id, created_at: 't0', updated_at: 't0',
  }))).returning();
  const revisions = await db.insert(schema.requirementDocumentRevisions).values(docs.flatMap(doc =>
    [1, 2].map(revision => ({ document_id: doc.id, revision, summary: doc.title, content: doc.title + ' v' + revision,
      title: revision === 2 ? doc.title : doc.id === docs[0].id ? 'Before rename' : null,
      change_summary: 'Edit', created_by: users.owner.id, created_at: 't' + revision })))).returning();
  await db.update(schema.requirements).set({ document_id: docs[0].id }).where(eq(schema.requirements.id, requirement.id));
  const second = await insertRequirement(db, { featureId: feature.id, title: 'Secondary', documentId: docs[1].id,
    ownerPrincipalId: users.owner.id });
  const [revision] = await db.insert(schema.requirementRevisions).values({ requirement_id: second.id, revision: 1,
    summary: 'Secondary', acceptance_criteria: '[]', created_at: 't1' }).returning();
  // A legacy task stores its primary pin in tasks even when the association row is missing.
  await db.update(schema.tasks).set({ source_document_revision_id: revisions[0].id }).where(eq(schema.tasks.id, task.id));
  const [link] = await db.insert(schema.taskRequirements).values({ task_id: task.id, requirement_id: second.id,
    source_requirement_revision_id: revision.id, source_document_revision_id: revisions[2].id, sort_order: 1 }).returning();
  return { docs, revisions, link };
}

test('handover compilation reads the current revision of an unpinned legacy requirement, not a later draft', async () => {
  const ctx = await seededDb();
  await ctx.db.update(schema.tasks).set({ source_requirement_revision_id: null }).where(eq(schema.tasks.id, ctx.task.id));
  await ctx.db.insert(schema.requirementRevisions).values({ requirement_id: ctx.requirement.id,
    revision: 2, summary: 'Unpublished revision', acceptance_criteria: '[]', created_at: 't2' });
  const prepared = await prepare(ctx);
  const [snapshot] = await ctx.db.select().from(schema.contextSnapshots).where(eq(schema.contextSnapshots.code, prepared.context_snapshot_code));
  const manifest = JSON.parse(snapshot.manifest);
  const source = manifest.sources.find(item => item.kind === 'requirement');
  assert.equal(source.revision, 1);
  assert.equal(source.content, 'Original requirement');
  assert.deepEqual(manifest.baseline_conflicts, []);
});

test('handover document pins use original document identities and preserve both frozen sources after edits', async () => {
  const ctx = await seededDb();
  const { docs, revisions, link } = await linkedDocuments(ctx);
  // A requirement moved to a different document after task creation. Its pin still identifies the original one.
  await ctx.db.update(schema.requirements).set({ document_id: docs[0].id }).where(eq(schema.requirements.id, link.requirement_id));
  const prepared = await prepare(ctx);
  const [snapshot] = await ctx.db.select().from(schema.contextSnapshots).where(eq(schema.contextSnapshots.code, prepared.context_snapshot_code));
  const manifest = JSON.parse(snapshot.manifest);
  const sources = manifest.sources.filter(item => item.kind === 'requirement_document');
  assert.deepEqual(sources.map(item => [item.code, item.revision_code, item.content]),
    [[docs[0].code, revisions[0].code, 'Original v1'], [docs[1].code, revisions[2].code, 'Secondary v1']]);
  assert.deepEqual(sources.map(item => [item.title, item.historical_title_unknown]),
    [['Before rename', undefined], [docs[1].code, true]]);
  assert.deepEqual(manifest.baseline_conflicts, docs.map(doc => ({ source: 'requirement_document:' + doc.code,
    pinned_revision: 1, current_revision: 2 })));
  await draft(ctx, prepared);
  const [frozen] = await ctx.db.select().from(schema.contextSnapshots).where(eq(schema.contextSnapshots.code, (await detail(ctx, prepared)).context_snapshot_code));
  assert.deepEqual(JSON.parse(frozen.manifest).sources, manifest.sources);
});

test('handover document pins deduplicate a shared document while preserving the current unpinned source', async () => {
  const ctx = await seededDb();
  const { docs, revisions, link } = await linkedDocuments(ctx);
  await ctx.db.update(schema.taskRequirements).set({ source_document_revision_id: revisions[0].id }).where(eq(schema.taskRequirements.id, link.id));
  const handover = await prepare(ctx);
  const [snapshot] = await ctx.db.select().from(schema.contextSnapshots).where(eq(schema.contextSnapshots.code, handover.context_snapshot_code));
  const manifest = JSON.parse(snapshot.manifest);
  const sources = manifest.sources.filter(item => item.kind === 'requirement_document');
  assert.deepEqual(sources.map(item => item.content), ['Original v1', 'Secondary v2']);
  assert.deepEqual(manifest.baseline_conflicts, [{ source: 'requirement_document:' + docs[0].code, pinned_revision: 1, current_revision: 2 }]);
});

for (const invalid of ['archived', 'moved document', 'conflicting revisions', 'orphaned conflicting pin', 'missing requirement revision']) {
  test('handover document pins reject ' + invalid + ' atomically', async () => {
    const ctx = await seededDb();
    const { docs, revisions, link } = await linkedDocuments(ctx);
    if (invalid === 'archived') {
      await ctx.db.update(schema.requirementDocuments).set({ state: 'archived' }).where(eq(schema.requirementDocuments.id, docs[1].id));
    } else if (invalid === 'moved document') {
      const other = await insertProject(ctx.db, { teamId: ctx.team.id, name: 'Outside project' });
      await ctx.db.update(schema.requirements).set({ document_id: docs[0].id }).where(eq(schema.requirements.id, link.requirement_id));
      await ctx.db.update(schema.requirementDocuments).set({ project_id: other.id }).where(eq(schema.requirementDocuments.id, docs[1].id));
    } else if (invalid.includes('conflicting')) {
      if (invalid === 'orphaned conflicting pin') {
        await ctx.db.update(schema.tasks).set({ requirement_id: null, source_requirement_revision_id: null }).where(eq(schema.tasks.id, ctx.task.id));
      }
      await ctx.db.update(schema.taskRequirements).set({ source_document_revision_id: revisions[1].id }).where(eq(schema.taskRequirements.id, link.id));
    } else {
      await ctx.db.update(schema.taskRequirements).set({ source_requirement_revision_id: null }).where(eq(schema.taskRequirements.id, link.id));
      await ctx.db.update(schema.requirements).set({ current_revision: 3 }).where(eq(schema.requirements.id, link.requirement_id));
    }
    const [task] = await ctx.db.select().from(schema.tasks).where(eq(schema.tasks.id, ctx.task.id));
    const result = await ctx.handovers.prepare({ identity: ctx.identities.source, idempotencyKey: 'blocked',
      task_code: task.code, source_run_code: ctx.sourceRun.code, target_user_code: ctx.users.target.code, base_snapshot: task.base_snapshot });
    assert.equal(rejected(result, invalid).code, invalid.includes('conflicting') ? 'task_document_revision_conflict' : 'context_source_missing');
    assert.deepEqual(await ctx.db.select().from(schema.contextSnapshots), []);
    assert.deepEqual(await ctx.db.select().from(schema.taskHandovers), []);
    const [run] = await ctx.db.select().from(schema.runs).where(eq(schema.runs.id, ctx.sourceRun.id));
    assert.equal(run.status, 'active');
    const [after] = await ctx.db.select().from(schema.tasks).where(eq(schema.tasks.id, task.id));
    assert.equal(after.execution_epoch, task.execution_epoch);
    assert.equal(after.base_snapshot, task.base_snapshot);
  });
}

test('handover compilation reads 1 and 50 baseline items, requirements, documents, prototypes and topics in bounded SQL', async t => {
  const ctx = await seededDb({ baseline: true });
  const { db, project, feature, users, identities, tasks } = ctx;
  const queries = [];
  const instrumented = createHandoverUseCases(drizzle(db.$client, { schema, logger: { logQuery: sql => queries.push(sql) } }));
  const requirements = [];
  const principalCode = users.owner.code;
  async function measure(size) {
    const added = Array.from({ length: size - requirements.length }, (_, i) => 'Unit ' + (requirements.length + i));
    const common = { project_id: project.id, created_at: 't1', updated_at: 't1' };
    const docs = await db.insert(schema.requirementDocuments).values(added.map(title => ({
      ...common, title, module_key: 'archive', owner_principal_id: users.owner.id,
    }))).returning();
    await db.insert(schema.requirementDocumentRevisions).values(docs.map(doc => ({ document_id: doc.id, revision: 1,
      summary: doc.title, content: doc.title, change_summary: 'First', created_by: users.owner.id, created_at: 't1' })));
    const heads = await db.insert(schema.requirements).values(docs.map(doc => ({ title: doc.title, document_id: doc.id,
      feature_id: feature.id, owner_principal_id: users.owner.id, state: 'confirmed', current_revision: 1 }))).returning();
    await db.insert(schema.requirementRevisions).values(heads.map(row => ({ requirement_id: row.id, revision: 1,
      summary: row.title, acceptance_criteria: '[]', created_at: 't1' })));
    requirements.push(...heads);
    const prototypes = await db.insert(schema.designPrototypes).values(added.map(title => ({
      ...common, title, owner_principal_id: users.owner.id,
    }))).returning();
    await db.insert(schema.designPrototypeRevisions).values(prototypes.map(row => ({ prototype_id: row.id, revision: 1,
      html_content: '<p>' + row.title + '</p>', change_summary: 'New', created_by: users.owner.id, created_at: 't1' })));
    const topics = await db.insert(schema.requirementTopics).values(added.map(title => ({
      ...common, title, created_by: users.owner.id,
    }))).returning();
    await db.insert(schema.requirementTopicEntries).values(topics.map(topic => ({ topic_id: topic.id, entry_type: 'decision',
      content: topic.title, author_principal_id: users.owner.id, created_at: 't1' })));
    const baseline = success(await createRequirementBaselineUseCases(db).create({ principalCode, projectCode: project.code,
      name: 'Bound ' + size, scope: 'Archive', reason: 'Review',
      requirements: requirements.map(row => ({ requirement_code: row.code, revision: 1 })) }), 'baseline');
    const codes = requirements.map(row => row.code).reverse();
    const task = success(await createProjectUseCases(db).createTask({ principalCode, featureCode: feature.code, title: 'Review',
      profile: 'builder', source: 'requirement', requirementCodes: codes, requirementBaselineCode: baseline.baseline_code,
      acceptance: [{ id: 'AC-1', text: 'Consistent' }] }), 'create task');
    const assigned = success(await tasks.assignTask({ principalCode, taskCode: task.task_code,
      assigneePrincipalCode: users.source.code, baseSnapshot: 0 }), 'assign');
    const claimed = success(await tasks.claimTask({ principalCode: users.source.code, taskCode: task.task_code,
      profile: 'builder', baseSnapshot: assigned.base_snapshot, gitBase: BASE_COMMIT, workspacePath: '/source/' + size,
      runCode: createPublicCode(), workspaceCode: createPublicCode() }), 'claim');
    const [current] = await db.select().from(schema.tasks).where(eq(schema.tasks.code, task.task_code));
    queries.length = 0;
    const prepared = success(await instrumented.prepare({ identity: identities.source, idempotencyKey: 'prepare-' + size,
      task_code: task.task_code, source_run_code: claimed.run_code, target_user_code: users.target.code,
      base_snapshot: current.base_snapshot }), 'prepare');
    const [stored] = await db.select().from(schema.contextSnapshots).where(eq(schema.contextSnapshots.code, prepared.context_snapshot_code));
    const manifest = JSON.parse(stored.manifest);
    assert.deepEqual(manifest.sources.filter(item => item.kind === 'requirement').map(item => item.code), codes);
    for (const kind of ['requirement_document', 'prototype', 'decision']) {
      const items = manifest.sources.filter(item => item.kind === kind);
      assert.deepEqual(items.map(item => kind === 'decision' ? item.content : item.title), requirements.map(row => row.title));
    }
    assert.deepEqual(manifest.baseline_conflicts, []);
    return queries.length;
  }
  const one = await measure(1), many = await measure(50);
  t.diagnostic(`Handover prepare SQL (including begin/commit): 1=${one}, 50=${many}`);
  assert.equal(many, one);
});

test('handover context compiles all linked task_requirements and detects drift on secondary requirements', async () => {
  const ctx = await seededDb();
  const secondReq = await insertRequirement(ctx.db, {
    featureId: ctx.feature.id,
    title: 'Secondary linked requirement',
    ownerPrincipalId: ctx.users.owner.id,
  });
  const [secondRev1] = await ctx.db.insert(schema.requirementRevisions).values({
    requirement_id: secondReq.id,
    revision: 1,
    summary: 'Secondary requirement v1',
    acceptance_criteria: JSON.stringify([{ id: 'SEC-1', text: 'Secondary criterion' }]),
    created_at: new Date().toISOString(),
  }).returning();
  await ctx.db.insert(schema.taskRequirements).values([
    {
      task_id: ctx.task.id,
      requirement_id: ctx.requirement.id,
      source_requirement_revision_id: ctx.task.source_requirement_revision_id,
      sort_order: 0,
      created_at: new Date().toISOString(),
    },
    {
      task_id: ctx.task.id,
      requirement_id: secondReq.id,
      source_requirement_revision_id: secondRev1.id,
      sort_order: 1,
      created_at: new Date().toISOString(),
    },
  ]);

  // Advance secondary requirement to revision 2 so it drifts relative to the task's pinned revision
  await ctx.db.insert(schema.requirementRevisions).values({
    requirement_id: secondReq.id,
    revision: 2,
    summary: 'Secondary requirement v2',
    acceptance_criteria: JSON.stringify([{ id: 'SEC-1', text: 'Updated criterion' }]),
    created_at: new Date().toISOString(),
  });
  await ctx.db.update(schema.requirements).set({ current_revision: 2 }).where(eq(schema.requirements.id, secondReq.id));

  const prepared = await prepare(ctx);
  const [snapshot] = await ctx.db.select().from(schema.contextSnapshots)
    .where(eq(schema.contextSnapshots.code, prepared.context_snapshot_code)).limit(1);
  assert.ok(snapshot);
  const manifest = JSON.parse(snapshot.manifest);
  const reqSources = manifest.sources.filter((s) => s.kind === 'requirement');
  assert.deepEqual(reqSources.map((s) => s.code), [ctx.requirement.code, secondReq.code]);
  assert.equal(reqSources[1].content, 'Secondary requirement v1');
  assert.equal(manifest.baseline_conflicts.some((c) => c.source === `requirement:${secondReq.code}` && c.pinned_revision === 1 && c.current_revision === 2), true);
});
