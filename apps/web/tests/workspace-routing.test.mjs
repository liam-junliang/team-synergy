import { test } from 'node:test';
import assert from 'node:assert/strict';
import { projectSwitchPath } from '../src/projectSwitching.ts';
import { agentMemoryWorkspacePath, defectWorkspacePath, designWorkspacePath, PROJECT_SECTIONS, parseWorkspacePath, projectWorkspacePath, taskWorkspacePath, projectHomeWorkspacePath, projectDocumentWorkspacePath, projectFolderWorkspacePath, requirementWorkspacePath, isWorkspacePath, legacyWorkspacePath, workspacePathAfterLogin, workspaceShareUrl } from '../src/workspaceRouting.ts';

test('项目经验链接只接收当前项目的单个公开根编号，切换项目和个人范围时丢弃它', () => {
  const experienceCode = '01ABCDEFGHJKMNPQRSTV';
  const context = { projectCode: 'PROJECT-A', teamCode: 'TEAM-A', agentReturnPath: '/projects/PROJECT-A/board?task=TASK-A' };
  const url = agentMemoryWorkspacePath(context, { view: 'experiences', experienceCode });
  assert.ok(url.endsWith('&memory_view=experiences&experience=' + experienceCode));
  const route = parseWorkspacePath(url);
  assert.equal(route.experienceCode, experienceCode);
  assert.equal(route.agentReturnPath, context.agentReturnPath);
  assert.equal(projectSwitchPath(route, 'PROJECT-B'), '/agent/memory?project=PROJECT-B&memory_view=experiences');
  const base = '/agent/memory?project=PROJECT-A&memory_view=experiences';
  assert.equal(parseWorkspacePath(base).experienceCode, undefined);
  for (const suffix of ['', 'BAD', 'A'.repeat(19), 'B'.repeat(21), 'O'.repeat(20), experienceCode.toLowerCase(),
    experienceCode + '&experience=' + experienceCode, experienceCode + '&project=PROJECT-B',
    experienceCode + '&memory_view=personal', experienceCode + '&scope=personal']) {
    assert.equal(parseWorkspacePath(base + '&experience=' + suffix).experienceCode, null, suffix);
  }
  assert.equal(parseWorkspacePath('/agent/memory?memory_view=experiences&experience=' + experienceCode).experienceCode, null);
  assert.doesNotMatch(agentMemoryWorkspacePath({}, { view: 'experiences', experienceCode }), /experience=/);
  assert.doesNotMatch(agentMemoryWorkspacePath(context, { view: 'experiences', experienceCode: 'bad' }), /experience=/);
  for (const view of ['projects', 'personal', 'overview', 'processing', undefined]) {
    const other = agentMemoryWorkspacePath(context, { view, experienceCode });
    assert.doesNotMatch(other, /experience=/);
    assert.equal(parseWorkspacePath(other + '&experience=' + experienceCode).experienceCode, undefined);
  }
});

test('任务来源链接只允许明确的正整数版本，重复或损坏请求不回退到最新文档', () => {
  const url = requirementWorkspacePath('P', { documentCode: 'D', revision: 4, taskCode: 'T-1' });
  assert.equal(url, '/projects/P/requirements?tab=documents&document=D&revision=4&from_task=T-1');
  assert.deepEqual(parseWorkspacePath(url).documentVersion, { revision: 4, taskCode: 'T-1' });
  assert.deepEqual(parseWorkspacePath(url.split('&from_task')[0]).documentVersion, { revision: 4 });
  for (const revision of ['0', '-1', '4x', '1e2', '2.5', '', '9007199254740992', '1&revision=2', '4&document=E']) {
    assert.equal(parseWorkspacePath('/projects/P/requirements?document=D&revision=' + revision).documentVersion, 'invalid');
  }
  assert.equal(parseWorkspacePath('/projects/P/requirements?revision=3').documentVersion, 'invalid');
  assert.deepEqual(parseWorkspacePath(url.replace('T-1', '..%2Fadmin')).documentVersion, { revision: 4 });
});

