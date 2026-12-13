import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement, useState } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createSsrServer } from './ssr-server.mjs';

let vite;

before(async () => {
  vite = await createSsrServer();
});

after(async () => {
  await vite?.close();
});

test('旧执行证据文档链接定位原测试资产，可复用指南仍在文档库阅读', async () => {
  const { testingEvidencePath } = await vite.ssrLoadModule('/src/ProjectDocumentsWorkbench.tsx');
  const doc = { source_kind: 'testing', document_code: 'ASSET-A', project_code: 'PROJECT-A',
    testing_asset: { code: 'ASSET-A', project_code: 'PROJECT-A', purpose: 'data' } };
  for (const purpose of ['data', 'script', 'report']) {
    assert.equal(testingEvidencePath({ ...doc, testing_asset: { ...doc.testing_asset, purpose } }),
      '/projects/PROJECT-A/testing?tab=assets&item=ASSET-A');
  }
  for (const purpose of ['guide', 'environment']) {
    assert.equal(testingEvidencePath({ ...doc, testing_asset: { ...doc.testing_asset, purpose } }), null);
  }
  assert.equal(testingEvidencePath({ ...doc, testing_asset: { ...doc.testing_asset, project_code: 'OTHER' } }), null);
  assert.equal(testingEvidencePath({ ...doc, source_kind: 'project' }), null);
  assert.equal(testingEvidencePath(), null);
});

test('导航命名：文档库与跨人交接具有独立入口', async () => {
  const { PROJECT_VIEWS } = await vite.ssrLoadModule('/src/App.tsx');
  const labels = Object.fromEntries(PROJECT_VIEWS.map((item) => [item.id, item.label]));

  assert.deepEqual(PROJECT_VIEWS.map((item) => item.id), ['overview', 'documents', 'understanding', 'plan', 'requirements', 'design', 'board', 'testing', 'defects', 'handovers']);
  assert.equal(labels.overview, '项目');
  assert.equal(labels.baselines, undefined);
  assert.ok(PROJECT_VIEWS.every((item) => item.label !== '项目理解'));
  assert.equal(labels.design, '设计');
  assert.equal(labels.plan, '计划');
  assert.equal(labels.board, '任务');
  assert.equal(labels.documents, '文档');
  assert.equal(labels.understanding, '规格');
  assert.equal(labels.handovers, '交接');
  assert.equal(labels.testing, '测试');
  assert.equal(labels.orchestration, undefined);
  assert.equal(labels.acceptance, undefined);
});

test('时间轴推导：优先读取 canonical date 字段并在空日期时回退到当前季度', async () => {
  const { deriveTimelineRange } = await vite.ssrLoadModule('/src/projectPlanTimeline.ts');

  const scheduled = deriveTimelineRange(
    [{ code: 'PHASE-1', project_code: 'PROJECT-A', name: '阶段', summary: null, status: 'planned', order: 1, start_at: '2026-08-10', end_at: '2026-09-20' }],
    [{ code: 'MILESTONE-1', project_code: 'PROJECT-A', phase_code: 'PHASE-1', phase_name: '阶段', name: '里程碑', summary: null, status: 'planned', order: 1, start_at: '2026-08-17', target_at: '2026-09-03' }],
    new Date('2026-08-17T00:00:00Z'),
  );

  assert.equal(scheduled.startKey, '2026-08-03');
  assert.equal(scheduled.endKey, '2026-09-27');
  assert.ok(scheduled.monthBands.length >= 2);

  const fallback = deriveTimelineRange([], [], new Date('2026-08-17T00:00:00Z'));
  assert.equal(fallback.startKey, '2026-06-24');
  assert.equal(fallback.endKey, '2026-10-07');
});

test('开源甘特数据：阶段、里程碑与 Feature 形成同一棵树，未排期项保持未排期', async () => {
  const { buildPlanGanttTasks, decodeGanttDomTaskId, parseGanttTaskId } = await vite.ssrLoadModule('/src/projectPlanGantt.ts');
  const phases = [
    { code: 'PHASE-1', project_code: 'PROJECT-A', name: 'MVP', summary: null, status: 'active', order: 1, start_at: '2026-08-10', end_at: '2026-09-15' },
    { code: 'PHASE-2', project_code: 'PROJECT-A', name: '后续', summary: null, status: 'planned', order: 2, start_at: null, end_at: null },
  ];
  const milestones = [
    { code: 'MILESTONE-1', project_code: 'PROJECT-A', phase_code: 'PHASE-1', phase_name: 'MVP', name: '首个里程碑', summary: null, status: 'active', order: 1, start_at: '2026-08-17', target_at: '2026-08-31' },
    { code: 'MILESTONE-2', project_code: 'PROJECT-A', phase_code: 'PHASE-2', phase_name: '后续', name: '待排期里程碑', summary: null, status: 'planned', order: 1, start_at: null, target_at: null },
  ];
  const features = [
    { code: 'FEATURE-1', project_code: 'PROJECT-A', title: '甘特重构', goal: '更清晰', status: 'active', milestone_code: 'MILESTONE-1', milestone_name: '首个里程碑', start_at: '2026-08-19', end_at: '2026-08-24' },
  ];

  const tasks = buildPlanGanttTasks(phases, milestones, features);
  assert.deepEqual(tasks.map((item) => item.id), [
    'phase:PHASE-1',
    'milestone:MILESTONE-1',
    'feature:FEATURE-1',
    'phase:PHASE-2',
    'milestone:MILESTONE-2',
  ]);
  assert.equal(tasks[1].parent, 'phase:PHASE-1');
  assert.equal(tasks[2].parent, 'milestone:MILESTONE-1');
  assert.equal(tasks[2].scheduleLabel, '8/19 - 8/24');
  assert.equal(tasks[4].unscheduled, true);
  assert.deepEqual(parseGanttTaskId(tasks[2].id), { kind: 'feature', code: 'FEATURE-1' });
  assert.equal(decodeGanttDomTaskId(':phase:PHASE-1'), 'phase:PHASE-1', 'SVAR 为字符串 DOM id 添加的冒号前缀应被移除');
  assert.equal(decodeGanttDomTaskId('milestone:MILESTONE-1'), 'milestone:MILESTONE-1');

  const filtered = buildPlanGanttTasks(phases, milestones, features, { search: '甘特重构' });
  assert.deepEqual(filtered.map((item) => item.id), ['phase:PHASE-1', 'milestone:MILESTONE-1', 'feature:FEATURE-1']);
});

