import { and, desc, eq, getTableColumns, sql } from 'drizzle-orm';
import { schema, type Db } from '@team-synergy/persistence';
import { DomainError, toAuditEvent } from '@team-synergy/domain';
import { testGitRequirements } from '@team-synergy/contracts';
import type { DefectEvidence, DefectTestResults, TestAssetContent, TestAssetDetail, TestAssetInput, TestAssetRevisionInput, TestAssetSummary,
  TestCaseContent, TestCaseDetail, TestCaseInput, TestCaseRevision, TestCaseRevisionInput, TestCaseSummary,
  TestDocumentMetadata, TestRevisionMetadata, TestExecutionInput, TestExecutionDetail, TestExecutionSummary, TestExecutionAsset,
  TestExecutionResult, TestResultDefectInput } from '@team-synergy/contracts';
import { assertProjectAccess, isProjectManager, type AccessDb } from './project-access.js';
import { codeCondition, createPublicCode } from './public-code.js';
import { lockAggregate } from './aggregate-lock.js';
import { accessibleProjects, membershipAccess } from './project-membership.js';
import { resolveTaskRequirementsForProject } from './task-requirements.js';
import { assertRequirementInProject } from './project-use-cases.js';
import { assertReportableFeature } from './defect-use-cases.js';
import { fail, insertAudit, now, type TaskResult } from './task-service.js';
import { authorizeTaskWrite, lockProjectWriteRows, type TaskWriteOrigin } from './task-write-authorization.js';
import { invalid, normalizeTestAsset, normalizeTestCase, testChoice, testCommit, testRevision, testStrings, testText, testUrl, withoutTestFileBytes } from './testing-content.js';

type Scope = { projectCode: string; principalCode: string };
type Filter = Scope & { query?: string; requirement_code?: string; module_code?: string; suite?: string; method?: string; purpose?: string; storage_kind?: string };
type Content = TestCaseContent | TestAssetContent;
type Revision<C> = C & TestRevisionMetadata;
type Detail<C> = C & TestDocumentMetadata & { revisions: Revision<C>[] };
type DefinitionRow = typeof schema.testCases.$inferSelect;
type RevisionRow = typeof schema.testCaseRevisions.$inferSelect;
type ExecutionRow = typeof schema.testExecutions.$inferSelect;