test('议题链接保留明确的项目、记录、来源和浏览器历史，不从错误参数猜测目标', () => {
  const topic = { code: 'TOPIC-B', entryCode: 'ENTRY-B2', origin: 'memory' };
  const path = requirementWorkspacePath('PROJECT A', { topic });
  assert.equal(path, '/projects/PROJECT%20A/requirements?tab=topics&topic=TOPIC-B&entry=ENTRY-B2&from=memory');
  assert.deepEqual(parseWorkspacePath(path), { view: 'requirements', requirementsTab: 'topics', projectCode: 'PROJECT A', topicTarget: topic });
  const linked = { code: 'TOPIC-A', origin: { threadCode: 'THREAD-1' } };
  const other = requirementWorkspacePath('PROJECT A', { topic: linked });
  assert.equal(other, '/projects/PROJECT%20A/requirements?tab=topics&topic=TOPIC-A&thread=THREAD-1');
  const sources = agentMemoryWorkspacePath({ projectCode: 'PROJECT A' }, { view: 'projects', showSources: true });
  assert.equal(sources, '/agent/memory?project=PROJECT+A&memory_view=projects&panel=sources');
  assert.equal(parseWorkspacePath(sources).memorySources, true);
  assert.equal(parseWorkspacePath(sources.replace('projects', 'personal')).memorySources, undefined);
  assert.equal(parseWorkspacePath(sources + '&node=NODE-3').memorySources, undefined);
  assert.deepEqual(parseWorkspacePath(other).topicTarget, linked);
  const base = '/projects/P/requirements?tab=topics';
  for (const bad of ['&entry=E', '&from=memory', '&thread=THREAD-1', '&topic=', '&topic=A&topic=B', '&topic=A&entry=E&entry=F', '&topic=../unsafe', '&topic=A&entry=']) {
    assert.equal(parseWorkspacePath(base + bad).topicTarget, 'invalid');
  }
  assert.deepEqual(parseWorkspacePath(base + '&topic=A&from=https://bad.host').topicTarget, { code: 'A' });
  assert.equal(parseWorkspacePath('/projects/P/requirements?tab=documents&topic=B&entry=E').topicTarget, undefined);
  assert.equal(parseWorkspacePath(base).topicTarget, undefined);
});

test('任务详情链接保留项目和任务编码，并在登录后恢复', () => {
  const path = taskWorkspacePath('PROJECT/A', 'TASK #1');
  assert.equal(path, '/projects/PROJECT%2FA/board?task=TASK+%231');
  assert.ok(isWorkspacePath(path));
  assert.deepEqual(parseWorkspacePath(path), { view: 'board', projectCode: 'PROJECT/A', taskCode: 'TASK #1' });
  assert.equal(workspacePathAfterLogin(`https://app.example${path}`, false), path);
  assert.deepEqual(parseWorkspacePath('/projects/P/board?task=A&task=B'), { view: 'board', projectCode: 'P' });
  assert.equal(parseWorkspacePath('/projects/P/documents?task=A').taskCode, undefined);
});