test('阶段与里程碑 API：兼容 goal/sort_order 与 canonical date 字段，并命中真实更新路由', async () => {
  const api = await vite.ssrLoadModule('/src/api.ts');
  const originalFetch = globalThis.fetch;
  const calls = [];

  globalThis.fetch = async (path, init = {}) => {
    const url = String(path);
    calls.push({ url, init });
    if (url === '/api/projects/PROJECT-A/phases' && !init.method) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            ok: true,
            data: [{ phase_code: 'PHASE-1', project_code: 'PROJECT-A', name: '阶段', goal: '阶段摘要', sort_order: 7, start_date: '2026-08-11', end_date: '2026-08-29' }],
          };
        },
      };
    }
    if (url === '/api/projects/PROJECT-A/milestones' && !init.method) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            ok: true,
            data: [{ milestone_code: 'MILESTONE-1', project_code: 'PROJECT-A', phase_code: 'PHASE-1', phase_name: '阶段', name: '里程碑', goal: '里程碑摘要', sort_order: 9, start_date: '2026-08-17', target_date: '2026-08-26' }],
          };
        },
      };
    }
    if (url === '/api/projects/PROJECT-A/phases' && init.method === 'POST') {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            ok: true,
            data: { phase_code: 'PHASE-2', project_code: 'PROJECT-A', name: '新阶段', goal: '新的阶段摘要', sort_order: 3, start_date: '2026-09-01', end_date: '2026-09-20', status: 'planned' },
          };
        },
      };
    }
    if (url === '/api/phases/PHASE-2' && init.method === 'PATCH') {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            ok: true,
            data: { phase_code: 'PHASE-2', project_code: 'PROJECT-A', name: '新阶段', goal: '更新后摘要', sort_order: 5, start_date: '2026-09-03', end_date: '2026-09-24', status: 'active' },
          };
        },
      };
    }
    if (url === '/api/projects/PROJECT-A/milestones' && init.method === 'POST') {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            ok: true,
            data: { milestone_code: 'MILESTONE-2', project_code: 'PROJECT-A', phase_code: 'PHASE-2', phase_name: '新阶段', name: '新里程碑', goal: '新的里程碑摘要', sort_order: 4, start_date: '2026-09-10', target_date: '2026-09-22', status: 'planned' },
          };
        },
      };
    }
    if (url === '/api/milestones/MILESTONE-2' && init.method === 'PATCH') {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            ok: true,
            data: { milestone_code: 'MILESTONE-2', project_code: 'PROJECT-A', phase_code: 'PHASE-2', phase_name: '新阶段', name: '新里程碑', goal: '更新后里程碑摘要', sort_order: 6, start_date: '2026-09-12', target_date: '2026-09-25', status: 'active' },
          };
        },
      };
    }
    throw new Error(`unexpected fetch ${init.method ?? 'GET'} ${url}`);
  };

  try {
    const phases = await api.listProjectPhases('PROJECT-A');
    const milestones = await api.listProjectMilestones('PROJECT-A');
    const createdPhase = await api.createProjectPhase('PROJECT-A', { name: '新阶段', summary: '新的阶段摘要', order: 3, start_at: '2026-09-01', end_at: '2026-09-20', status: 'planned' });
    const updatedPhase = await api.updateProjectPhase('PROJECT-A', 'PHASE-2', { summary: '更新后摘要', order: 5, start_at: '2026-09-03', end_at: '2026-09-24', status: 'active' });
    const createdMilestone = await api.createProjectMilestone('PROJECT-A', { name: '新里程碑', summary: '新的里程碑摘要', phase_code: 'PHASE-2', phase_name: '新阶段', order: 4, start_at: '2026-09-10', target_at: '2026-09-22', status: 'planned' });
    const updatedMilestone = await api.updateProjectMilestone('PROJECT-A', 'MILESTONE-2', { summary: '更新后里程碑摘要', order: 6, start_at: '2026-09-12', target_at: '2026-09-25', status: 'active' });

    assert.deepEqual(phases[0], {
      code: 'PHASE-1',
      project_code: 'PROJECT-A',
      name: '阶段',
      summary: '阶段摘要',
      status: 'planned',
      order: 7,
      start_at: '2026-08-11',
      end_at: '2026-08-29',
    });
    assert.deepEqual(milestones[0], {
      code: 'MILESTONE-1',
      project_code: 'PROJECT-A',
      phase_code: 'PHASE-1',
      phase_name: '阶段',
      name: '里程碑',
      summary: '里程碑摘要',
      status: 'planned',
      order: 9,
      start_at: '2026-08-17',
      target_at: '2026-08-26',
    });
    assert.equal(createdPhase.summary, '新的阶段摘要');
    assert.equal(updatedPhase.order, 5);
    assert.equal(createdMilestone.start_at, '2026-09-10');
    assert.equal(updatedMilestone.target_at, '2026-09-25');

    const createPhaseRequest = calls.find((entry) => entry.url === '/api/projects/PROJECT-A/phases' && entry.init.method === 'POST');
    const updatePhaseRequest = calls.find((entry) => entry.url === '/api/phases/PHASE-2' && entry.init.method === 'PATCH');
    const createMilestoneRequest = calls.find((entry) => entry.url === '/api/projects/PROJECT-A/milestones' && entry.init.method === 'POST');
    const updateMilestoneRequest = calls.find((entry) => entry.url === '/api/milestones/MILESTONE-2' && entry.init.method === 'PATCH');

    assert.deepEqual(JSON.parse(createPhaseRequest.init.body), {
      project_code: 'PROJECT-A',
      name: '新阶段',
      goal: '新的阶段摘要',
      sort_order: 3,
      status: 'planned',
      start_date: '2026-09-01',
      end_date: '2026-09-20',
    });
    assert.deepEqual(JSON.parse(updatePhaseRequest.init.body), {
      goal: '更新后摘要',
      sort_order: 5,
      status: 'active',
      start_date: '2026-09-03',
      end_date: '2026-09-24',
    });
    assert.deepEqual(JSON.parse(createMilestoneRequest.init.body), {
      project_code: 'PROJECT-A',
      name: '新里程碑',
      goal: '新的里程碑摘要',
      phase_code: 'PHASE-2',
      phase_name: '新阶段',
      sort_order: 4,
      status: 'planned',
      start_date: '2026-09-10',
      target_date: '2026-09-22',
    });
    assert.deepEqual(JSON.parse(updateMilestoneRequest.init.body), {
      goal: '更新后里程碑摘要',
      sort_order: 6,
      status: 'active',
      start_date: '2026-09-12',
      target_date: '2026-09-25',
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('计划页：首屏收敛为单一开源甘特工作区，待规划项进入抽屉入口', async () => {
  const { ProjectPlanWorkbench } = await vite.ssrLoadModule('/src/ProjectPlanWorkbench.tsx');
  const { ProjectDisplayNamesProvider } = await vite.ssrLoadModule('/src/ProjectDisplayNames.tsx');
  const projectCode = 'PROJECT-A';
  const client = new QueryClient();
  client.setQueryData(['project', projectCode], { code: projectCode, role: 'owner', status: 'active', name: '协作平台' });
  client.setQueryData(['project-phases', projectCode], [
    { code: 'PHASE-1', project_code: projectCode, name: 'MVP 协作模型完善', summary: '本轮交付聚焦计划结构。', status: 'active', order: 1, start_at: '2026-08-10', end_at: '2026-09-15' },
    { code: 'PHASE-2', project_code: projectCode, name: '下一阶段', summary: null, status: 'archived', order: 2, start_at: null, end_at: null },
  ]);
  client.setQueryData(['project-milestones', projectCode], [
    { code: 'MILESTONE-1', project_code: projectCode, phase_code: 'PHASE-1', phase_name: 'MVP 协作模型完善', name: '需求结构与 Agent 执行上下文可用', summary: '支持上下文共享。', status: 'active', order: 1, start_at: '2026-08-15', target_at: '2026-08-28' },
    { code: 'MILESTONE-2', project_code: projectCode, phase_code: 'PHASE-2', phase_name: '下一阶段', name: '后续联调', summary: null, status: 'at_risk', order: 2, start_at: null, target_at: null },
  ]);
  client.setQueryData(['features', projectCode], [
    { code: 'FEATURE-1', project_code: projectCode, title: '项目功能结构与 Agent 执行上下文', goal: '提供完整上下文', status: 'draft', module_code: 'MODULE-1', module_name: '项目规划与需求结构', milestone_code: 'MILESTONE-1', milestone_name: '需求结构与 Agent 执行上下文可用', start_at: '2026-08-18', end_at: '2026-08-25' },
    { code: 'FEATURE-2', project_code: projectCode, title: '交接文档语义重构', goal: '区分需求与交接', status: 'draft', module_code: 'MODULE-2', module_name: '文档协作', milestone_code: null, milestone_name: null, start_at: null, end_at: null },
  ]);

  const html = renderToStaticMarkup(createElement(QueryClientProvider, { client },
    createElement(ProjectDisplayNamesProvider, { projectCode },
      createElement(ProjectPlanWorkbench, { projectCode }),
    ),
  ));

  assert.match(html, /<h1 class="ui-page-title">协作平台 · 计划/);
  assert.match(html, /ui-page-description/);
  assert.doesNotMatch(html, /PROJECT ROADMAP|>Feature<|或 Feature/);
  assert.match(html, /交付路线图/);
  assert.match(html, /aria-label="项目路线图"/);
  assert.match(html, /data-scale="week"/);
  assert.match(html, /计划结构/);
  assert.match(html, /时间尺度/);
  assert.match(html, /待规划/);
  assert.match(html, /双击阶段、里程碑或功能行可编辑/);
  assert.match(html, />功能</);
  assert.doesNotMatch(html, /里程碑窗口内独立排期/);
  assert.match(html, /下一阶段/, '默认应展示全部阶段而不是自动聚焦第一阶段');
  assert.doesNotMatch(html, /已选择阶段|已选择里程碑|已选择Feature/, '选择提示栏不应继续占用甘特图上方空间');
  assert.doesNotMatch(html, /阶段聚焦|排期范围|待规划功能<\/h2>/, '主页面不再堆叠阶段卡片和待规划大区');
  assert.doesNotMatch(html, /项目计划/);
  for (const role of ['member', 'viewer', 'admin']) {
    client.setQueryData(['project', projectCode], { code: projectCode, role, status: 'active' });
    const rendered = renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(ProjectDisplayNamesProvider, { projectCode }, createElement(ProjectPlanWorkbench, { projectCode }))));
    if (role === 'admin') assert.match(rendered, /新建阶段/);
    else assert.doesNotMatch(rendered, /新建阶段|新建里程碑|双击阶段、里程碑或功能行可编辑/);
    assert.match(rendered, /交付路线图/);
  }
  client.clear();
});

test('周视图的月份标记与周日期使用同一列宽基准', async () => {
  const { ganttScales } = await vite.ssrLoadModule('/src/ProjectPlanWorkbench.tsx');
  const scales = ganttScales('week', new Date('2026-07-25T00:00:00'));

  assert.deepEqual(scales.map((scale) => scale.unit), ['week', 'week']);
  assert.equal(scales[0].format(new Date('2026-07-19T00:00:00')), '2026年7月');
  assert.equal(scales[0].format(new Date('2026-07-26T00:00:00')), '');
  assert.equal(scales[0].format(new Date('2026-08-02T00:00:00')), '2026年8月');
  assert.equal(scales[1].format(new Date('2026-08-02T00:00:00')), '8/2');
});

test('交接页：多级文件夹组织接口等多份文档，并提供版本历史', async () => {
  const { ProjectDocumentsWorkbench } = await vite.ssrLoadModule('/src/ProjectDocumentsWorkbench.tsx');
  const { ProjectDisplayNamesProvider } = await vite.ssrLoadModule('/src/ProjectDisplayNames.tsx');
  const projectCode = 'PROJECT-A';
  const client = new QueryClient();
  client.setQueryData(['project', projectCode], { code: projectCode, role: 'owner', status: 'active', name: '协作平台' });
  client.setQueryData(['handoff-library', projectCode, ''], {
    project_code: projectCode,
    can_create: true,
    folders: [
      { folder_code: 'FOLDER-1', parent_folder_code: null, name: '接口与联调', sort_order: 0, status: 'active', can_edit: true, created_at: 't0', updated_at: 't0' },
      { folder_code: 'FOLDER-2', parent_folder_code: 'FOLDER-1', name: '前后端对接', sort_order: 0, status: 'active', can_edit: true, created_at: 't0', updated_at: 't0' },
    ],
    documents: [{ document_code: 'DOC-A', folder_code: 'FOLDER-2', folder_name: '前后端对接', kind: 'api', title: '登录接口协议', summary: '说明前后端联调方式。', current_revision: 2, status: 'active', updated_by_user_code: 'USER-A', updated_at: '2026-08-17T06:00:00.000Z', can_edit: true }],
  });
  client.setQueryData(['handoff-document', 'DOC-A'], {
    document_code: 'DOC-A', project_code: projectCode, folder_code: 'FOLDER-2', folder_name: '前后端对接', kind: 'api', title: '登录接口协议', summary: '说明前后端联调方式。', content: '# 登录接口\n\n## 请求\n\nPOST /auth/login', current_revision: 2, status: 'active', updated_by_user_code: 'USER-A', updated_at: '2026-08-17T06:00:00.000Z', can_edit: true, outline: [],
    revisions: [{ revision_code: 'REV-2', revision: 2, title: '登录接口协议', summary: '说明前后端联调方式。', content: '# 登录接口', change_summary: '补充错误码', created_by_user_code: 'USER-A', created_at: '2026-08-17T06:00:00.000Z' }],
  });

  const html = renderToStaticMarkup(createElement(QueryClientProvider, { client },
    createElement(ProjectDisplayNamesProvider, { projectCode },
      createElement(ProjectDocumentsWorkbench, { projectCode }),
    ),
  ));

  assert.match(html, /协作平台 · 文档/);
  assert.match(html, /文档库/);
  assert.match(html, /接口与联调/);
  assert.match(html, /前后端对接/);
  assert.match(html, /aria-expanded="true"/);
  assert.match(html, /收起文件夹/);
  assert.match(html, /登录接口协议/);
  assert.match(html, />api<\/span>/);
  assert.match(html, /版本记录/);
  assert.match(html, /新建文件夹/);
  assert.match(html, /新建文档/);
  assert.doesNotMatch(html, /完整项目文档|完整正文会成为 Web 与 CLI 共用的项目上下文/);
});

test('项目首页进入文档库时展示指定文档，而非列表首篇', async () => {
  const { ProjectDocumentsWorkbench } = await vite.ssrLoadModule('/src/ProjectDocumentsWorkbench.tsx');
  const { ProjectDisplayNamesProvider } = await vite.ssrLoadModule('/src/ProjectDisplayNames.tsx');
  const projectCode = 'PROJECT-HOME';
  const client = new QueryClient();
  const docs = ['FIRST', 'STANDARDS'].map((code) => ({
    document_code: code, project_code: projectCode, folder_code: null, kind: 'general',
    title: code, summary: '', content: code === 'STANDARDS' ? '项目规范专属正文' : '首篇普通文档正文',
    current_revision: 1, status: 'active', updated_at: '2026-10-15T00:00:00Z',
    can_edit: false, revisions: [], outline: [],
  }));
  client.setQueryData(['project', projectCode], { code: projectCode, role: 'owner', status: 'active', name: '首页测试' });
  client.setQueryData(['handoff-library', projectCode, ''], { project_code: projectCode, can_create: false, folders: [], documents: docs });
  for (const doc of docs) client.setQueryData(['handoff-document', doc.document_code], doc);
  const html = renderToStaticMarkup(createElement(QueryClientProvider, { client },
    createElement(ProjectDisplayNamesProvider, { projectCode },
      createElement(ProjectDocumentsWorkbench, { projectCode, documentCode: 'STANDARDS' }),
    ),
  ));
  assert.match(html, /项目规范专属正文/);
  assert.doesNotMatch(html, /首篇普通文档正文/);
  client.setQueryData(['handoff-document', 'STANDARDS'], { ...docs[1], project_code: 'ANOTHER-PROJECT' });
  const mismatched = renderToStaticMarkup(createElement(QueryClientProvider, { client },
    createElement(ProjectDisplayNamesProvider, { projectCode },
      createElement(ProjectDocumentsWorkbench, { projectCode, documentCode: 'STANDARDS' }),
    ),
  ));
  assert.match(mismatched, /该文档不属于当前项目/);
  assert.doesNotMatch(mismatched, /项目规范专属正文/);
});

test('任务详情：资料引用明确标注项目文档', async () => {
  const { TaskDetail } = await vite.ssrLoadModule('/src/TaskDetail.tsx');
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(['task-handovers', 'TASK-A'], []);
  const html = renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(TaskDetail, {
    task: {
      code: 'TASK-A',
      project_code: 'PROJECT-A',
      feature_code: 'FEATURE-A',
      brief: 'brief',
      title: '交接文案校验',
      profile: 'builder',
      source: 'requirement',
      status: 'assigned',
      assignee_code: null,
      acceptance: [],
      base_snapshot: 1,
      project_document_code: 'DOC-A',
      requirement_code: null,
      requirement_document_code: null,
      requirement_title: null,
      requirement_body: null,
      requirement_acceptance_criteria: [],
      requirement_open_questions: [],
      defect_code: null,
      derived_view: 'draft',
      assignee_principal_code: null,
      validation_seams: [],
      scope: null,
      runs: [],
      evidences: [],
      artifacts: [],
      evidence_count: 0,
      artifact_count: 0,
    },
    events: [],
    stale: false,
  })));

  assert.match(html, /项目文档/);
  assert.doesNotMatch(html, /交接文档/);
});

