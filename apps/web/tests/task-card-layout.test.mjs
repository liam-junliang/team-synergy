import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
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

test('任务详情只提供当前状态允许的手动操作', async () => {
  const { availableTaskWorkflowActions } = await vite.ssrLoadModule('/src/TaskWorkflowPanel.tsx');
  const available = (status, runStatuses = []) => availableTaskWorkflowActions({
    status,
    runs: runStatuses.map((runStatus) => ({ status: runStatus })),
  });
  assert.deepEqual(available('draft'), ['assign', 'ready']);
  assert.deepEqual(available('ready'), ['assign']);
  assert.deepEqual(available('assigned'), ['assign']);
  assert.deepEqual(available('failed', ['completed']), ['assign', 'ready']);
  assert.deepEqual(available('blocked', ['failed']), ['ready']);
  for (const liveRun of ['active', 'suspended', 'preparing']) {
    assert.deepEqual(available('assigned', [liveRun]), []);
    assert.deepEqual(available('blocked', [liveRun]), []);
  }
  assert.deepEqual(available('verified'), ['close']);
  for (const status of ['running', 'self_tested', 'submitted', 'closed', 'cancelled']) {
    assert.deepEqual(available(status), []);
  }
});

test('任务卡片为长标题和状态标签保留独立布局空间', async () => {
  const { TaskCard } = await vite.ssrLoadModule('/src/App.tsx');
  const html = renderToStaticMarkup(createElement(TaskCard, {
    task: {
      code: 'ABCDEFGHIJKLMNOPQRST',
      project_code: 'PROJECT-ALPHA',
      feature_code: 'QRSTUVWXYZABCDEFGHIJ',
      brief: '# 一页简报\n\n- 第一段\n- 第二段\n\n`代码` [链接](https://example.com)\n\n超长连续字符ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ',
      title: 'Requirement/Orchestration/Acceptance workflow with an-uninterrupted-extra-long-token',
      profile: 'builder',
      source: 'requirement',
      status: 'closed',
      assignee_code: 'KLMNOPQRSTUVWXYZABCD',
      acceptance: [],
      base_snapshot: 1,
      project_document_code: null,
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
    onSelect() {},
  }));

  assert.match(html, /grid-cols-\[minmax\(0,1fr\)_auto\]/, '标题和状态应使用有界网格布局');
  assert.match(html, /\[overflow-wrap:anywhere\]/, '不可断开的长标题也必须能在卡片内换行');
  assert.match(html, /whitespace-nowrap/, '状态文案不应被压缩换行');
  assert.match(html, /truncate/, '次要的负责人和 Feature 信息应截断而非溢出');
  assert.match(html, /display:-webkit-box/, 'brief 摘要应使用原生 line-clamp 盒模型');
  assert.match(html, /overflow:hidden/, 'brief 摘要应显式隐藏溢出');
  assert.match(html, /-webkit-line-clamp:2/, 'brief 摘要应限制为两行');
  assert.match(html, /一页简报 第一段 第二段 代码 链接 超长连续字符ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ/, 'brief 应清洗 Markdown 并合并空白');
  assert.doesNotMatch(html, /#{1,6}\s|```|\[[^\]]+\]\([^)]+\)|^\s*-\s/m, 'brief 摘要不应暴露 Markdown 语法');
});

test('任务卡 brief 清洗逻辑会移除 Markdown 标记并压缩空白', async () => {
  const { summarizeTaskBrief } = await vite.ssrLoadModule('/src/taskCardSummary.ts');

  const summary = summarizeTaskBrief('# 标题\n\n- 第一项\n- 第二项\n\n`代码` [链接](https://example.com)\n\n   多余   空白  ');

  assert.equal(summary, '标题 第一项 第二项 代码 链接 多余 空白');
});

test('看板卡片整张打开详情并保留活动时间和验收人', async () => {
  const { TaskCard } = await vite.ssrLoadModule('/src/App.tsx');
  const task = { code: 'TASK-ALPHA', title: '集成任务', status: 'running', profile: 'builder', source: 'requirement' };
  const expired = renderToStaticMarkup(createElement(TaskCard, {
    task, onSelect() {},
    workflow: { task_code: task.code, execution_health: 'expired', last_heartbeat_at: '2026-11-24T00:02:00Z' },
  }));
  assert.match(expired, /^<button[^>]+aria-label="查看任务：集成任务"/);
  assert.match(expired, /执行租约已过期/);
  assert.match(expired, /最近心跳/);
  assert.equal((expired.match(/<button\b/g) ?? []).length, 1);
  assert.doesNotMatch(expired, /<details|收回执行/);
  const reviewing = renderToStaticMarkup(createElement(TaskCard, {
    task: { ...task, status: 'submitted' }, onSelect() {},
    workflow: { task_code: task.code, review_status: 'in_progress', reviewer_code: 'REVIEWER', submitted_at: '2026-11-24T00:03:00Z' },
  }));
  assert.match(reviewing, /验收中/);
  assert.match(reviewing, /验收人 REVIEWER/);
  const followUp = renderToStaticMarkup(createElement(TaskCard, {
    task: { ...task, status: 'submitted', assignee_code: 'AUTHOR' }, onSelect() {},
    workflow: { task_code: task.code, review_status: 'needs_evidence', reviewer_code: 'REVIEWER' },
  }));
  assert.match(followUp, /待补充证据/);
  assert.match(followUp, /执行人 [\s\S]*AUTHOR/);
  assert.doesNotMatch(followUp, /待验收|验收中/);
  assert.equal((reviewing.match(/<button\b/g) ?? []).length, 1);
  assert.match(reviewing, /<time[^>]+dateTime="2026-11-24T00:03:00Z"[^>]*>提交/);
  const assigned = renderToStaticMarkup(createElement(TaskCard, { task: { ...task, status: 'assigned' }, onSelect() {} }));
  assert.equal((assigned.match(/<button\b/g) ?? []).length, 1);
  assert.doesNotMatch(assigned, /<details|改派任务|收回分派/);
});

test('补录证据表单固定本轮成果，收回活动 Run 要求明确确认', async () => {
  const { TaskWorkflowActionForm } = await vite.ssrLoadModule('/src/TaskWorkflowActionForm.tsx');
  const task = { code: 'TASK-ALPHA', status: 'submitted', acceptance: [{ id: 'AC-1', text: '确认真实服务响应' }] };
  const workflow = {
    execution: { recovery_requires_confirmation: true },
    delivery: { review_status: 'needs_evidence', submission_code: 'ARTIFACT', submission_uri: 'git:' + 'a'.repeat(40), submission_content_hash: 'a'.repeat(40) },
  };
  const render = (action, label) => renderToStaticMarkup(createElement(TaskWorkflowActionForm, {
    task, workflow, action, label, snapshot: 3, members: [], membersStatus: 'success',
    pending: false, stale: false, viewerCode: 'OWNER', onBack() {}, onSubmit() {},
  }));
  const supplement = render('supplement_evidence', '补录自测证据');
  assert.match(supplement, />提交补充证据<\/button>/);
  assert.match(render('start_review', '我来验收'), />确认开始验收<\/button>/);
  workflow.delivery.review_status = 'in_progress';
  assert.match(render('finish_review', '填写验收结论'), />确认通过验收<\/button>/);
  assert.match(render('close', '关闭任务'), />确认关闭任务<\/button>/);
  task.evidences = [
    { type: 'self_test', recorded_at: '2026-01-02T00:00:00Z', summary: '复验补充数据', acceptance_refs: ['AC-1'], result: 'pass' },
    { type: 'self_test', recorded_at: '2026-01-01T00:00:00Z', summary: '上一次自测内容', acceptance_refs: [], result: 'pass' },
    { type: 'verifier_review', recorded_at: '2026-01-03T00:00:00Z', summary: '验收反馈', acceptance_refs: [], result: 'inconclusive' },
  ];
  const review = render('finish_review', '填写验收结论');
  assert.match(review, /最近一次自测.*AC-1.*复验补充数据/);
  assert.doesNotMatch(review, /上一次自测内容|验收反馈/);
  assert.doesNotMatch(render('supplement_evidence', '补充证据'), /复验补充数据/);
  assert.match(supplement, /补证沿用本轮交付链接和校验值/);
  assert.match(supplement, /git:a{40}/);
  assert.equal(supplement.split('a'.repeat(40)).length, 2, 'only one copy of a matching git digest is shown');
  workflow.delivery.submission_uri = 'https://qa.example/report';
  assert.match(render('supplement_evidence', '补充证据'), /qa\.example\/report[\s\S]*a{40}/);
  assert.doesNotMatch(supplement, /name="(?:artifact_uri|content_hash|author)"|href="git:/);
  workflow.execution.can_manage = true;
  assert.doesNotMatch(render('supplement_evidence', '补充证据'), /name="author"/);
  workflow.delivery = {};
  assert.match(render('record_delivery', '登记交付'), /name="author"/);
  workflow.execution.can_manage = false;
  const executor = render('record_delivery', '登记交付');
  assert.doesNotMatch(executor, /name="author"/);
  assert.match(executor, /name="artifact_uri"/);
  assert.match(executor, /name="content_hash"/);
  const recover = render('recover_execution', '收回执行');
  assert.match(recover, /由我接手/);
  const confirmInput = recover.match(/<input[^>]+name="confirm_active"[^>]*>/)?.[0] ?? '';
  assert.match(confirmInput, /required=""/i);
  assert.match(recover, /ui-button-danger/);
});

test('补证阶段仅当前验收人可退回修改，表单固定退回，证据与报告仅取本轮安全链接', async () => {
  const { TaskWorkflowPanel } = await vite.ssrLoadModule('/src/TaskWorkflowPanel.tsx');
  const { TaskWorkflowActionForm } = await vite.ssrLoadModule('/src/TaskWorkflowActionForm.tsx');
  const { setLocale } = await vite.ssrLoadModule('/src/i18n.ts');
  const task = { code: 'T', status: 'submitted', project_code: 'P', assignee_code: 'AUTHOR', runs: [], base_snapshot: 5,
    acceptance: Array.from({ length: 101 }, (_, i) => ({ id: 'AC,' + i, text: 'Receipt ' + i })) };
  const workflow = { execution: { base_snapshot: 5 }, delivery: { base_snapshot: 5, review_status: 'needs_evidence',
    can_return_review: true, can_finish_review: false, reviewer_code: 'REVIEWER', submission_code: 'D',
    review_reason: 'See report', review_report_uri: 'https://qa.example/report/42', review_evidence_code: 'EV-42',
    review_acceptance_refs: ['AC,100'] } };
  const client = new QueryClient();
  const panel = (patch = {}, viewerCode = 'REVIEWER') => {
    client.setQueryData(['task-web-workflow', task.code], { ...workflow, delivery: { ...workflow.delivery, ...patch } });
    return renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(TaskWorkflowPanel, { task, viewerCode })));
  };
  const form = action => renderToStaticMarkup(createElement(TaskWorkflowActionForm, {
    task, workflow, action, label: 'Return', snapshot: 5, members: [], membersStatus: 'success',
    pending: false, stale: false, viewerCode: 'REVIEWER', onBack() {}, onSubmit() {},
  }));
  try {
    const current = panel();
    assert.match(current, />退回修改<\/button>/);
    assert.doesNotMatch(current, /填写验收结论|验收通过需要/);
    assert.match(current, /EV-42/);
    assert.match(current, /AC,100/);
    assert.match(current, /href="https:\/\/qa\.example\/report\/42"[^>]*rel="noreferrer"/);
    for (const uri of ['http://qa.example/report', 'https://user:pass@qa.example/', 'file:///report', 'javascript:alert(1)']) {
      assert.ok(!panel({ review_report_uri: uri }).includes(uri), uri);
    }
    const normal = panel({ review_status: 'in_progress', can_finish_review: true });
    assert.match(normal, /填写验收结论/);
    assert.doesNotMatch(normal, /EV-42|qa\.example|>退回修改<\/button>/);
    assert.doesNotMatch(panel({ can_return_review: false }), />退回修改<\/button>/);
    assert.doesNotMatch(panel({ reviewer_code: 'NEW' }), />退回修改<\/button>/);
    assert.doesNotMatch(panel({ base_snapshot: 6 }), /EV-42|qa\.example|>退回修改<\/button>/);
    const author = panel({ can_return_review: false, can_record_delivery: true }, 'AUTHOR');
    assert.match(author, /复测失败/);
    assert.doesNotMatch(author, />退回修改<\/button>/);
    const fixed = form('finish_review');
    assert.match(fixed, /确认退回修改/);
    assert.doesNotMatch(fixed, /确认通过验收|<option|value="pass"|要求补充证据/);
    assert.equal((fixed.match(/type="checkbox"/g) ?? []).length, 101);
    assert.equal((fixed.match(/本轮要求补证/g) ?? []).length, 1);
    assert.match(fixed, /AC,100/);
    assert.match(form('supplement_evidence'), /复测失败/);
    setLocale('en-US', false);
    assert.doesNotMatch(panel() + form('finish_review') + form('supplement_evidence'), /[\u4e00-\u9fff]/);
  } finally { client.clear(); setLocale('zh-CN', false); }
});

test('任务版本与操作快照不一致时不会打开验收结论表单', async () => {
  const { TaskWorkflowPanel } = await vite.ssrLoadModule('/src/TaskWorkflowPanel.tsx');
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const task = { code: 'TASK-ALPHA', project_code: 'PROJECT-ALPHA', status: 'submitted', base_snapshot: 4, runs: [], acceptance: [] };
  client.setQueryData(['task-web-workflow', task.code], {
    execution: { base_snapshot: 4, can_manage: true },
    delivery: { base_snapshot: 3, can_finish_review: true, submission_code: 'ARTIFACT-OLD' },
  });
  const html = renderToStaticMarkup(createElement(QueryClientProvider, { client },
    createElement(TaskWorkflowPanel, { task })));
  assert.match(html, /任务已更新，请核对最新状态后重新操作。/);
  assert.doesNotMatch(html, /填写验收结论|<form|ARTIFACT-OLD/);
  assert.match(html, /重新同步/);
});

test('详情和操作须同时有效，任一快照不同或管理权失效都不能按旧状态处理任务', async () => {
  const { TaskWorkflowPanel } = await vite.ssrLoadModule('/src/TaskWorkflowPanel.tsx');
  const client = new QueryClient();
  const task = { code: 'T', project_code: 'P', status: 'assigned', base_snapshot: 3, runs: [],
    acceptance: [{ id: 'AC-1', text: '交付' }] };
  const show = () => renderToStaticMarkup(createElement(QueryClientProvider, { client },
    createElement(TaskWorkflowPanel, { task, canManageWorkflow: true,
      managementActions: createElement('button', null, '编辑任务') })));
  const writes = /编辑任务|改派任务|登记交付|关闭任务|收回分派/;
  assert.doesNotMatch(show(), writes, 'wait for a workflow before exposing write actions');
  for (const status of ['draft', 'ready', 'assigned', 'verified']) {
    task.status = status;
    for (const [execution, delivery] of [[4, 4], [3, 4], [2, 3]]) {
      client.setQueryData(['task-web-workflow', task.code], {
        execution: { base_snapshot: execution, can_manage: true, can_release: true },
        delivery: { base_snapshot: delivery, can_record_delivery: true },
      });
      const out = show();
      assert.doesNotMatch(out, writes);
      assert.match(out, /重新同步/);
    }
  }
  task.status = 'assigned';
  client.setQueryData(['task-web-workflow', task.code], {
    execution: { base_snapshot: 3, can_manage: false },
    delivery: { base_snapshot: 3, reason: 'project_forbidden' },
  });
  assert.doesNotMatch(show(), writes);
  client.setQueryData(['task-web-workflow', task.code], {
    execution: { base_snapshot: 3, can_manage: false },
    delivery: { base_snapshot: 3, can_record_delivery: true },
  });
  assert.match(show(), /登记交付/);
  assert.doesNotMatch(show(), /编辑任务|改派任务/);
});

test('待领取任务的登记交付、改派和收回分派直接显示在同一操作区', async () => {
  const { TaskWorkflowPanel } = await vite.ssrLoadModule('/src/TaskWorkflowPanel.tsx');
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const task = { code: 'TASK-ALPHA', project_code: 'PROJECT-ALPHA', status: 'assigned', base_snapshot: 4, runs: [],
    acceptance: [{ id: 'AC-1', text: '核对交付' }] };
  client.setQueryData(['task-web-workflow', task.code], {
    execution: { base_snapshot: 4, can_manage: true, can_release: true },
    delivery: { base_snapshot: 4, can_record_delivery: true },
  });

  const html = renderToStaticMarkup(createElement(QueryClientProvider, { client },
    createElement(TaskWorkflowPanel, { task })));
  assert.match(html, /class="ui-button ui-button-primary">登记交付<\/button>/);
  assert.match(html, /class="ui-button ui-button-secondary">改派任务<\/button>/);
  assert.match(html, /class="ui-button ui-button-secondary">收回分派<\/button>/);
  assert.doesNotMatch(html, /<details|更多操作/);
});

test('草稿的管理按钮和流程按钮在同一行，取消任务排在最后', async () => {
  const { TaskWorkflowPanel } = await vite.ssrLoadModule('/src/TaskWorkflowPanel.tsx');
  const client = new QueryClient();
  const task = { code: 'TASK-DRAFT', project_code: 'PROJECT-ALPHA', status: 'draft', base_snapshot: 1, runs: [],
    acceptance: [{ id: 'AC-1', text: '核对交付' }] };
  client.setQueryData(['task-web-workflow', task.code], {
    execution: { base_snapshot: 1, can_manage: true },
    delivery: { base_snapshot: 1 },
  });
  const managementActions = [
    createElement('button', { key: 'edit', className: 'ui-button ui-button-secondary' }, '编辑任务'),
    createElement('button', { key: 'cancel', className: 'ui-button ui-button-danger' }, '取消任务'),
  ];

  const html = renderToStaticMarkup(createElement(QueryClientProvider, { client },
    createElement(TaskWorkflowPanel, { task, canManageWorkflow: true, managementActions })));
  const row = html.match(/<div class="flex flex-wrap items-center gap-2">(.*?)<\/div>/)?.[1] ?? '';
  assert.match(row, /ui-button-primary">分派任务<\/button>.*加入待分派<\/button>.*编辑任务<\/button>.*ui-button-danger">取消任务<\/button>$/);
});

test('任务筛选栏常驻区保持紧凑，组合条件只在弹层中出现', async () => {
  const { TaskBoardControls } = await vite.ssrLoadModule('/src/App.tsx');
  const renderControls = (timeOrder = 'newest') => renderToStaticMarkup(createElement(TaskBoardControls, {
      filters: {
        keyword: '',
        featureCode: '',
        assigneeCode: '',
        source: '',
        timeOrder,
      },
      setFilters() {},
      featureOptions: ['FEATURE-CODE'],
      assigneeOptions: ['MEMBER-CODE'],
      sourceOptions: ['requirement'],
      featureName: () => '任务闭环',
      memberName: () => 'Liam',
    }));
  const html = renderControls();

  assert.match(html, /aria-label="任务筛选与排序"/, '筛选和排序仍应属于同一个可访问区域');
  assert.match(html, /w-\[250px\]/, '搜索框应使用紧凑固定宽度，而不是占满整行');
  assert.match(html, /placeholder="搜索任务"/, '搜索入口应保留在常驻区');
  assert.match(html, />筛选</, '组合筛选应收进单一入口');
  assert.match(html, /时间倒序/, '时间排序应使用明确的倒序方向文案');
  assert.match(html, /点击切换为时间正序/, '时间排序按钮应说明点击后的切换方向');
  assert.doesNotMatch(html, /<select[^>]+按时间排序/, '时间排序不应继续使用下拉框');
  assert.doesNotMatch(html, /按 Feature 筛选|按执行人筛选|按任务来源筛选/, '未展开时不应渲染三组常驻下拉框');
  assert.doesNotMatch(html, /全部 Feature|全部负责人|全部来源/, '组合条件文案不应占用看板首屏');

  const changedHtml = renderControls('oldest');
  assert.ok(
    changedHtml.indexOf('aria-label="重置筛选与排序"') < changedHtml.indexOf('aria-label="搜索任务"'),
    '存在筛选变更时，重置按钮应显示在搜索框左侧',
  );
});

test('Feature 与负责人筛选从项目目录补全，并保留任务中的历史值', async () => {
  const { collectTaskBoardAssigneeOptions, collectTaskBoardFeatureOptions } = await vite.ssrLoadModule('/src/App.tsx');
  const features = collectTaskBoardFeatureOptions(
    [{ code: 'FEATURE-WITHOUT-TASK' }],
    [{ feature_code: 'HISTORICAL-FEATURE' }],
    (code) => code,
  );
  const assignees = collectTaskBoardAssigneeOptions(
    [{ code: 'NEW-MEMBER' }],
    [{ assignee_code: 'FORMER-MEMBER' }],
    (code) => code,
  );

  assert.deepEqual(features, ['FEATURE-WITHOUT-TASK', 'HISTORICAL-FEATURE'], '尚无任务的新 Feature 也应出现在筛选项中');
  assert.deepEqual(assignees, ['FORMER-MEMBER', 'NEW-MEMBER'], '尚未领取任务的新成员也应出现在负责人筛选中');
});

test('任务详情以概览、合同、需求与审计时间线组织信息', async () => {
  const { TaskDetail } = await vite.ssrLoadModule('/src/TaskDetail.tsx');
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(['task-handovers', 'ABCDEFGHIJKLMNOPQRST'], []);
  const html = renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(TaskDetail, {
    task: {
      code: 'ABCDEFGHIJKLMNOPQRST',
      project_code: 'PROJECT-ALPHA',
      feature_code: 'QRSTUVWXYZABCDEFGHIJ',
      brief: '### 简报标题\n\n- 项目目标\n- 验收提醒',
      title: 'Requirement/Orchestration/Acceptance workflow with an-uninterrupted-extra-long-token',
      profile: 'builder',
      source: 'requirement',
      status: 'closed',
      assignee_code: 'KLMNOPQRSTUVWXYZABCD',
      acceptance: [
        { id: 'AC-1', text: '状态标签始终保持在详情面板边界内' },
        { id: 'AC-2', text: '长内容可以稳定换行且不挤压主要操作' },
      ],
      base_snapshot: 12,
      project_document_code: 'PDOC-PLAN',
      requirement_code: 'REQ-DETAIL',
      requirement_document_code: 'RDOC-DETAIL',
      requirement_title: '完整执行简报',
      requirement_body: '## 需求正文\n\n说明执行上下文。',
      requirement_acceptance_criteria: [{ id: 'RAC-1', text: '保留完整上下文字段' }],
      requirement_open_questions: ['是否需要补交互约束？'],
      defect_code: null,
      derived_view: 'verified',
      assignee_principal_code: 'KLMNOPQRSTUVWXYZABCD',
      validation_seams: ['apps/web/src/TaskDetail.tsx'],
      scope: { writable_paths: ['apps/web/src/**'] },
      runs: [{
        run_code: 'RUN-DETAIL-1',
        workspace_code: 'WORKSPACE-DETAIL',
        workspace_path: 'F:/workspace/detail',
        git_base: 'abc123',
        status: 'active',
        profile: 'builder',
        principal_code: 'KLMNOPQRSTUVWXYZABCD',
        base_snapshot: 12,
        started_at: '2026-08-17T01:00:00.000Z',
        finished_at: null,
      }],
      evidences: [{
        evidence_code: 'EVID-DETAIL-1',
        run_code: 'RUN-DETAIL-1',
        type: 'self_test',
        acceptance_refs: ['AC-1'],
        result: 'pass',
        command: 'pnpm test',
        summary: '验证通过',
        report_uri: 'file:///tmp/report.md',
        recorded_at: '2026-08-17T02:00:00.000Z',
      }],
      artifacts: [{
        artifact_code: 'ART-DETAIL-1',
        project_code: 'PROJECT-ALPHA',
        run_code: 'RUN-DETAIL-1',
        kind: 'report',
        title: '交付报告',
        summary: '完整交付摘要',
        uri: 'file:///tmp/report.md',
        content_hash: 'abc',
        published: true,
        published_at: '2026-08-17T03:00:00.000Z',
      }],
      evidence_count: 1,
      artifact_count: 1,
    },
    events: [{
      timestamp: '2026-08-14T03:00:00.000Z',
      action: 'task.closed',
      principal_code: 'EFGHIJKLMNOPQRSTUVWX',
      run_code: null,
      from: 'verified',
      to: 'closed',
      base_snapshot: 12,
    }],
    stale: false,
  })));

  assert.match(html, /aria-label="任务概览"/, '详情应有独立的任务概览区');
  assert.match(html, /aria-label="复制任务编码"/);
  assert.ok(html.indexOf('任务操作') < html.indexOf('让 Agent 核对任务和验收证据'));
  assert.match(html, /href="\/projects\/PROJECT-ALPHA\/overview"/);
  assert.match(html, /href="\/projects\/PROJECT-ALPHA\/overview\?tab=structure"/);
  assert.match(html, /href="\/projects\/PROJECT-ALPHA\/requirements\?tab=documents&amp;document=RDOC-DETAIL"/);
  assert.match(html, /grid-cols-\[minmax\(0,1\.15fr\)_minmax\(260px,0\.85fr\)\]/, '验收标准和审计时间线应使用响应式双栏布局');
  assert.match(html, /\[overflow-wrap:anywhere\]/, '详情中的长标题和标识符应能安全换行');
  assert.match(html, /aria-labelledby="contract-heading"/, '任务合同应有清晰的结构标签');
  assert.match(html, /aria-labelledby="requirement-heading"/, '关联需求应有清晰的结构标签');
  assert.match(html, /aria-labelledby="runs-heading"/, '执行记录应有清晰的结构标签');
  assert.match(html, /执行记录/);
  assert.match(html, /任务状态/);
  assert.doesNotMatch(html, />(?:Project|Feature|Requirement|View|Workspace|Base)<|执行 Runs|Claim 后|暂无 Run/);
  assert.match(html, /aria-labelledby="evidence-heading"/, '验证证据应有清晰的结构标签');
  assert.match(html, /aria-labelledby="artifacts-heading"/, '交付产物应有清晰的结构标签');
  assert.match(html, /aria-labelledby="timeline-heading"/, '审计时间线应有清晰的结构标签');
  assert.match(html, /任务简报/, '详情应提供单独的任务简报区');
  assert.match(html, /简报标题/, '任务简报应渲染 Markdown 内容');
});