test('工作区路由：顶层只保留团队/账号，项目能力必须携带 project code', () => {
  assert.deepEqual(parseWorkspacePath('/teams'), { view: 'teams' });
  assert.deepEqual(parseWorkspacePath('/account'), { view: 'account' });
  assert.deepEqual(parseWorkspacePath('/board'), { view: 'teams' });
  assert.deepEqual(parseWorkspacePath('/projects/PROJECT-A/requirements'), {
    view: 'requirements',
    projectCode: 'PROJECT-A',
    requirementsTab: 'ideas',
  });
  assert.deepEqual(parseWorkspacePath('/projects/PROJECT-A/requirements?tab=table'), {
    view: 'requirements', projectCode: 'PROJECT-A', requirementsTab: 'checklist',
  });
  assert.deepEqual(parseWorkspacePath('/projects/PROJECT-A/requirements?document=RDOC-AUTH'), {
    view: 'requirements', projectCode: 'PROJECT-A', requirementsTab: 'documents', documentCode: 'RDOC-AUTH',
  });
  assert.deepEqual(parseWorkspacePath('/projects/PROJECT-A/requirements?tab=structure'), {
    view: 'overview', projectCode: 'PROJECT-A', projectTab: 'structure',
  });
  assert.deepEqual(parseWorkspacePath('/projects/PROJECT-A/plan'), { view: 'plan', projectCode: 'PROJECT-A' });
  assert.deepEqual(parseWorkspacePath('/projects/PROJECT-A/design'), { view: 'design', projectCode: 'PROJECT-A' });
  assert.deepEqual(parseWorkspacePath('/projects/PROJECT-A/orchestration'), { view: 'overview', projectCode: 'PROJECT-A' });
  assert.deepEqual(parseWorkspacePath('/projects/PROJECT-A/acceptance'), { view: 'overview', projectCode: 'PROJECT-A' });
  assert.deepEqual(parseWorkspacePath('/projects/PROJECT-A'), { view: 'overview', projectCode: 'PROJECT-A' });
  assert.deepEqual(parseWorkspacePath('/projects/PROJECT-A/overview'), { view: 'overview', projectCode: 'PROJECT-A' });
  assert.deepEqual(parseWorkspacePath('/projects/PROJECT-A/board'), { view: 'board', projectCode: 'PROJECT-A' });
  assert.equal(projectWorkspacePath('PROJECT A'), '/projects/PROJECT%20A/overview');
  assert.equal(projectWorkspacePath('PROJECT A', 'documents'), '/projects/PROJECT%20A/documents');
  assert.deepEqual(parseWorkspacePath('/projects/PROJECT-A/documents'), { view: 'documents', projectCode: 'PROJECT-A' });
  assert.deepEqual(parseWorkspacePath('/projects/PROJECT-A/handovers?handover=TRANSFER-A'), { view: 'handovers', projectCode: 'PROJECT-A', handoverCode: 'TRANSFER-A' });
  assert.equal(projectWorkspacePath('PROJECT A', 'handovers'), '/projects/PROJECT%20A/handovers');
  assert.equal(requirementWorkspacePath('PROJECT A', { documentCode: 'RDOC-AUTH' }), '/projects/PROJECT%20A/requirements?tab=documents&document=RDOC-AUTH');
  assert.equal(requirementWorkspacePath('PROJECT A', { tab: 'topics' }), '/projects/PROJECT%20A/requirements?tab=topics');
  assert.equal(requirementWorkspacePath('PROJECT A', { tab: 'structure' }), '/projects/PROJECT%20A/overview?tab=structure');
});

test('项目内部概览、功能模块与架构设计使用可分享路径，架构资料编码支持往返', () => {
  assert.equal(projectHomeWorkspacePath('PROJECT A'), '/projects/PROJECT%20A/overview');
  assert.deepEqual(parseWorkspacePath(projectHomeWorkspacePath('PROJECT A', 'structure')), { view: 'overview', projectCode: 'PROJECT A', projectTab: 'structure' });
  assert.deepEqual(parseWorkspacePath(projectHomeWorkspacePath('项目 A/中文', 'architecture', 'ARCH A/+1')), { view: 'overview', projectCode: '项目 A/中文', projectTab: 'architecture', documentCode: 'ARCH A/+1' });
  assert.deepEqual(parseWorkspacePath('/projects/A/overview?tab=unknown&document=IGNORED'), { view: 'overview', projectCode: 'A' });
  assert.deepEqual(parseWorkspacePath('/projects/A/overview?tab=structure&document=IGNORED'), { view: 'overview', projectCode: 'A', projectTab: 'structure' });
});

test('项目首页文档链接直达对应正文，保留编码与刷新定位', () => {
  const path = projectDocumentWorkspacePath('项目 A/中文', 'DOC A/+1');
  assert.deepEqual(parseWorkspacePath(path), {
    view: 'documents', projectCode: '项目 A/中文', documentCode: 'DOC A/+1',
  });
});

test('路径识别仅接受工作台页面，忽略页面锚点且无效编码不会崩溃', () => {
  for (const path of ['/', '/teams', '/account/', '/projects/PROJECT-A', ...PROJECT_SECTIONS.map(section => `/projects/PROJECT-A/${section}`)]) {
    assert.equal(isWorkspacePath(path), true, path);
  }
  for (const path of ['/api/projects/PROJECT-A', '/projects/PROJECT-A/home', '/projects/PROJECT-A/handoff', '/projects/PROJECT-A/documents/download', '/teams/TEAM-A/projects', '/assets/index.js', '/projects//board', '/projects/%ZZ/board']) {
    assert.equal(isWorkspacePath(path), false, path);
  }
  assert.deepEqual(parseWorkspacePath('/projects/%ZZ/board'), { view: 'teams' });
  assert.deepEqual(parseWorkspacePath('/projects/P/documents?document=D#installation'), { view: 'documents', projectCode: 'P', documentCode: 'D' });
  assert.equal(legacyWorkspacePath('#/projects/P/requirements?tab=documents&document=D%2B1'), '/projects/P/requirements?tab=documents&document=D%2B1');
  for (const hash of ['#installation', '#/getting-started', '#/projects/%ZZ/board', '#/api/projects/P']) assert.equal(legacyWorkspacePath(hash), null, hash);
});