test('待规划列表打开功能排期，保留功能编码和里程碑日期窗口', async () => {
  const { ProjectPlanWorkbench } = await vite.ssrLoadModule('/src/ProjectPlanWorkbench.tsx');
  const projectCode = 'PROJECT-P';
  const client = new QueryClient();
  const milestone = { code: 'M-93', project_code: projectCode, name: 'Pilot', status: 'active', start_at: '2026-10-01', target_at: '2026-10-31' };
  const feature = { code: 'F-913', title: 'Pilot billing', project_code: projectCode, status: 'active', milestone_code: milestone.code };
  client.setQueryData(['project', projectCode], { code: projectCode, role: 'admin', status: 'active' });
  client.setQueryData(['project-phases', projectCode], []);
  client.setQueryData(['project-milestones', projectCode], [milestone]);
  client.setQueryData(['features', projectCode], [feature]);
  function elements(node) {
    if (Array.isArray(node)) return node.flatMap(elements);
    return node?.props ? [node, ...elements(node.props.children)] : [];
  }
  let scheduleEditor;
  function open(assign) {
    let step = 0;
    function OpenPlanner() {
      const tree = ProjectPlanWorkbench({ projectCode });
      const nodes = elements(tree);
      if (step === 0) {
        step++;
        nodes.find(node => node.type === 'button' && Array.isArray(node.props.children) && node.props.children.some(text => typeof text === 'string' && /待规划|Unplanned|Unscheduled/.test(text))).props.onClick();
      } else if (assign && step === 1) {
        step++;
        const drawer = nodes.find(node => node.props.onAssign);
        drawer.props.onAssign(drawer.props.features[0]);
      } else if (assign) {
        scheduleEditor = nodes.find(node => node.props.onSubmit && node.props.feature?.code === feature.code);
      }
      return tree;
    }
    return renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(OpenPlanner))).split('role="dialog"').at(-1);
  }
  try {
    const backlog = open(false);
    assert.match(backlog, /待规划功能/);
    assert.doesNotMatch(backlog, /PLAN INBOX|Feature/);
    assert.match(backlog, /Pilot billing/);
    const schedule = open(true);
    assert.match(schedule, /Pilot billing/);
    assert.match(schedule, /F-913/);
    assert.match(schedule, /<option value="M-93" selected="">Pilot · M-93/);
    assert.equal(schedule.match(/min="2026-10-01" max="2026-10-31"/g)?.length, 2);
    assert.match(schedule, /保存排期/);
    assert.match(schedule, /<form id="[^"]+"/);
    assert.doesNotMatch(schedule, /Feature/);

    const states = [];
    let submitted;
    function SetDates() {
      const dialog = scheduleEditor.type({ ...scheduleEditor.props, onSubmit: input => { submitted = input; } });
      const [start, end] = elements(dialog).filter(node => node.type === 'input' && node.props.type === 'date');
      states.push([dialog.props.dirty, dialog.props.submitDisabled]);
      if (states.length === 1) start.props.onChange({ target: { value: '2026-10-10' } });
      if (states.length === 2) end.props.onChange({ target: { value: '2026-10-15' } });
      if (states.length === 3) dialog.props.onSubmit();
      return null;
    }
    renderToStaticMarkup(createElement(SetDates));
    assert.deepEqual(states, [[false, false], [true, true], [true, false]], '预选里程碑不算修改，单侧日期禁止保存');
    assert.deepEqual(submitted, {
      milestone_code: 'M-93', milestone_name: 'Pilot', start_date: '2026-10-10', end_date: '2026-10-15',
    });

    const { setLocale } = await vite.ssrLoadModule('/src/i18n.ts');
    try {
      await setLocale('en-US', false);
      assert.doesNotMatch(open(false), /[\u4e00-\u9fff]/);
      assert.doesNotMatch(open(true), /[\u4e00-\u9fff]/);
    } finally { await setLocale('zh-CN', false); }
  } finally {
    client.clear();
  }
});