test('任务保留各条需求采用的文档版本，待核对和未固定时明确标注', async () => {
  const { TaskDetail } = await vite.ssrLoadModule('/src/TaskDetail.tsx');
  const { setLocale, t } = await vite.ssrLoadModule('/src/i18n.ts');
  const client = new QueryClient();
  const task = {
    code: 'T', project_code: 'P', feature_code: 'F', title: 'Delivery', status: 'draft', base_snapshot: 0,
    profile: 'builder', source: 'requirement', validation_seams: [], acceptance: [], artifacts: [], evidences: [], runs: [],
    requirement_title: 'Policy', requirement_code: 'A', requirement_document_code: 'DA',
  };
  const link = (code, version) => ({ requirement_code: code, title: 'Rule ' + code, document_code: 'D' + code,
    revision: 8, current_revision: 8, source_changed: false, source_document_revision: version, document_source_changed: version === 2,
    acceptance_criteria: [], open_questions: [] });
  const render = rows => renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(TaskDetail, {
    task: { ...task, linked_requirements: rows }, events: [], stale: false, viewerCode: 'A',
  })));
  try {
    for (const locale of ['zh-CN', 'en-US']) {
      await setLocale(locale, false);
      const single = render([link('A', 2)]);
      const multi = render([link('A', 2), link('B', 4), link('C', null)]);
      for (const html of [single, multi]) {
        assert.match(html, /document=DA&amp;revision=2&amp;from_task=T/);
        assert.ok(html.includes(t('来源文档已变化，请按任务采用的版本核对。')));
        assert.doesNotMatch(html, /document=DA"/);
      }
      assert.match(multi, /document=DB&amp;revision=4&amp;from_task=T/);
      for (const key of ['A', 'B', 'C']) assert.match(multi, new RegExp('<a [^>]*aria-label="[^"]*Rule ' + key + '[^"]*"'));
      assert.match(multi, /document=DC"/);
      assert.match(multi, /tab=checklist&amp;requirement=B&amp;from_task=T/);
      assert.match(single, /tab=checklist&amp;requirement=A&amp;from_task=T/);
      assert.ok(multi.includes(t('当前文档，任务未固定版本')));
    }
  } finally { await setLocale('zh-CN', false); client.clear(); }
});