test('登录及强制改密后保留当前深链接，分享链接不拼接旧页面路径', () => {
  const path = projectDocumentWorkspacePath('PROJECT-A', 'DOC A/+1');
  for (const admin of [false, true]) {
    assert.equal(workspacePathAfterLogin(`https://app.example${path}#setup`, admin), `${path}#setup`);
    assert.equal(workspacePathAfterLogin(`https://app.example/stale?old=1#${path}`, admin), path);
    assert.equal(workspacePathAfterLogin('https://app.example/teams', admin), admin ? '/admin/teams' : '/teams');
  }
  assert.equal(workspacePathAfterLogin('https://app.example/', false), '/teams');
  assert.equal(workspacePathAfterLogin('https://app.example/', true), '/admin/teams');
  assert.equal(workspacePathAfterLogin('https://app.example/unknown', false), '/teams');
  const share = requirementWorkspacePath('PROJECT-A', { documentCode: 'DOC A/+1' });
  assert.equal(workspaceShareUrl(share, 'https://app.example/projects/OLD/board?old=1#stale'),
    'https://app.example/projects/PROJECT-A/requirements?tab=documents&document=DOC+A%2F%2B1');
});

test('规范目录链接支持编码往返与预选目录创建，其他页面不接受目录动作', () => {
  const folder = '目录 A/+1';
  assert.deepEqual(parseWorkspacePath(projectFolderWorkspacePath('项目 A/中文', folder)), {
    view: 'documents', projectCode: '项目 A/中文', folderCode: folder,
  });
  assert.deepEqual(parseWorkspacePath(projectFolderWorkspacePath('PROJECT-A', folder, true)), {
    view: 'documents', projectCode: 'PROJECT-A', folderCode: folder, createDocument: true,
  });
  assert.deepEqual(parseWorkspacePath('/projects/PROJECT-A/documents?create=document'), { view: 'documents', projectCode: 'PROJECT-A' });
  assert.deepEqual(parseWorkspacePath('/projects/PROJECT-A/plan?folder=OTHER&create=document'), { view: 'plan', projectCode: 'PROJECT-A' });
});

test('已删除的项目理解链接回到同项目需求文档并丢弃旧参数', () => {
  assert.ok(!PROJECT_SECTIONS.includes('baselines'));
  assert.deepEqual(parseWorkspacePath('/projects/PROJECT-A/baselines'), {
    view: 'requirements', projectCode: 'PROJECT-A', requirementsTab: 'documents',
  });
  const legacyRoute = parseWorkspacePath('/projects/PROJECT%20A%2F%E4%B8%AD%E6%96%87/baselines?baseline=BASE+1&compare_to=current&tab=topics&document=OLD-DOC');
  assert.deepEqual(legacyRoute, {
    view: 'requirements', projectCode: 'PROJECT A/中文', requirementsTab: 'documents',
  });
  assert.equal(requirementWorkspacePath(legacyRoute.projectCode, { tab: legacyRoute.requirementsTab }),
    '/projects/PROJECT%20A%2F%E4%B8%AD%E6%96%87/requirements?tab=documents');
});

test('项目仓库管理直达链接只在本项目概览打开，可登录后恢复', async () => {
  const { projectRepositoriesWorkspacePath } = await import('../src/workspaceRouting.ts');
  const path = projectRepositoriesWorkspacePath('PROJECT/A');
  assert.equal(path, '/projects/PROJECT%2FA/overview?repositories=1');
  assert.deepEqual(parseWorkspacePath(path), { view: 'overview', projectCode: 'PROJECT/A', repositories: true });
  assert.equal(workspacePathAfterLogin(new URL(path, 'https://workspace.example'), false), path);
  for (const suffix of ['overview?repositories=0', 'overview?repositories=1&repositories=1',
    'overview?tab=architecture&repositories=1', 'other?repositories=1', 'board?repositories=1']) {
    assert.equal(parseWorkspacePath('/projects/P/' + suffix).repositories, undefined);
  }
});

test('记忆中心跳到另一项目时移除旧团队和任务，留在同项目时保留返回路径', async () => {
  const { agentContextForProject } = await import('../src/workspaceRouting.ts');
  const context = { projectCode: 'P', teamCode: 'T', agentReturnPath: '/projects/P/board?task=TASK' };
  assert.deepEqual(agentContextForProject(context, 'P'), context);
  assert.deepEqual(agentContextForProject(context, 'Q'), { projectCode: 'Q' });
  assert.deepEqual(agentContextForProject(context, undefined), {});
});