const planNodes = node => Array.isArray(node) ? node.flatMap(planNodes) : node?.props ? [node, ...planNodes(node.props.children)] : [];

async function planFixture({ role = 'owner', phases = [], milestones = [], features = [], steps = [] } = {}) {
  const { ProjectPlanWorkbench } = await vite.ssrLoadModule('/src/ProjectPlanWorkbench.tsx');
  const projectCode = 'P';
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(['project', projectCode], { code: projectCode, role, status: 'active' });
  client.setQueryData(['project-phases', projectCode], phases);
  client.setQueryData(['project-milestones', projectCode], milestones);
  client.setQueryData(['features', projectCode], features);
  let index = 0;
  function Probe() {
    const tree = ProjectPlanWorkbench({ projectCode });
    if (steps[index]) steps[index++](planNodes(tree));
    return tree;
  }
  try {
    const html = renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Probe)));
    assert.equal(index, steps.length);
    return html;
  } finally { client.clear(); }
}

const buildable = { code: 'FX', project_code: 'P', title: 'Warehouse', status: 'active' };
const planningPhase = { code: 'PH', project_code: 'P', name: 'Launch', status: 'active', start_at: null, end_at: null };
const pilot = { code: 'M', project_code: 'P', phase_code: 'PH', name: 'Trial', status: 'planned', start_at: '2026-12-11', target_at: '2026-12-25' };