test('任务详情只显示工作流的当前状态，英文执行交接和长统计可辨认', async () => {
  const { TaskDetail } = await vite.ssrLoadModule('/src/TaskDetail.tsx');
  const { setLocale } = await vite.ssrLoadModule('/src/i18n.ts');
  const client = new QueryClient();
  const task = {
    code: 'T', project_code: 'P', feature_code: 'F', title: 'Delivery', status: 'submitted', base_snapshot: 4,
    profile: 'builder', source: 'requirement', validation_seams: [], acceptance: [], artifacts: [], evidences: [],
    runs: [{ run_code: 'R', status: 'transferred', profile: 'builder', principal_code: 'A', started_at: '2026-08-17T01:00:00Z' }],
  };
  client.setQueryData(['task-web-workflow', 'T'], {
    execution: { base_snapshot: 4 }, delivery: { base_snapshot: 4, review_status: 'needs_evidence' },
  });
  const render = () => renderToStaticMarkup(createElement(QueryClientProvider, { client },
    createElement(TaskDetail, { task, events: [], stale: false, viewerCode: 'A' })));
  try {
    const zh = render();
    assert.match(zh, /待补充证据/);
    assert.equal(zh.includes('>待验收<'), false);
    await setLocale('en-US', false);
    const en = render();
    assert.match(en, /Task status/);
    assert.match(en, /Awaiting evidence/);
    assert.equal(en.includes('已交接'), false);
    assert.match(en, /Handed over/);
    assert.match(en, /aria-labelledby="contract-heading"[^>]*><header class="[^"]*flex-wrap/);
  } finally {
    setLocale('zh-CN', false);
    client.clear();
  }
});