export function createTestingUseCases(db: Db) {
  const { users, projects } = schema;
  const snapshot = { isolationLevel: 'repeatable read', accessMode: 'read only' } as const;

  async function scope(cmd: Scope | { projectId: bigint; principalCode: string }, read: AccessDb = db) {
    const target = 'projectCode' in cmd ? codeCondition(projects, cmd.projectCode) : eq(projects.id, cmd.projectId);
    const access = accessibleProjects(read, codeCondition(users, cmd.principalCode) ?? sql`false`);
    const [row] = target ? await read.select({
      project: { id: projects.id, code: projects.code, status: projects.status },
      actorId: access.actorId, actorCode: users.code, actorName: users.display_name, ownerId: access.ownerId, policy: access.policy,
      explicitRole: access.explicitRole, teamMemberId: access.teamMemberId,
    }).from(projects).innerJoin(access, eq(access.projectId, projects.id)).innerJoin(users, eq(users.id, access.actorId))
      .where(target).limit(1) : [];
    if (!row) {
      if ('projectCode' in cmd) {
        const [exists] = target ? await read.select({ id: projects.id }).from(projects).where(target).limit(1) : [];
        if (!exists) throw new DomainError('project_not_found', '项目不存在');
      }
      throw new DomainError('project_forbidden', '当前项目权限不足');
    }
    return { project: row.project, principal: { id: row.actorId, code: row.actorCode, displayName: row.actorName }, role: membershipAccess(row).role };
  }

  async function lockScope(tx: AccessDb, projectId: bigint, principalId: bigint) {
    await lockAggregate(tx, 'project', projectId, true);
    await lockProjectWriteRows(tx, projectId, principalId);
  }
  async function audit(tx: AccessDb, type: string, id: bigint, principalId: bigint, action: string, revision: number, payload: Record<string, unknown>) {
    await insertAudit(tx, toAuditEvent({ entity_type: type, entity_id: id, principal_id: principalId,
      base_snapshot: revision, action, payload }, createPublicCode(), now()));
  }
  async function references(tx: AccessDb, projectId: bigint, content: Content) {
    const { projectModules, testAssets, projectRepositories } = schema;
    if (content.module_code) {
      const [module] = await tx.select({ id: projectModules.id }).from(projectModules)
        .where(and(eq(projectModules.project_id, projectId), eq(projectModules.code, content.module_code))).limit(1);
      if (!module) invalid('模块必须属于当前项目');
    }
    try {
      await resolveTaskRequirementsForProject(tx, projectId, content.requirement_codes);
    } catch (error) {
      if (error instanceof DomainError && error.code === 'requirement_not_found') invalid('关联需求不存在');
      throw error;
    }
    if ('asset_codes' in content && content.asset_codes.length) {
      const rows = await tx.select({ code: testAssets.code }).from(testAssets).where(and(eq(testAssets.project_id, projectId),
        sql`${testAssets.code} = any(${sql.param(content.asset_codes)}::text[])`));
      if (rows.length !== content.asset_codes.length) invalid('测试资料必须属于当前项目');
    }
    if ('git' in content && content.git) {
      const [repository] = await tx.select({ id: projectRepositories.id }).from(projectRepositories)
        .where(and(eq(projectRepositories.project_id, projectId), eq(projectRepositories.code, content.git.repository_code))).limit(1);
      if (!repository) invalid('Git 仓库必须属于当前项目');
    }
  }

  function metadata(document: DefinitionRow, owner: string | null, context: Awaited<ReturnType<typeof scope>>): TestDocumentMetadata {
    const { project, principal, role } = context;
    return { code: document.code, project_code: project.code, current_revision: document.current_revision,
      owner_user_code: owner ?? '', updated_at: document.updated_at,
      can_edit: project.status === 'active' && role !== 'viewer' && (isProjectManager(role) || principal.id === document.owner_principal_id) };
  }

  function revision<C extends Content>(row: RevisionRow, authorCode: string | null): Revision<C> {
    return { ...JSON.parse(row.content_json) as C, revision_code: row.code, revision: row.revision,
      change_summary: row.change_summary, created_by_user_code: authorCode ?? '', created_at: row.created_at };
  }
  // Both definition tables intentionally share identical columns; this keeps concurrency and author rules identical.
  function definitions<C extends Content>(table: typeof schema.testCases, revisions: typeof schema.testCaseRevisions, kind: string, normalize: (input: Record<string, unknown>) => C) {
    // Only the authorized detail view returns attachment contents. The list and execution snapshots use metadata.
    const projected = kind === 'test_asset'
      ? sql<string>`(${revisions.content_json}::jsonb #- '{file,content_base64}')::text`
      : revisions.content_json;
    const notFound = () => new DomainError(`${kind}_not_found`, '测试资料或用例不存在');

    async function exact(refs: { code: string; version: number }[], projectId: bigint, tx: AccessDb): Promise<Revision<C>[]> {
      if (!refs.length) return [];
      // Pair the two arrays by position; a pair of IN clauses would also load unrequested versions.
      const codes = refs.map(item => item.code);
      const numbers = refs.map(item => Number.isSafeInteger(item.version) ? item.version : null);
      const rows = await tx.select({
        code: table.code, projectId: table.project_id, author: users.code,
        version: { ...getTableColumns(revisions), content_json: projected },
      }).from(table)
        .innerJoin(sql`unnest(${sql.param(codes)}::text[], ${sql.param(numbers)}::bigint[]) as requested(code, version)`,
          eq(table.code, sql`requested.code`))
        .leftJoin(revisions, and(eq(table.project_id, projectId), eq(revisions.document_id, table.id), eq(revisions.revision, sql`requested.version`)))
        .leftJoin(users, eq(users.id, revisions.created_by));
      const byCode = new Map(rows.map(row => [row.code, row]));
      return refs.map(ref => {
        const row = byCode.get(ref.code);
        if (!row) throw notFound();
        if (row.projectId !== projectId) invalid('测试资料或用例必须属于当前项目');
        if (testRevision(ref.version) !== row.version?.revision) throw new DomainError('testing_revision_not_found', '指定的历史版本不存在');
        return revision<C>(row.version, row.author);
      });
    }

    async function detail(read: AccessDb, code: string, principalCode: string): Promise<Detail<C>> {
      const [entry] = await read.select({ document: table, owner: users.code }).from(table)
        .leftJoin(users, eq(users.id, table.owner_principal_id)).where(eq(table.code, code)).limit(1);
      if (!entry) throw notFound();
      const context = await scope({ projectId: entry.document.project_id, principalCode }, read);
      const rows = await read.select({ version: revisions, author: users.code }).from(revisions)
        .leftJoin(users, eq(users.id, revisions.created_by))
        .where(eq(revisions.document_id, entry.document.id)).orderBy(desc(revisions.revision));
      const versions = rows.map(item => revision<C>(item.version, item.author));
      const current = versions.find(item => item.revision === entry.document.current_revision);
      if (!current) throw new DomainError('internal_error', '测试资料当前版本缺失');
      return Object.assign({}, current, metadata(entry.document, entry.owner, context), { revisions: versions });
    }

    async function get(code: string, principalCode: string): Promise<TaskResult<Detail<C>>> {
      try {
        return { ok: true, data: await db.transaction(tx => detail(tx, code, principalCode), snapshot) };
      } catch (error) { return fail(error); }
    }

    async function list(cmd: Filter): Promise<TaskResult<Array<C & TestDocumentMetadata>>> {
      try {
        const data = await db.transaction(async tx => {
          const context = await scope(cmd, tx);
          const rows = await tx.select({ document: table, owner: users.code, content: projected }).from(table)
            .innerJoin(revisions, and(eq(revisions.document_id, table.id), eq(revisions.revision, table.current_revision)))
            .leftJoin(users, eq(users.id, table.owner_principal_id))
            .where(eq(table.project_id, context.project.id)).orderBy(desc(table.updated_at), desc(table.id));
          const matches: Array<C & TestDocumentMetadata> = [];
          for (const row of rows) {
            const content = JSON.parse(row.content) as C;
            const searchable = 'file' in content ? withoutTestFileBytes(content) : content;
            if (cmd.query && !`${row.document.code} ${JSON.stringify(searchable)}`.toLowerCase().includes(cmd.query.trim().toLowerCase())) continue;
            if (cmd.module_code && content.module_code !== cmd.module_code) continue;
            if (cmd.requirement_code && !content.requirement_codes.includes(cmd.requirement_code)) continue;
            if ('suite' in content && ((cmd.suite && content.suite !== cmd.suite) || (cmd.method && content.method !== cmd.method))) continue;
            if ('purpose' in content && ((cmd.purpose && content.purpose !== cmd.purpose) || (cmd.storage_kind && content.storage_kind !== cmd.storage_kind))) continue;
            matches.push({ ...content, ...metadata(row.document, row.owner, context) });
          }
          return matches;
        }, snapshot);
        return { ok: true, data };
      } catch (error) { return fail(error); }
    }
    async function create(cmd: Scope & { input: Partial<C> & { title: string } }): Promise<TaskResult<Detail<C>>> {
      try {
        const { project, principal } = await scope(cmd); const content = normalize(cmd.input);
        const data = await db.transaction(async tx => {
          await lockScope(tx, project.id, principal.id);
          await assertProjectAccess(tx, project.id, principal.id, 'write');
          await references(tx, project.id, content);
          const timestamp = now(); const code = createPublicCode();
          const [created] = await tx.insert(table).values({ code, project_id: project.id, title: content.title, summary: content.summary,
            current_revision: 1, owner_principal_id: principal.id, created_at: timestamp, updated_at: timestamp }).returning();
          if (!created) throw new DomainError('internal_error', '创建失败');
          await tx.insert(revisions).values({ code: createPublicCode(), document_id: created.id, revision: 1,
            content_json: JSON.stringify(content), change_summary: '初始版本', created_by: principal.id, created_at: timestamp });
          await audit(tx, kind, created.id, principal.id, `${kind}.created`, 0, { code, revision: 1 });
          return detail(tx, code, principal.code);
        });
        return { ok: true, data };
      } catch (error) { return fail(error); }
    }
    async function revise(cmd: { code: string; principalCode: string; input: Partial<C> & { base_revision: number; change_summary: string } }): Promise<TaskResult<Detail<C>>> {
      try {
        const [row] = await db.select({ id: table.id, project_id: table.project_id }).from(table).where(eq(table.code, cmd.code)).limit(1);
        if (!row) throw notFound();
        const { principal } = await scope({ projectId: row.project_id, principalCode: cmd.principalCode });
        testRevision(cmd.input.base_revision); const change = testText(cmd.input.change_summary, '变更说明', 4096, true);
        const data = await db.transaction(async tx => {
          await lockScope(tx, row.project_id, principal.id);
          const target = and(eq(table.id, row.id), eq(table.project_id, row.project_id));
          const [locked] = await tx.select().from(table).where(target).for('update');
          if (!locked) throw notFound();
          const access = await assertProjectAccess(tx, locked.project_id, principal.id, 'write');
          if (!isProjectManager(access.role) && locked.owner_principal_id !== principal.id) throw new DomainError('testing_forbidden', '只有作者或项目管理员可以修订');
          if (locked.current_revision !== cmd.input.base_revision) throw new DomainError('testing_revision_conflict', '内容已更新，请重新加载后合并修改');
          const [current] = await tx.select().from(revisions).where(and(eq(revisions.document_id, row.id), eq(revisions.revision, locked.current_revision))).limit(1);
          if (!current) throw new DomainError('internal_error', '测试资料当前版本缺失');
          const content = normalize({ ...JSON.parse(current.content_json), ...cmd.input });
          await references(tx, row.project_id, content);
          const version = locked.current_revision + 1; const timestamp = now();
          await tx.insert(revisions).values({ code: createPublicCode(), document_id: row.id, revision: version,
            content_json: JSON.stringify(content), change_summary: change, created_by: principal.id, created_at: timestamp });
          await tx.update(table).set({ title: content.title, summary: content.summary, current_revision: version, updated_at: timestamp }).where(target);
          await audit(tx, kind, row.id, principal.id, `${kind}.revised`, locked.current_revision, { revision: version, change_summary: change });
          return detail(tx, locked.code, principal.code);
        });
        return { ok: true, data };
      } catch (error) { return fail(error); }
    }
    return { get, list, create, revise, exact };
  }
  const cases = definitions(schema.testCases, schema.testCaseRevisions, 'test_case', normalizeTestCase);
  const assets = definitions(schema.testAssets as unknown as typeof schema.testCases,
    schema.testAssetRevisions as unknown as typeof schema.testCaseRevisions, 'test_asset', normalizeTestAsset);

  async function executionOf(read: AccessDb, code: string, principalCode: string) {
    const { testExecutions: entries } = schema;
    const access = accessibleProjects(read, codeCondition(users, principalCode) ?? sql`false`);
    const [entry] = await read.select({ execution: entries, actorId: access.actorId, projectCode: projects.code,
      executor: { code: users.code, displayName: users.display_name } })
      .from(entries).innerJoin(access, eq(access.projectId, entries.project_id)).innerJoin(projects, eq(projects.id, entries.project_id))
      .leftJoin(users, eq(users.id, entries.executor_principal_id)).where(eq(entries.code, code)).limit(1);
    if (!entry) {
      const [exists] = await read.select({ id: entries.id }).from(entries).where(eq(entries.code, code)).limit(1);
      if (!exists) throw new DomainError('test_execution_not_found', '测试执行记录不存在');
      throw new DomainError('project_forbidden', '当前项目权限不足');
    }
    return entry;
  }

  async function executionDetail(read: AccessDb, row: ExecutionRow, projectCode: string, executor: { code: string; displayName: string } | null): Promise<TestExecutionDetail> {
    const { testExecutionResults: entries, testCases } = schema;
    const rows = await read.select({ result: entries, revision: testCases.current_revision }).from(entries)
      .leftJoin(testCases, and(eq(testCases.code, entries.case_code), eq(testCases.project_id, row.project_id)))
      .where(eq(entries.execution_id, row.id)).orderBy(entries.id);
    const results: TestExecutionResult[] = rows.map(({ result, revision }) => ({
      result_code: result.code, case_code: result.case_code, case_revision: result.case_revision, result: result.result,
      actual_result: result.actual_result, notes: result.notes, report_urls: JSON.parse(result.report_urls_json),
      snapshot: JSON.parse(result.snapshot_json) as TestCaseRevision, defect_code: result.defect_code, is_outdated: revision !== result.case_revision,
    }));
    const counts = { not_run: 0, pass: 0, fail: 0, blocked: 0, skipped: 0 };
    for (const result of results) counts[result.result] += 1;
    return { code: row.code, project_code: projectCode, title: row.title, environment: row.environment,
      tested_version: row.tested_version, commit_sha: row.commit_sha, source: row.source, task_code: row.task_code,
      notes_markdown: row.notes_markdown, executor_user_code: executor?.code ?? '', executor_display_name: executor?.displayName ?? null, created_at: row.created_at,
      counts, results, assets: JSON.parse(row.assets_json) as TestExecutionAsset[] };
  }

  async function getExecution(code: string, principalCode: string): Promise<TaskResult<TestExecutionDetail>> {
    try {
      const data = await db.transaction(async tx => {
        const { execution, projectCode, executor } = await executionOf(tx, code, principalCode);
        return executionDetail(tx, execution, projectCode, executor);
      }, snapshot);
      return { ok: true, data };
    } catch (error) { return fail(error); }
  }

  async function listExecutions(cmd: Scope & { query?: string }): Promise<TaskResult<TestExecutionSummary[]>> {
    try {
      const { testExecutions: runs, testExecutionResults: entries } = schema;
      const data = await db.transaction(async tx => {
        const { project } = await scope(cmd, tx);
        const total = (state: TestExecutionResult['result']) => sql<number>`count(*) filter (where ${entries.result} = ${state})::integer`;
        const rows = await tx.select({
          code: runs.code, title: runs.title, environment: runs.environment, tested_version: runs.tested_version,
          commit_sha: runs.commit_sha, source: runs.source, task_code: runs.task_code, notes_markdown: runs.notes_markdown,
          executor_user_code: sql<string>`coalesce(${users.code}, '')`, executor_display_name: users.display_name, created_at: runs.created_at,
          counts: { not_run: total('not_run'), pass: total('pass'), fail: total('fail'), blocked: total('blocked'), skipped: total('skipped') },
        }).from(runs).leftJoin(users, eq(users.id, runs.executor_principal_id))
          .leftJoin(entries, eq(entries.execution_id, runs.id)).where(eq(runs.project_id, project.id))
          .groupBy(runs.id, users.id).orderBy(desc(runs.created_at), desc(runs.id));
        const query = cmd.query?.trim().toLowerCase();
        return rows.filter(row => !query || [row.title, row.environment, row.tested_version, row.notes_markdown].join(' ').toLowerCase().includes(query))
          .map(row => ({ ...row, project_code: project.code }));
      }, snapshot);
      return { ok: true, data };
    } catch (error) { return fail(error); }
  }
  async function listDefectTestResults(cmd: Scope & { defectCode: string }): Promise<TaskResult<DefectTestResults>> {
    try {
      const { defects, features, testExecutionResults: results, testExecutions: runs } = schema;
      const limit = 10;
      const data = await db.transaction(async tx => {
        const { project } = await scope(cmd, tx);
        const target = codeCondition(defects, cmd.defectCode);
        const [defect] = target ? await tx.select({ code: defects.code }).from(defects)
          .innerJoin(features, eq(features.id, defects.feature_id))
          .where(and(target, eq(features.project_id, project.id))).limit(1) : [];
        if (!defect) throw new DomainError('defect_not_found', '缺陷不存在');

        // Follow the execution's recorded case revision, even if the case has since changed.
        const items = await tx.select({
          execution_code: runs.code, result_code: results.code, case_code: results.case_code, case_revision: results.case_revision,
          execution_title: runs.title, tested_version: runs.tested_version, created_at: runs.created_at,
        }).from(results).innerJoin(runs, eq(runs.id, results.execution_id))
          .where(and(eq(results.defect_code, defect.code), eq(results.result, 'fail'), eq(runs.project_id, project.id)))
          .orderBy(desc(runs.created_at), desc(runs.id), desc(results.id)).limit(limit + 1);
        return { project_code: project.code, defect_code: defect.code, items: items.slice(0, limit), has_more: items.length > limit };
      }, snapshot);
      return { ok: true, data };
    } catch (error) { return fail(error); }
  }
  async function createExecution(cmd: Scope & { input: TestExecutionInput }, origin?: TaskWriteOrigin): Promise<TaskResult<TestExecutionDetail>> {
    try {
      const { project, principal } = await scope(cmd); const input = cmd.input;
      const title = testText(input.title, '标题', 512, true); const environment = testText(input.environment, '测试环境', 4096, true);
      const tested_version = testText(input.tested_version, '测试版本', 512, true); const commit_sha = testCommit(input.commit_sha ?? '');
      const source = testChoice(input.source ?? 'manual', ['manual', 'agent', 'ci'], '来源');
      const notes_markdown = testText(input.notes_markdown ?? '', '执行说明');
      if (!Array.isArray(input.results) || !input.results.length || input.results.length > 500) invalid('执行记录需要 1 到 500 条用例结果');
      if (new Set(input.results.map(item => item.case_code)).size !== input.results.length) invalid('同一执行不能重复记录同一用例');
      const assetRefs = input.asset_refs ?? [];
      if (!Array.isArray(assetRefs) || assetRefs.length > 100 || new Set(assetRefs.map(item => item.asset_code)).size !== assetRefs.length) invalid('资料引用格式不正确或重复');
      const data = await db.transaction(async tx => {
        await lockScope(tx, project.id, principal.id);
        await assertProjectAccess(tx, project.id, principal.id, 'write');
        let taskFeatureId: bigint | undefined;
        if (input.task_code) {
          const lookup = tx.select({ feature_id: schema.tasks.feature_id }).from(schema.tasks).where(eq(schema.tasks.code, input.task_code)).limit(1);
          const [task] = origin ? await lookup.for('share') : await lookup;
          if (!task) invalid('关联任务不存在');
          taskFeatureId = task.feature_id;
          const [feature] = await tx.select({ project_id: schema.features.project_id }).from(schema.features).where(eq(schema.features.id, task.feature_id)).limit(1);
          if (feature?.project_id !== project.id) invalid('关联任务必须属于当前项目');
        }
        const pinnedAssets = await assets.exact(assetRefs.map(ref => ({ code: ref.asset_code, version: ref.revision })), project.id, tx);
        const { repositories, commitRequired, mustPin } = testGitRequirements(pinnedAssets);
        const repos = schema.projectRepositories;
        const targets = repositories.size ? await tx.select({ code: repos.code, remote: repos.remote_url }).from(repos)
          .where(and(eq(repos.project_id, project.id), sql`${repos.code} = any(${sql.param([...repositories])}::text[])`)) : [];
        const urls = new Map(targets.map(row => [row.code, row.remote]));
        const resolvedAssets: TestExecutionAsset[] = assetRefs.map((ref, index) => {
          const version = pinnedAssets[index];
          if (!version) throw new DomainError('testing_revision_not_found', '指定的历史版本不存在');
          const content = withoutTestFileBytes(version);
          let git: TestExecutionAsset['snapshot']['git'] = null;
          if (content.git) {
            const remote_url = urls.get(content.git.repository_code);
            if (remote_url === undefined) invalid('Git 仓库必须属于当前项目');
            git = { ...content.git, remote_url };
          }
          return { ...ref, snapshot: { ...content, git } };
        });
        if (mustPin || (commitRequired && !commit_sha)) invalid('Git 资料必须固定 commit；多仓库执行需分别在资料版本中指定 commit');
        for (const asset of resolvedAssets) if (asset.snapshot.git && !asset.snapshot.git.commit) {
          asset.snapshot.git = { ...asset.snapshot.git, commit: commit_sha };
        }
        const pinnedCases = await cases.exact(input.results.map(item => ({ code: item.case_code, version: item.case_revision })), project.id, tx);
        const assetCodes = new Set(assetRefs.map(item => item.asset_code));
        const resolvedResults = [];
        for (const [index, item] of input.results.entries()) {
          const snapshot = pinnedCases[index];
          if (!snapshot) throw new DomainError('testing_revision_not_found', '指定的历史版本不存在');
          for (const assetCode of snapshot.asset_codes) if (!assetCodes.has(assetCode)) invalid('请为用例关联资料指定确切版本');
          const result = testChoice(item.result, ['not_run', 'pass', 'fail', 'blocked', 'skipped'], '测试结果');
          const actual_result = testText(item.actual_result ?? '', '实际结果'); const notes = testText(item.notes ?? '', '结果备注');
          const report_urls = testStrings(item.report_urls ?? [], '报告链接', 30).map(testUrl);
          resolvedResults.push({ code: createPublicCode(), case_code: item.case_code, case_revision: item.case_revision, result,
            actual_result, notes, report_urls_json: JSON.stringify(report_urls), snapshot_json: JSON.stringify(snapshot), defect_code: null });
        }
        if (origin) {
          if (!taskFeatureId) invalid('请指定关联任务');
          await authorizeTaskWrite(tx, origin, principal.id, project.id, taskFeatureId);
          await assertProjectAccess(tx, project.id, principal.id, 'write');
        }
        const [execution] = await tx.insert(schema.testExecutions).values({ code: createPublicCode(), project_id: project.id, title, environment,
          tested_version, commit_sha, source, task_code: input.task_code || null, notes_markdown, assets_json: JSON.stringify(resolvedAssets),
          executor_principal_id: principal.id, created_at: now() }).returning();
        if (!execution) throw new DomainError('internal_error', '执行记录保存失败');
        await tx.insert(schema.testExecutionResults).values(resolvedResults.map(result => ({ ...result, execution_id: execution.id })));
        await audit(tx, 'test_execution', execution.id, principal.id, 'test_execution.recorded', 0,
          { code: execution.code, result_count: resolvedResults.length, source, tested_version });
        // Build the receipt before commit. A later access change must not turn a saved result into a failed write.
        return executionDetail(tx, execution, project.code, principal);
      });
      return { ok: true, data };
    } catch (error) { return fail(error); }
  }
  async function linkResultDefect(cmd: { code: string; resultCode: string; principalCode: string; input: TestResultDefectInput }): Promise<TaskResult<TestExecutionDetail>> {
    try {
      const { execution, actorId, projectCode, executor } = await executionOf(db, cmd.code, cmd.principalCode);
      const data = await db.transaction(async tx => {
        await lockScope(tx, execution.project_id, actorId);
        const runs = schema.testExecutions;
        const [locked] = await tx.select({ id: runs.id }).from(runs)
          .where(and(eq(runs.id, execution.id), eq(runs.project_id, execution.project_id))).for('share');
        if (!locked) throw new DomainError('test_execution_not_found', '测试执行记录不存在');
        const [result] = await tx.select().from(schema.testExecutionResults).where(and(eq(schema.testExecutionResults.code, cmd.resultCode), eq(schema.testExecutionResults.execution_id, execution.id))).for('update');
        let defectCode = cmd.input.defect_code;
        const expected = cmd.input.expected_defect_status;
        const { defects, features } = schema;
        // Lock only a new association's target. Both waits must precede the final membership check.
        const unlinked = result?.result === 'fail' && !result.defect_code;
        const [existing] = unlinked && defectCode ? await tx.select({ status: defects.status }).from(defects)
          .innerJoin(features, eq(features.id, defects.feature_id))
          .where(and(eq(defects.code, defectCode), eq(features.project_id, execution.project_id))).limit(1).for('share') : [];
        const [feature] = unlinked && !defectCode && expected === undefined ? await tx.select({ id: features.id, status: features.status }).from(features)
          .where(and(eq(features.code, cmd.input.feature_code ?? ''), eq(features.project_id, execution.project_id))).limit(1).for('share') : [];
        await assertProjectAccess(tx, execution.project_id, actorId, 'write');
        if (!result) throw new DomainError('test_result_not_found', '测试结果不存在');
        if (result.result !== 'fail') invalid('只有失败的测试结果可以关联缺陷');
        if (result.defect_code) {
          if (result.defect_code === cmd.input.defect_code) return executionDetail(tx, execution, projectCode, executor);
          throw new DomainError('testing_defect_conflict', '测试结果已经关联缺陷');
        }
        if (defectCode) {
          if (!existing) {
            const [exists] = await tx.select({ id: defects.id }).from(defects).where(eq(defects.code, defectCode)).limit(1);
            if (!exists) throw new DomainError('defect_not_found', '缺陷不存在');
            invalid('缺陷必须属于当前项目');
          }
          if (expected !== undefined && expected !== existing.status) {
            throw new DomainError('testing_defect_changed', '所选缺陷状态已变化，请刷新后重新确认。');
          }
        } else {
          if (expected !== undefined) invalid('仅关联已有缺陷时可指定缺陷状态');
          if (!feature) invalid('请选择当前项目的功能');
          assertReportableFeature(feature);
          const snapshot = JSON.parse(result.snapshot_json) as TestCaseRevision;
          const title = testText(cmd.input.title ?? snapshot.title, '缺陷标题', 512, true);
          const severity = testChoice(cmd.input.severity ?? 'medium', ['critical', 'high', 'medium', 'low'], '严重度');
          let relatedRequirementId: bigint | null = null;
          if (snapshot.requirement_codes.length === 1) {
            const [requirement] = await tx.select().from(schema.requirements).where(eq(schema.requirements.code, snapshot.requirement_codes[0] ?? '')).limit(1);
            if (requirement) { await assertRequirementInProject(tx, requirement, execution.project_id); relatedRequirementId = requirement.id; }
          }
          const reportUrls = JSON.parse(result.report_urls_json) as string[];
          const evidence: DefectEvidence[] = reportUrls.map(url => ({ kind: 'link', url }));
          if (result.notes.trim()) evidence.push({ kind: 'text', text: result.notes });
          const actions = snapshot.steps.map((step, index) => `${index + 1}. ${step.action}`);
          const expectations = snapshot.steps.flatMap((step, index) => step.expected.trim() ? [`${index + 1}. ${step.expected}`] : []);
          const description = [`测试执行：${execution.code}`, `用例：${result.case_code} r${result.case_revision}`, `环境：${execution.environment}`,
            `版本：${execution.tested_version}`, `Commit：${execution.commit_sha || '—'}`, '', '## 前置条件', snapshot.preconditions,
            '## 复现步骤', ...snapshot.steps.map((step, index) => `${index + 1}. ${step.action}\n预期：${step.expected}`),
            '## 关联需求', ...snapshot.requirement_codes, '## 实际结果', result.actual_result, result.notes, '## 证据', ...reportUrls].join('\n');
          const [defect] = await tx.insert(schema.defects).values({ code: createPublicCode(), feature_id: feature.id, title, severity,
            reported_by: actorId, found_in: execution.tested_version, description, status: 'reported', related_requirement: relatedRequirementId,
            action_steps: actions.join('\n') || null, expected_result: expectations.join('\n') || null,
            actual_result: result.actual_result.trim() || null, evidence_json: JSON.stringify(evidence) }).returning();
          if (!defect) throw new DomainError('internal_error', '缺陷创建失败');
          defectCode = defect.code;
          await audit(tx, 'defect', defect.id, actorId, 'defect.reported', 0, { test_execution_code: execution.code, test_result_code: result.code, severity });
        }
        await tx.update(schema.testExecutionResults).set({ defect_code: defectCode }).where(eq(schema.testExecutionResults.id, result.id));
        await audit(tx, 'test_execution', execution.id, actorId, 'test_execution.defect_linked', 0, { result_code: result.code, defect_code: defectCode });
        return executionDetail(tx, execution, projectCode, executor);
      });
      return { ok: true, data };
    } catch (error) { return fail(error); }
  }
  return {
    listCases: (cmd: Filter): Promise<TaskResult<TestCaseSummary[]>> => cases.list(cmd),
    getCase: (code: string, principalCode: string): Promise<TaskResult<TestCaseDetail>> => cases.get(code, principalCode),
    createCase: (cmd: Scope & { input: TestCaseInput }): Promise<TaskResult<TestCaseDetail>> => cases.create(cmd),
    reviseCase: (cmd: { code: string; principalCode: string; input: TestCaseRevisionInput }): Promise<TaskResult<TestCaseDetail>> => cases.revise(cmd),
    async listAssets(cmd: Filter): Promise<TaskResult<TestAssetSummary[]>> { const result = await assets.list(cmd); return result.ok ? { ok: true, data: result.data.map(withoutTestFileBytes) } : result; },
    getAsset: (code: string, principalCode: string): Promise<TaskResult<TestAssetDetail>> => assets.get(code, principalCode),
    createAsset: (cmd: Scope & { input: TestAssetInput }): Promise<TaskResult<TestAssetDetail>> => assets.create(cmd),
    reviseAsset: (cmd: { code: string; principalCode: string; input: TestAssetRevisionInput }): Promise<TaskResult<TestAssetDetail>> => assets.revise(cmd),
    listExecutions, getExecution, listDefectTestResults, createExecution, linkResultDefect,
  };
}
export type TestingUseCases = ReturnType<typeof createTestingUseCases>;