test('空计划从阶段开始，按角色显示待排工作，无空筛选、虚构日期或未指定阶段的保存入口', async () => {
  const { setLocale, t } = await vite.ssrLoadModule('/src/i18n.ts');
  try {
    for (const locale of ['zh-CN', 'en-US']) {
      setLocale(locale, false);
      for (const role of ['admin', 'owner', 'viewer', 'member']) {
        const html = await planFixture({ role, features: [buildable, { ...buildable, code: 'Old', title: 'Archived item', status: 'archived' }] });
        assert.ok(html.includes(t('还没有交付计划')));
        assert.match(html, /Warehouse/);
        assert.doesNotMatch(html, /Archived item|data-scale=|<select|<input/);
        assert.ok(!html.includes(t('没有匹配的计划项')));
        const manage = role === 'admin' || role === 'owner';
        assert.ok(!html.includes(t('新建里程碑')));
        assert.equal(html.split(t('新建阶段')).length, manage ? 2 : 1);
        if (!manage) assert.match(html, /href="\/projects\/P\/board"/);
        if (locale === 'en-US') assert.doesNotMatch(html, /[\u4e00-\u9fff]/);
      }
    }
  } finally { setLocale('zh-CN', false); }
});

test('已有阶段、里程碑或功能均可接着做；筛选未命中后原位恢复', async () => {
  const phases = [planningPhase];
  const features = [buildable];
  const milestones = [pilot];
  const phaseOnly = await planFixture({ phases, features });
  assert.match(phaseOnly, /为阶段添加里程碑/);
  const dateless = await planFixture({ phases, features, milestones: [{ ...pilot, start_at: null, target_at: null }] });
  assert.match(dateless, /设置里程碑日期/);
  assert.doesNotMatch(dateless, /使用里程碑日期/);
  const noFeatures = await planFixture({ phases, milestones });
  assert.match(noFeatures, /前往功能模块/);
  const search = nodes => nodes.find(item => item.props['aria-label'] === '搜索计划项').props.onChange({ target: { value: 'Nothing' } });
  const filtered = await planFixture({ phases, milestones, features, steps: [search] });
  assert.match(filtered, /没有匹配的计划项/);
  const restored = await planFixture({ phases, milestones, features, steps: [search,
    nodes => nodes.find(node => node.type === 'button' && node.props.children === '清除筛选').props.onClick(),
  ] });
  assert.doesNotMatch(restored, /没有匹配的计划项/);
  assert.match(restored, /Launch/);
});