test('交接面板用中文工作记录和固定版本资料帮助接手，完成态隐藏所有变更操作', async () => {
  const { HandoverPanel } = await vite.ssrLoadModule('/src/HandoverPanel.tsx');
  const task = { code: 'TASK-HANDOVER', project_code: 'PROJECT-HANDOVER', runs: [] };
  const item = {
    handover_code: 'HANDOVER-EXAMPLE', task_code: task.code, status: 'preparing', version: 2,
    source_user_code: 'SOURCE', target_user_code: 'TARGET', source_run_code: 'RUN-SOURCE',
    context_snapshot_code: 'CONTEXT-FIXED', context_snapshot_hash: 'a'.repeat(64),
    summary: { goal: '接续登录实现', completed: ['已实现登录接口'], remaining: ['补充并发测试'],
      next_actions: ['阅读固定需求'], assumptions: ['锁定时长待确认'], failed_attempts: ['定时器方案存在竞态'] },
    workspace_manifest: { snapshot_commit: 'b'.repeat(40) }, stop_ack: { stopped: true },
    can_publish: true, can_accept: false, can_cancel: true, can_approve_drift: true,
  };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(['project', task.project_code], { code: task.project_code, role: 'member', status: 'active' });
  client.setQueryData(['task-handovers', task.code], [item]);
  client.setQueryData(['handover', item.handover_code], item);
  client.setQueryData(['handover-context', item.context_snapshot_code], { manifest: { sources: [
    { kind: 'requirement', code: 'REQ-1', title: '登录功能', revision: 1, content: '## 统一错误响应\n\n保护账号信息。', acceptance: [{ id: 'AC-1', text: '错误响应保持一致' }] },
    { kind: 'prototype', code: 'PROTOTYPE-1', title: '登录界面', revision: 3, html_content: '<script>untrusted()</script>' },
  ] } });
  client.setQueryData(['handover-context-diff', item.context_snapshot_code], {
    changes: [], baseline_conflicts: [{ source: 'requirement:REQ-1', pinned_revision: 1, current_revision: 2 }], source_changed: true,
  });
  const render = () => renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(HandoverPanel, { task })));
  const html = render();
  for (const text of ['交接目标', '接续登录实现', '已完成', '已实现登录接口', '待完成', '建议下一步', '当前假设', '失败尝试', '登录功能', '修订 1', '统一错误响应', '错误响应保持一致', '共享资料存在版本差异', '任务固定修订 1', '当前为修订 2', '发布交接', '记录确认与理由']) {
    assert.ok(html.includes(text), `应展示 ${text}`);
  }
  assert.doesNotMatch(html, /<script>/, '原型 HTML 只作为资料保存，不能执行');
  assert.match(html, /高级信息：快照清单与完整性校验/, '底层 JSON 应收在高级信息中');
  client.setQueryData(['handover', item.handover_code], { ...item, status: 'completed' });
  const completed = render();
  assert.match(completed, /已接手/);
  assert.doesNotMatch(completed, />发布交接<|>接收交接<|>取消交接<|>记录确认与理由</);
  client.clear();
});