test('缺陷链接保存项目与当前报告，不接受重复、空白或无效编码', () => {
  const url = defectWorkspacePath('P/1', 'D-9');
  assert.equal(url, '/projects/P%2F1/defects?defect=D-9');
  assert.equal(workspacePathAfterLogin('https://example.test' + url, false), url);
  assert.deepEqual(parseWorkspacePath(url), { view: 'defects', projectCode: 'P/1', defectCode: 'D-9' });
  for (const bad of ['', 'D%20A', 'D&defect=D', 'D&defect=E', '../D']) {
    assert.equal(parseWorkspacePath('/projects/P/defects?defect=' + bad).defectCode, null);
  }
  assert.equal(parseWorkspacePath('/projects/P/defects').defectCode, undefined);
  assert.equal(parseWorkspacePath('/projects/P/board?defect=D').defectCode, undefined);
});

test('需求来源只定位明确编码，返回上一个议题或任务的路径始终属于当前项目', () => {
  const topic = { code: 'TOPIC-A', entryCode: 'E2', origin: 'memory' };
  const url = requirementWorkspacePath('P', { requirementCode: 'R1', topic });
  assert.equal(url, '/projects/P/requirements?tab=checklist&requirement=R1&topic=TOPIC-A&entry=E2&from=memory');
  assert.deepEqual(parseWorkspacePath(url).requirementTarget, { code: 'R1', topic });
  assert.equal(parseWorkspacePath(url).topicTarget, undefined);
  const task = requirementWorkspacePath('P', { requirementCode: 'R2', taskCode: 'T1' });
  assert.equal(task, '/projects/P/requirements?tab=checklist&requirement=R2&from_task=T1');
  assert.deepEqual(parseWorkspacePath(task).requirementTarget, { code: 'R2', taskCode: 'T1' });
  for (const suffix of ['&requirement=R2', '&tab=ideas']) assert.equal(parseWorkspacePath(task + suffix).requirementTarget, 'invalid');
  for (const code of ['..%2Fadmin', '', 'a'.repeat(81)]) {
    assert.equal(parseWorkspacePath(task.replace('R2', code)).requirementTarget, 'invalid');
    assert.deepEqual(parseWorkspacePath(task.replace('T1', code)).requirementTarget, { code: 'R2' });
  }
  assert.deepEqual(parseWorkspacePath(url + '&from_task=T1').requirementTarget, { code: 'R1' });
  assert.deepEqual(parseWorkspacePath(url + '&topic=B').requirementTarget, { code: 'R1' });
  assert.equal(parseWorkspacePath(url.replace('checklist', 'topics')).requirementTarget, undefined);
});

test('设计与协作仅回到明确的同项目来源，重复、混合与损坏的来源不推测去向', () => {
  const design = designWorkspacePath('P A', 'D1');
  assert.equal(design, '/projects/P%20A/design?prototype=D1');
  assert.deepEqual(parseWorkspacePath(design), { view: 'design', projectCode: 'P A', prototypeCode: 'D1' });
  assert.equal(parseWorkspacePath(designWorkspacePath('P')).prototypeCode, undefined);
  for (const code of ['', 'D1&prototype=D2', '%2Fother', 'a'.repeat(81)]) {
    assert.equal(parseWorkspacePath('/projects/P/design?prototype=' + code).prototypeCode, null);
  }
  for (const [key, param] of [['prototypeCode', 'from_design'], ['threadCode', 'from_thread']]) {
    const route = requirementWorkspacePath('P', { requirementCode: 'R1', [key]: 'ORIGIN' });
    assert.equal(route, '/projects/P/requirements?tab=checklist&requirement=R1&' + param + '=ORIGIN');
    assert.deepEqual(parseWorkspacePath(route).requirementTarget, { code: 'R1', [key]: 'ORIGIN' });
    for (const suffix of ['&from_task=T', '&from_design=D2', '&from_thread=TH', '&topic=TOPIC']) {
      assert.deepEqual(parseWorkspacePath(route + suffix).requirementTarget, { code: 'R1' });
    }
    assert.deepEqual(parseWorkspacePath(route.replace('ORIGIN', '..%2Fadmin')).requirementTarget, { code: 'R1' });
  }
});