test('计划的列表视图支持键盘打开编辑，成员只读，窄屏优先列表', async () => {
  const current = { ...buildable, milestone_code: pilot.code, start_at: pilot.start_at, end_at: pilot.target_at };
  const data = { phases: [planningPhase], milestones: [pilot], features: [current] };
  const choose = nodes => nodes.find(node => node.type === 'button' && node.props.children === '列表').props.onClick();
  const html = await planFixture({ ...data, steps: [choose] });
  assert.doesNotMatch(html, /data-scale=|双击阶段/);
  for (const name of ['Launch','Trial','Warehouse']) assert.ok(html.includes(name));
  assert.match(html, /aria-label="编辑里程碑：Trial"/);
  assert.match(html, /href="\/projects\/P\/board\?feature=FX"/);
  assert.match(html, /按里程碑推算/);
  const filtered = await planFixture({ ...data, milestones: [...data.milestones, { ...pilot, code: 'M2', name: 'Later', target_at: '2026-12-31' }],
    steps: [choose, nodes => nodes.find(item => item.props['aria-label'] === '搜索计划项').props.onChange({ target: { value: 'Trial' } })],
  });
  assert.match(filtered, /12\/11 - 12\/31/, '筛选时父阶段日期仍应按完整里程碑集合推算');
  const readonly = await planFixture({ ...data, role: 'viewer', steps: [choose] });
  assert.doesNotMatch(readonly, /编辑里程碑|编辑阶段|安排功能排期|双击/);
  const original = globalThis.window;
  try {
    globalThis.window = { matchMedia: () => ({ matches: true }) };
    const compact = await planFixture(data);
    assert.match(compact, /aria-label="编辑阶段：Launch"/);
    assert.doesNotMatch(compact, /data-scale=|双击阶段/);
  } finally {
    if (original) globalThis.window = original;
    else delete globalThis.window;
  }
});