test('项目工作台以业务名称作为主文案，编码仅保留为辅助信息', async () => {
  const { TaskDetail } = await vite.ssrLoadModule('/src/TaskDetail.tsx');
  const { ProjectDisplayNamesProvider } = await vite.ssrLoadModule('/src/ProjectDisplayNames.tsx');
  const projectCode = 'ABCDEFGHIJKLMNOPQRST';
  const featureCode = 'QRSTUVWXYZABCDEFGHIJ';
  const memberCode = 'KLMNOPQRSTUVWXYZABCD';
  const client = new QueryClient();
  client.setQueryData(['project', projectCode], { code: projectCode, name: '协作平台' });
  client.setQueryData(['features', projectCode], [{ code: featureCode, title: '任务闭环' }]);
  client.setQueryData(['members', projectCode], [{ code: memberCode, display_name: '王构建' }]);
  client.setQueryData(['requirements', projectCode], []);

  const html = renderToStaticMarkup(createElement(QueryClientProvider, { client },
    createElement(ProjectDisplayNamesProvider, { projectCode },
      createElement(TaskDetail, {
        task: {
          code: '0123456789ABCDEFGHJK',
          project_code: projectCode,
          feature_code: featureCode,
          brief: '只保留名称作为主文案',
          title: '完成任务名称展示',
          profile: 'builder',
          source: 'requirement',
          status: 'assigned',
          assignee_code: memberCode,
          acceptance: [],
          base_snapshot: 1,
          project_document_code: null,
          requirement_code: null,
          requirement_document_code: null,
          requirement_title: null,
          requirement_body: null,
          requirement_acceptance_criteria: [],
          requirement_open_questions: [],
          defect_code: null,
          derived_view: 'draft',
          assignee_principal_code: memberCode,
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
      }),
    ),
  ));

  assert.match(html, />任务闭环</, 'Feature 应显示标题');
  assert.match(html, new RegExp(`>任务闭环</a><code[^>]*>${featureCode}</code>`), '功能名称是链接，编码作为次级信息显示');
  assert.match(html, />王构建</, '负责人应显示成员名称');
  assert.doesNotMatch(html, new RegExp(`>${memberCode}<`), '成员编码不应成为可见主文案');
});

test('任务详情接口使用公开任务详情路由并保留上下文字段', async () => {
  const originalFetch = globalThis.fetch;
  const responses = [];
  globalThis.fetch = async (input) => {
    responses.push(String(input));
    return new Response(JSON.stringify({
      ok: true,
      data: {
        task_code: 'TASK-STATUS-1',
        feature_code: 'FEATURE-1',
        project_code: 'PROJECT-1',
        project_document_code: 'PDOC-1',
        requirement_code: 'REQ-1',
        requirement_document_code: 'RDOC-1',
        requirement_title: '需求标题',
        requirement_body: '需求正文',
        requirement_acceptance_criteria: [{ id: 'RAC-1', text: '保留字段' }],
        requirement_open_questions: ['待确认'],
        defect_code: null,
        title: '任务标题',
        brief: '任务简报',
        profile: 'builder',
        source: 'requirement',
        status: 'draft',
        derived_view: 'submitted',
        assignee_principal_code: 'PRINCIPAL-1',
        acceptance: [{ id: 'AC-1', text: '任务验收' }],
        validation_seams: ['apps/web/src/TaskDetail.tsx'],
        scope: { writable_paths: ['apps/web/src/**'] },
        base_snapshot: 7,
        runs: [{
          run_code: 'RUN-1',
          workspace_code: 'WORK-1',
          workspace_path: 'F:/workspace/1',
          git_base: 'abc123',
          status: 'active',
          profile: 'builder',
          principal_code: 'PRINCIPAL-1',
          base_snapshot: 7,
          started_at: '2026-08-17T01:00:00.000Z',
          finished_at: null,
        }],
        evidences: [{
          evidence_code: 'EVID-1',
          run_code: 'RUN-1',
          type: 'self_test',
          acceptance_refs: ['AC-1'],
          result: 'pass',
          command: 'pnpm test',
          summary: '通过',
          report_uri: 'file:///tmp/report.md',
          recorded_at: '2026-08-17T02:00:00.000Z',
        }],
        artifacts: [{
          artifact_code: 'ART-1',
          project_code: 'PROJECT-1',
          run_code: 'RUN-1',
          kind: 'report',
          title: '报告',
          summary: '摘要',
          uri: 'file:///tmp/report.md',
          content_hash: 'deadbeef',
          published: true,
          published_at: '2026-08-17T03:00:00.000Z',
        }],
        evidence_count: 1,
        artifact_count: 1,
      },
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  try {
    const { getTask } = await vite.ssrLoadModule('/src/api.ts');
    const task = await getTask('TASK-STATUS-1');
    assert.equal(responses[0], '/api/tasks/TASK-STATUS-1', 'Web 详情请求应使用独立的 /api 命名空间');
    assert.equal(task.project_code, 'PROJECT-1');
    assert.equal(task.project_document_code, 'PDOC-1');
    assert.equal(task.requirement_code, 'REQ-1');
    assert.equal(task.requirement_document_code, 'RDOC-1');
    assert.equal(task.requirement_title, '需求标题');
    assert.equal(task.requirement_body, '需求正文');
    assert.equal(task.validation_seams[0], 'apps/web/src/TaskDetail.tsx');
    assert.equal(task.scope?.writable_paths[0], 'apps/web/src/**');
    assert.equal(task.runs[0].workspace_code, 'WORK-1');
    assert.equal(task.evidences[0].evidence_code, 'EVID-1');
    assert.equal(task.artifacts[0].artifact_code, 'ART-1');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('MarkdownDocument 可以使用显式 outline 锚点稳定生成目录链接', async () => {
  const { MarkdownDocument } = await vite.ssrLoadModule('/src/ProjectDocumentsWorkbench.tsx');
  const html = renderToStaticMarkup(createElement(MarkdownDocument, {
    content: '# 总览\n\n## 设计目标\n\n正文内容',
    outline: [
      { level: 1, title: '总览', anchor: 'custom-overview' },
      { level: 2, title: '设计目标', anchor: 'custom-target' },
    ],
  }));

  assert.match(html, /id="custom-overview"/, '主标题应使用传入的锚点');
  assert.match(html, /id="custom-target"/, '子标题应使用传入的锚点');
});

test('看板右侧信息栏组织交付概览、阶段分布和同步状态', async () => {
  const { BoardInsights } = await vite.ssrLoadModule('/src/App.tsx');
  const html = renderToStaticMarkup(createElement(BoardInsights, {
    total: 43,
    completed: 18,
    columns: [
      { id: 'backlog', title: '待处理', count: 21 },
      { id: 'todo', title: '已分派', count: 3 },
      { id: 'doing', title: '执行中', count: 1 },
      { id: 'review', title: '验收', count: 0 },
      { id: 'done', title: '已完成', count: 18 },
    ],
    updatedAt: Date.parse('2026-08-14T05:00:00Z'),
    isFetching: false,
  }));

  assert.match(html, /aria-label="看板交付概览"/, '右侧信息栏应有独立的结构标签');
  assert.match(html, /交付概览/, '应集中展示团队交付进度');
  assert.match(html, /阶段分布/, '应展示各看板阶段的任务分布');
  assert.match(html, /数据同步/, '应说明任务数据来源及同步状态');
  assert.match(html, />42%</, '完成率应由完成任务数和总任务数计算');
});

test('project board task API follows bounded project pages and keeps all task summaries', async () => {
  const { listTasks } = await vite.ssrLoadModule('/src/api.ts');
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async url => {
    const parsed = new URL(String(url), 'http://localhost');
    calls.push(parsed);
    const offset = Number(parsed.searchParams.get('offset'));
    return new Response(JSON.stringify({ ok: true, data: offset < 3 ? [{ task_code: `TASK-${offset}`, title: `Task ${offset}`, status: 'draft' }] : [], has_more: offset < 2 }),
      { headers: { 'content-type': 'application/json' } });
  };
  try {
    const tasks = await listTasks('?limit=1', 'PROJECT');
    assert.equal(tasks.length, 3);
    assert.deepEqual(calls.map(url => url.searchParams.get('offset')), ['0', '1', '2']);
    assert.ok(calls.every(url => url.searchParams.get('project_code') === 'PROJECT' && url.searchParams.get('limit') === '1'));
  } finally { globalThis.fetch = originalFetch; }
});

test('补证时给执行人具体指引，验收人有管理权限也不会被引导代交，旁观者不被提示可验收', async () => {
  const { TaskWorkflowPanel } = await vite.ssrLoadModule('/src/TaskWorkflowPanel.tsx');
  const task = { code: 'TASK', project_code: 'P', status: 'submitted', assignee_code: 'AUTHOR', base_snapshot: 4, runs: [], acceptance: [{ id: 'AC-1', text: '提交记录' }] };
  const client = new QueryClient();
  const panel = (viewerCode, canRecord, reason) => {
    client.setQueryData(['task-web-workflow', task.code], {
      execution: { base_snapshot: 4, can_manage: viewerCode === 'REVIEWER' },
      delivery: { base_snapshot: 4, submission_code: 'DELIVERY', reviewer_code: 'REVIEWER', review_status: 'needs_evidence', can_record_delivery: canRecord, reason },
    });
    return renderToStaticMarkup(createElement(QueryClientProvider, { client },
      createElement(TaskWorkflowPanel, { task, viewerCode })));
  };
  try {
    assert.match(panel('AUTHOR', true), /请按验收人的说明补充证据/);
    assert.match(panel('REVIEWER', true), /执行人补交后/);
    assert.doesNotMatch(panel('REVIEWER', true), /请按验收人的说明补充证据/);
    const viewer = panel('OTHER', false);
    assert.match(viewer, /执行人补交后/);
    assert.doesNotMatch(viewer, /你可以重新开始验收|请按验收人的说明补充证据/);
    const reader = panel('READER', false, 'project_forbidden');
    assert.match(reader, /待补充证据/);
    assert.match(reader, /只读权限[\s\S]+联系项目负责人/);
    assert.doesNotMatch(reader, /没有执行此操作的权限|<section aria-label="任务操作"[\s\S]*<button|请按验收人的说明补充证据/);
  } finally { client.clear(); }
});

test('修复任务详情直接回到原项目缺陷，在两种语言下均可操作', async () => {
  const { TaskDetail } = await vite.ssrLoadModule('/src/TaskDetail.tsx');
  const { setLocale, t } = await vite.ssrLoadModule('/src/i18n.ts');
  const client = new QueryClient();
  const task = {
    code: 'T', project_code: 'P', feature_code: 'F', title: 'Repair', brief: 'Details', status: 'verified', base_snapshot: 4, defect_code: 'D-2',
    profile: 'builder', source: 'defect-fix', validation_seams: [], acceptance: [], artifacts: [], evidences: [], runs: [],
  };
  try {
    for (const locale of ['zh-CN', 'en-US']) {
      setLocale(locale, false);
      const html = renderToStaticMarkup(createElement(QueryClientProvider, { client },
        createElement(TaskDetail, { task, events: [], stale: false, viewerCode: 'A' })));
      assert.match(html, /href="\/projects\/P\/defects\?defect=D-2"/);
      assert.ok(html.includes(t('查看缺陷报告')));
      assert.ok(html.indexOf(t('查看缺陷报告')) < html.indexOf(t('任务简报')));
      assert.equal(html.split('/projects/P/defects?defect=D-2').length, 2);
    }
  } finally { setLocale('zh-CN', false); client.clear(); }
});

test('修复任务状态变更会刷新同项目的缺陷进度，普通任务不额外刷新', async () => {
  const { refreshTask } = await vite.ssrLoadModule('/src/taskRefresh.tsx');
  for (const code of [undefined, null, 'D-2']) {
    const queries = [];
    await refreshTask({ invalidateQueries: ({ queryKey }) => queries.push(queryKey) },
      { project_code: 'P', code: 'T', defect_code: code });
    assert.deepEqual(queries.filter(([key]) => key === 'defects'), code ? [['defects', 'P']] : []);
    for (const name of ['features', 'project-milestones', 'tasks', 'project-task-workflow', 'project-delivery-brief']) {
      assert.deepEqual(queries.filter(([key]) => key === name), [[name, 'P']]);
    }
  }
});

test('任务操作结果区分登记、补证和验收结论，焦点优先回到当前仍可用的动作', async () => {
  const { taskActionReceipt, focusTaskAction } = await vite.ssrLoadModule('/src/TaskWorkflowPanel.tsx');
  assert.equal(taskActionReceipt({ action: 'record_delivery' }), '已登记交付');
  assert.equal(taskActionReceipt({ action: 'finish_review', result: 'request_evidence' }), '已请求补充证据');
  assert.equal(taskActionReceipt({ action: 'finish_review', result: 'return' }), '已退回修改');
  assert.equal(taskActionReceipt({ action: 'finish_review', result: 'pass' }), '已验收');
  assert.equal(taskActionReceipt({ action: 'supplement_evidence' }), '已补充自测证据');
  const seen = [];
  const node = name => ({
    focus() { seen.push('focus ' + name); },
    scrollIntoView({ block }) { seen.push(block + ' ' + name); },
  });
  const trigger = node('assign');
  const section = { ...node('fallback'), querySelector(selector) {
    return selector.includes('assign') ? trigger : null;
  } };
  focusTaskAction(section, 'assign');
  focusTaskAction(section, 'finish_review');
  focusTaskAction(null, 'ready');
  assert.deepEqual(seen, ['focus assign', 'nearest assign', 'focus fallback', 'nearest fallback']);
});