test('待排功能只选中唯一可用的里程碑，可按里程碑日期排期，拒绝越界和反向日期', async () => {
  const open = nodes => nodes.find(item => item.type === 'button' && Array.isArray(item.props.children) && item.props.children.includes('待规划')).props.onClick();
  const assign = nodes => nodes.find(item => item.props.onAssign).props.onAssign(buildable);
  let editor;
  await planFixture({ features: [buildable], milestones: [pilot], steps: [open, assign,
    nodes => { editor = nodes.find(item => item.props.feature && item.props.onSubmit); },
  ] });
  const states = [];
  const changes = [];
  function FillDates() {
    const form = editor.type({ ...editor.props, onSubmit: input => changes.push(input) });
    const elements = planNodes(form);
    const [start, end] = elements.filter(item => item.type === 'input' && item.props.type === 'date');
    const select = elements.find(item => item.type === 'select');
    assert.equal(select.props.value, pilot.code);
    states.push([start.props.value, end.props.value, form.props.submitDisabled]);
    if (states.length > 1) form.props.onSubmit();
    if (states.length === 1) elements.find(item => item.props.children === '使用里程碑日期').props.onClick();
    if (states.length === 2) end.props.onChange({ target: { value: '2027-01-01' } });
    if (states.length === 3) end.props.onChange({ target: { value: '2026-12-01' } });
    return null;
  }
  renderToStaticMarkup(createElement(FillDates));
  assert.deepEqual(states, [
    ['', '', false],
    [pilot.start_at, pilot.target_at, false],
    [pilot.start_at, '2027-01-01', true],
    [pilot.start_at, '2026-12-01', true],
  ]);
  assert.deepEqual(changes, [{ milestone_code: pilot.code, milestone_name: pilot.name, start_date: pilot.start_at, end_date: pilot.target_at }]);
  const multiple = await planFixture({ features: [buildable], milestones: [pilot, { ...pilot, code: 'M2' }], steps: [open, assign] });
  assert.match(multiple, /<option value="" selected="">选择里程碑/);
  assert.doesNotMatch(multiple, /取消规划/);
});

test('新增阶段可直接继续；创建里程碑须选择真实阶段，不能提交空编码', async () => {
  const create = (text) => (nodes) => nodes.find(node => node.type === 'button' && node.props.children?.includes?.(text)).props.onClick();
  const first = await planFixture({ steps: [nodes => nodes.find(node => node.props.onPhase).props.onPhase()] });
  assert.match(first, /创建阶段并继续/);
  assert.match(first, /接着为这个阶段添加里程碑/);
  const selected = await planFixture({ phases: [planningPhase], steps: [create('新建里程碑')] });
  assert.match(selected, /<option value="PH" selected="">Launch/);
  assert.doesNotMatch(selected, /暂不归属|阶段可选/);
  assert.doesNotMatch(selected.split('role="dialog"').at(-1), /value="completed"/);
  let dialog;
  await planFixture({ phases: [planningPhase, { ...planningPhase, code: 'P2', name: 'Next' }], steps: [
    create('新建里程碑'), nodes => { dialog = nodes.find(node => node.props.phases && node.props.onSubmit); },
  ] });
  const saved = [];
  const cases = [];
  function Fill() {
    const form = dialog.type({ ...dialog.props, onSubmit: input => saved.push(input) });
    const elements = planNodes(form);
    const phase = elements.find(node => node.type === 'select' && node.props.required);
    assert.ok(phase);
    const name = elements.find(node => node.type === 'input' && node.props.required);
    cases.push([phase.props.value, form.props.submitDisabled]);
    if (cases.length === 1) name.props.onChange({ target: { value: 'Trial' } });
    if (cases.length > 1) form.props.onSubmit();
    if (cases.length === 2) phase.props.onChange({ target: { value: 'P2' } });
    return null;
  }
  renderToStaticMarkup(createElement(Fill));
  assert.deepEqual(cases, [['', true], ['', true], ['P2', false]]);
  assert.deepEqual(saved.map(row => [row.phase_code, row.phase_name]), [['P2', 'Next']]);
});

async function submitPlanEdit(id, edits) {
  const phases = [
    { ...planningPhase, order: 8, summary: 'Launch summary', start_at: '2026-12-01', end_at: '2026-12-31' },
    { ...planningPhase, code: 'P2', name: 'Next' },
  ];
  const milestones = [{ ...pilot, phase_name: 'Previous label', order: 3, summary: null }];
  let dialog;
  await planFixture({ phases, milestones, steps: [
    nodes => nodes.find(node => node.props.children === '列表').props.onClick(),
    nodes => nodes.find(node => node.props.onEdit).props.onEdit(id),
    nodes => { dialog = nodes.find(node => node.props.state?.mode === 'edit'); },
  ] });
  const calls = [];
  const disabled = [];
  let step = 0;
  function Edit() {
    const form = dialog.type(dialog.props);
    disabled.push(form.props.submitDisabled);
    const change = edits[step++];
    if (change) {
      for (const [label, value] of Object.entries(change)) {
        const field = planNodes(form).find(node => node.props.label === label);
        field.props.children.props.onChange({ target: { value } });
      }
    } else if (!form.props.submitDisabled) {
      form.props.onSubmit();
    }
    return null;
  }
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push([init.method, String(url), JSON.parse(init.body)]);
    return { ok: true, status: 200, json: async () => ({ ok: true, data: { code: id, name: 'Saved' } }) };
  };
  try {
    renderToStaticMarkup(createElement(Edit));
    await new Promise(resolve => setImmediate(resolve));
    return { calls, disabled };
  } finally { globalThis.fetch = originalFetch; }
}

test('编辑阶段只提交用户改过的字段，显式清空摘要和日期并将排序重置为 0', async () => {
  const rename = await submitPlanEdit('phase:PH', [{ 阶段名称: '  Release  ' }]);
  assert.deepEqual(rename.calls, [['PATCH', '/api/phases/PH', { name: 'Release' }]]);
  assert.deepEqual(rename.disabled, [true, false]);
  const clear = await submitPlanEdit('phase:PH', [{ 阶段摘要: '  ', 排序: '0', 开始日期: '', 结束日期: '' }]);
  assert.deepEqual(clear.calls, [['PATCH', '/api/phases/PH', { goal: '', sort_order: 0, start_date: null, end_date: null }]]);
  const reverted = await submitPlanEdit('phase:PH', [{ 阶段名称: 'Later' }, { 阶段名称: ' Launch ' }]);
  assert.deepEqual(reverted, { calls: [], disabled: [true, false, true] });
});

test('编辑里程碑按原始编码判断阶段归属，不回写旧阶段名称、状态、日期或空摘要', async () => {
  const summary = await submitPlanEdit('milestone:M', [{ 里程碑摘要: '  Pilot  ' }]);
  assert.deepEqual(summary.calls, [['PATCH', '/api/milestones/M', { goal: 'Pilot' }]]);
  assert.deepEqual(summary.disabled, [true, false]);
  const move = await submitPlanEdit('milestone:M', [{ 所属阶段: 'P2', 排序: '', 目标日期: '', 状态: 'at_risk' }]);
  assert.deepEqual(move.calls, [['PATCH', '/api/milestones/M', { phase_code: 'P2', sort_order: 0, target_date: null, status: 'at_risk' }]]);
  const reverted = await submitPlanEdit('milestone:M', [{ 所属阶段: 'P2' }, { 所属阶段: 'PH' }]);
  assert.deepEqual(reverted, { calls: [], disabled: [true, false, true] });
});

test('计划保存失败、后台刷新再重试时，基准仍是打开表单时的内容', async () => {
  let dialog;
  const undated = { ...pilot, start_at: '', target_at: '' };
  await planFixture({ phases: [planningPhase], milestones: [undated], steps: [
    nodes => nodes.find(node => node.props.children === '列表').props.onClick(),
    nodes => nodes.find(node => node.props.onEdit).props.onEdit('milestone:M'),
    nodes => { dialog = nodes.find(node => node.props.state?.mode === 'edit'); },
  ] });
  const calls = [];
  const latest = { ...pilot, status: 'active', target_at: '2026-12-28', order: 6 };
  function Retry() {
    const [failed, setFailed] = useState(false);
    const form = dialog.type({
      ...dialog.props,
      ...(failed && { state: { mode: 'edit', milestone: latest }, error: new Error('暂时无法保存') }),
      onUpdate: change => calls.push(change),
    });
    const field = planNodes(form).find(node => node.props.label === '里程碑名称').props.children;
    if (!failed && field.props.value === pilot.name) {
      assert.equal(form.props.dirty, false, '旧数据中的空日期不构成修改');
      field.props.onChange({ target: { value: 'New trial' } });
    } else {
      assert.equal(form.props.submitDisabled, false);
      assert.equal(field.props.value, 'New trial');
      form.props.onSubmit();
      if (!failed) setFailed(true);
    }
    return form;
  }
  const html = renderToStaticMarkup(createElement(Retry));
  assert.match(html, /暂时无法保存/);
  const update = { milestoneCode: 'M', input: { name: 'New trial' } };
  assert.deepEqual(calls, [update, update]);
});

test('跨年排期在中英文都包含两个年份，同年保留简短日期', async () => {
  const { formatTimelineSpan } = await vite.ssrLoadModule('/src/projectPlanTimeline.ts');
  for (const locale of ['zh-CN', 'en-US']) {
    assert.match(formatTimelineSpan('2026-12-22', '2027-01-03', locale), /2026.*2027/);
    assert.equal(formatTimelineSpan('2026-12-01', '2026-12-28', locale), '12/1 - 12/28');
  }
});

test('从里程碑回执继续排期，只接续本项目未归属或同里程碑的待排功能', async () => {
  const { milestoneBacklog } = await vite.ssrLoadModule('/src/ProjectPlanWorkbench.tsx');
  const assigned = { ...buildable, code: 'FY', milestone_code: pilot.code };
  const other = { ...buildable, code: 'FZ', milestone_code: 'M2' };
  const features = [buildable, assigned, other, { ...buildable, project_code: 'OTHER' }];
  assert.deepEqual(milestoneBacklog(pilot, features), [buildable, assigned]);
  for (const unavailable of [undefined, { ...pilot, status: 'completed' }, { ...pilot, status: 'cancelled' },
    { ...pilot, target_at: null }, { ...pilot, start_at: null }, { ...pilot, start_at: '2027-01-11' }]) {
    assert.deepEqual(milestoneBacklog(unavailable, features), []);
  }
  let dialog;
  await planFixture({ features, phases: [planningPhase], milestones: [pilot, { ...pilot, code: 'M2' }], steps: [
    nodes => nodes.find(item => item.type === 'button' && Array.isArray(item.props.children) && item.props.children.includes('待规划')).props.onClick(),
    nodes => nodes.find(item => item.props.onAssign).props.onAssign(buildable),
    nodes => { dialog = nodes.find(item => item.props.feature && item.props.onSubmit); },
  ] });
  const render = feature => renderToStaticMarkup(createElement(dialog.type, { ...dialog.props, feature, suggestedMilestone: 'M' }));
  assert.match(render(buildable), /<option value="M" selected=""/);
  assert.match(render(other), /<option value="M2" selected=""/);
});

test('英文计划摘要按类别展示数字，单条记录使用单数', async () => {
  const { setLocale } = await vite.ssrLoadModule('/src/i18n.ts');
  try {
    await setLocale('en-US', false);
    const html = await planFixture({ phases: [planningPhase], milestones: [pilot], features: [buildable] });
    assert.match(html, /Phases<strong[^>]*>1<\/strong>/);
    assert.match(html, /Milestones<strong[^>]*>1<\/strong>/);
    assert.doesNotMatch(html, /<\/strong>(?:Phases|Milestones)/);
    const list = await planFixture({ phases: [planningPhase], milestones: [pilot], steps: [
      nodes => nodes.find(item => item.type === 'button' && item.props.children === 'List').props.onClick(),
    ] });
    assert.match(list, />Phase<\/span>/);
    assert.match(list, />Milestone<\/span>/);
  } finally { await setLocale('zh-CN', false); }
});
