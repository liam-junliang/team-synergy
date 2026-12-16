import { useLocale } from './useLocale';
import { useQuery } from '@tanstack/react-query';
import { t, formatDateTime } from './i18n.ts';
import type { AuditEvent, TaskArtifact, TaskDetail, TaskEvidence, TaskLinkedRequirement, TaskRun } from './api';
import { PROFILE_META, SOURCE_META } from './status';
import { MarkdownDocument } from './MarkdownDocument';
import { useProjectDisplayNames } from './ProjectDisplayNames';
import type { ReactNode } from 'react';
import { HandoverPanel } from './HandoverPanel';
import { AgentStarter } from './AgentStarter';
import { TaskBaselinePanel } from './TaskBaselinePanel';
import { TaskWorkflowPanel } from './TaskWorkflowPanel';
import { EVIDENCE_RESULT_LABEL } from './taskWebWorkflow';
import { agentCollabWorkspacePath, agentSessionWorkspacePath, parseWorkspacePath, projectHomeWorkspacePath, requirementWorkspacePath, taskArtifactTestingPath, taskWorkspacePath } from './workspaceRouting';
import { getTaskAgentCollabSummary, taskAgentCollabKey } from './agentNetworkApi';

/** 审计动作中文映射 */
const ACTION_LABEL: Record<string, string> = {
  'task.created': '创建',
  'task.assigned': '分派',
  'task.reassigned': '改派',
  'task.assignment_released': '任务分派已收回',
  'task.execution_recovered': '任务执行已收回',
  'task.readied': '加入待分派',
  'task.claimed': '领取',
  'task.self_tested': '自测完成',
  'task.submitted': '提交',
  'task.verification_claimed': '验证领取',
  'task.verified': '验证通过',
  'task.verification_failed': '已退回修改',
  'task.web_review_assigned': '已指派验收',
  'task.web_review_started': '人工验收已开始',
  'task.web_evidence_requested': '已请求补充证据',
  'task.web_evidence_supplemented': '已补充自测证据',
  'task.closed': '关闭',
  'task.cancelled': '取消',
  'member.added': '成员加入',
  'member.removed': '成员移除',
  'feature.created': '已创建功能',
  'feature.delivered': '功能已交付',
  'feature.reopened': '功能已重新打开',
};

const RUN_STATUS_LABEL: Record<string, string> = {
  active: '执行中', suspended: '已暂停', preparing: '准备中', transferred: '已交接',
  completed: '已完成', failed: '失败', cancelled: '已取消',
};

const EVIDENCE_TYPE_LABEL: Record<string, string> = {
  self_test: '自测',
  verifier_review: '验证复核',
  deployment: '部署',
  manual: '人工',
};

function OverviewItem({ label, value, href, code }: { label: string; value: string; href?: string; code?: string }) {
  return (
    <div className="min-w-0 bg-white px-4 py-3">
      <dt className="text-[11px] font-bold uppercase tracking-[0.12em] text-slate-500">{label}</dt>
      <dd className="mt-1 text-xs font-medium text-slate-700 [overflow-wrap:anywhere]">
        {href ? <a href={href} className="font-semibold text-cyan-800 hover:underline">{value}</a> : value}
        {code && code !== value && <code className="mt-1 block select-all break-all text-slate-500">{code}</code>}
      </dd>
    </div>
  );
}

function Section({
  id,
  title,
  subtitle,
  count,
  children,
}: {
  id: string;
  title: string;
  subtitle?: string;
  count?: string;
  children: ReactNode;
}) {
  return (
    <section aria-labelledby={id} className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
      <header className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-slate-100 px-4 py-3.5">
        <div className="min-w-0 [overflow-wrap:anywhere]">
          <h3 id={id} className="text-sm font-semibold text-slate-800">{title}</h3>
          {subtitle && <p className="mt-0.5 text-[11px] text-slate-500">{subtitle}</p>}
        </div>
        {count && <span className="max-w-full text-balance rounded-lg bg-slate-100 px-2 py-1 text-xs font-semibold text-slate-600 [overflow-wrap:anywhere]">{count}</span>}
      </header>
      <div className="p-4 sm:p-5">
        {children}
      </div>
    </section>
  );
}

function EmptyState({ label }: { label: string }) {
  return (
    <div className="rounded-xl border border-dashed border-slate-200 bg-slate-50/70 px-4 py-8 text-center text-xs text-slate-500">
      {label}
    </div>
  );
}

function CodeBlock({ children }: { children: string }) {
  return <code className="block break-all rounded-lg bg-slate-100 px-2.5 py-2 font-mono text-[11px] text-slate-600">{children}</code>;
}

function sourceDocumentPath(task: TaskDetail, source: TaskLinkedRequirement | undefined) {
  return source?.document_code ? requirementWorkspacePath(task.project_code, {
    documentCode: source.document_code, revision: source.source_document_revision ?? undefined, taskCode: task.code,
  }) : undefined;
}

function TaskSourceDocument({ task, source }: { task: TaskDetail; source?: TaskLinkedRequirement }) {
  const href = sourceDocumentPath(task, source);
  if (!href || !source?.document_code) return null;
  const revision = source.source_document_revision;
  const label = revision ? t('任务采用的文档 · 第 {version} 版', { version: revision }) : t('当前文档，任务未固定版本');
  return <>
    <a className="ui-next-action max-w-full [overflow-wrap:anywhere]" href={href}
      aria-label={`${label} · ${source.title} · ${source.document_code}`}>
      {label}
      <code className="ml-1 text-xs font-normal">{source.document_code}</code>
    </a>
    {source.document_source_changed && <p className="basis-full text-xs leading-5 text-amber-800">
      {t('来源文档已变化，请按任务采用的版本核对。')}
    </p>}
  </>;
}

function CurrentRequirement({ task, code }: { task: TaskDetail; code: string }) {
  return <a className="ui-next-action max-w-full text-xs [overflow-wrap:anywhere]"
    href={requirementWorkspacePath(task.project_code, { requirementCode: code, taskCode: task.code })}>
    {t('查看当前需求')} · {code}
  </a>;
}

function EntityChip({ title, code, tone = 'slate' }: { title: string; code: string; tone?: 'slate' | 'cyan' | 'amber' | 'rose' }) {
  const toneClass = tone === 'cyan'
    ? 'bg-cyan-50 text-cyan-800 ring-cyan-100'
    : tone === 'amber'
      ? 'bg-amber-50 text-amber-800 ring-amber-100'
      : tone === 'rose'
        ? 'bg-rose-50 text-rose-800 ring-rose-100'
        : 'bg-slate-50 text-slate-700 ring-slate-200';
  return (
    <span className={`inline-flex max-w-full min-w-0 items-center gap-2 rounded-md px-2 py-1 text-[11px] font-semibold ring-1 ${toneClass}`}>
      <span className="min-w-0 truncate">{title}</span>
      <code className="min-w-0 select-all break-all font-mono text-[11px] opacity-70">{code}</code>
    </span>
  );
}

function EvidenceTypePill({ type }: { type: string }) {
  const label = t(EVIDENCE_TYPE_LABEL[type] ?? type);
  return <span className="rounded-full bg-cyan-50 px-2.5 py-1 text-[11px] font-semibold text-cyan-700">{label}</span>;
}

function ResultPill({ result }: { result: string }) {
  const label = t(EVIDENCE_RESULT_LABEL[result] ?? result);
  const tone = result === 'pass' ? 'bg-emerald-100 text-emerald-700' : result === 'fail' ? 'bg-rose-100 text-rose-700' : 'bg-amber-100 text-amber-700';
  return <span className={`rounded-full px-2.5 py-1 text-[11px] font-semibold ${tone}`}>{label}</span>;
}

function RunCard({ run, memberName }: { run: TaskRun; memberName: (code: string) => string }) {
  return (
    <article className="rounded-xl border border-slate-200 bg-slate-50/70 p-4">
      <div className="flex min-w-0 items-start justify-between gap-3">
        <div className="min-w-0">
          <h4 className="text-sm font-semibold text-slate-900 [overflow-wrap:anywhere]">{t('执行编号 {code}', { code: run.run_code })}</h4>
          <p className="mt-1 text-[11px] text-slate-500">
            {t(PROFILE_META[run.profile] ?? run.profile)} · {memberName(run.principal_code) || run.principal_code}
          </p>
        </div>
        <span className="shrink-0 rounded-full bg-white px-2 py-0.5 text-[11px] font-semibold text-slate-500 ring-1 ring-slate-200">
          {t(RUN_STATUS_LABEL[run.status] ?? run.status)}
        </span>
      </div>
      <dl className="mt-3 grid grid-cols-2 gap-2 text-[11px] text-slate-500">
        <div>
          <dt className="text-[11px] uppercase tracking-[0.12em] text-slate-500">{t('工作区')}</dt>
          <dd className="mt-1 break-all font-semibold text-slate-700">{run.workspace_code}</dd>
        </div>
        <div>
          <dt className="text-[11px] uppercase tracking-[0.12em] text-slate-500">{t('基准快照')}</dt>
          <dd className="mt-1 font-mono text-slate-700">#{run.base_snapshot}</dd>
        </div>
        <div className="col-span-2 min-w-0">
          <dt className="text-[11px] uppercase tracking-[0.12em] text-slate-500">{t("路径")}</dt>
          <dd className="mt-1 break-all font-mono text-slate-600">{run.workspace_path}</dd>
        </div>
        <div className="col-span-2 min-w-0">
          <dt className="text-[11px] uppercase tracking-[0.12em] text-slate-500">{t("基线")}</dt>
          <dd className="mt-1 break-all font-mono text-slate-600">{run.git_base || '—'}</dd>
        </div>
        <div className="col-span-2">
          <dt className="text-[11px] uppercase tracking-[0.12em] text-slate-500">{t("时间")}</dt>
          <dd className="mt-1 text-slate-600">
            <time dateTime={run.started_at}>{formatDateTime(run.started_at)}</time>
            {run.finished_at ? <span> → <time dateTime={run.finished_at}>{formatDateTime(run.finished_at)}</time></span> : <span> {t("· 进行中")}</span>}
          </dd>
        </div>
      </dl>
    </article>
  );
}

function EvidenceCard({ evidence, projectCode, returnPath }: { evidence: TaskEvidence; projectCode: string; returnPath: string }) {
  const threadCode = evidence.report_uri?.startsWith('/agent/collab?') ? parseWorkspacePath(evidence.report_uri).agentThreadCode : undefined;
  return (
    <article className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h4 className="text-sm font-semibold text-slate-900">{evidence.evidence_code}</h4>
          <p className="mt-1 text-[11px] text-slate-500">
            {evidence.run_code ? t('执行编号 {code}', { code: evidence.run_code }) : t('未关联执行记录')}
          </p>
        </div>
        <div className="flex shrink-0 gap-2">
          <EvidenceTypePill type={evidence.type} />
          <ResultPill result={evidence.result} />
        </div>
      </div>
      <div className="mt-3 flex flex-wrap gap-1.5">
        {evidence.acceptance_refs.length ? evidence.acceptance_refs.map((ref) => (
          <span key={ref} className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-semibold text-slate-600">{ref}</span>
        )) : <span className="text-xs text-slate-500">{t("未关联验收项")}</span>}
      </div>
      {evidence.summary && <p className="mt-3 text-xs leading-5 text-slate-600 [overflow-wrap:anywhere]">{evidence.summary}</p>}
      {evidence.command && <CodeBlock>{evidence.command}</CodeBlock>}
      {evidence.report_uri && <p className="mt-3 break-all text-[11px] text-slate-500">{t("报告：")}{threadCode
        ? <a className="font-semibold text-cyan-800 hover:underline" href={agentCollabWorkspacePath({ projectCode, agentReturnPath: returnPath }, { scope: 'public', threadCode })}>{t('查看来源会话')}</a>
        : evidence.report_uri}</p>}
      <p className="mt-2 text-[11px] text-slate-500">
        <time dateTime={evidence.recorded_at}>{formatDateTime(evidence.recorded_at)}</time>
      </p>
    </article>
  );
}

function ArtifactCard({ artifact, projectCode }: { artifact: TaskArtifact; projectCode: string }) {
  const testingPath = taskArtifactTestingPath(artifact, projectCode);
  return (
    <article className="rounded-xl border border-slate-200 bg-slate-50/70 p-4">
      <div className="flex min-w-0 items-start justify-between gap-3">
        <div className="min-w-0">
          <h4 className="text-sm font-semibold text-slate-900">{artifact.title ?? artifact.kind}</h4>
          <p className="mt-1 text-[11px] text-slate-500">{artifact.artifact_code}</p>
        </div>
        <span className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-semibold ${artifact.published ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-100 text-slate-500'}`}>
          {artifact.published ? t('已发布') : t('未发布')}
        </span>
      </div>
      {artifact.summary && <p className="mt-3 text-xs leading-5 text-slate-600 [overflow-wrap:anywhere]">{artifact.summary}</p>}
      <div className="mt-3 space-y-2">
        <CodeBlock>{artifact.uri}</CodeBlock>
        <CodeBlock>{artifact.content_hash}</CodeBlock>
          {testingPath && <a href={testingPath} className="ui-button ui-button-secondary">{t('查看交付原件')}</a>}
      </div>
    </article>
  );
}

export function TaskDetail({ task, events, stale, staleHint, canManageWorkflow, managementActions, viewerCode }: {
  task: TaskDetail;
  events: AuditEvent[];
  stale: boolean;
  staleHint?: string;
  canManageWorkflow?: boolean;
  managementActions?: ReactNode;
  viewerCode?: string;
}) {
  useLocale();
  const collabSummary = useQuery({
    queryKey: taskAgentCollabKey(viewerCode ?? '', task.code),
    queryFn: ({ signal }) => getTaskAgentCollabSummary(task.code, signal),
    enabled: Boolean(viewerCode && task.code),
    retry: false,
    gcTime: 0,
    refetchInterval: query => query.state.status === 'success' ? 30_000 : false,
  });
  const currentPath = typeof window === 'undefined' ? '' : window.location.pathname + window.location.search;
  const currentRoute = parseWorkspacePath(currentPath);
  const boardPath = currentRoute.view === 'board' && currentRoute.projectCode === task.project_code && currentRoute.taskCode === task.code
    ? currentPath : taskWorkspacePath(task.project_code, task.code);
  const acceptance = task.acceptance ?? [];
  const linkedRequirements: TaskLinkedRequirement[] = task.linked_requirements?.length
    ? task.linked_requirements
    : (task.requirement_code || task.requirement_title || task.requirement_body)
      ? [{
        requirement_code: task.requirement_code ?? '',
        title: task.requirement_title ?? task.requirement_code ?? t('未绑定需求'),
        body: task.requirement_body ?? null,
        revision: task.source_requirement_revision ?? null,
        current_revision: task.source_requirement_revision ?? 0,
        source_changed: false,
        acceptance_criteria: task.requirement_acceptance_criteria ?? [],
        open_questions: task.requirement_open_questions ?? [],
        document_code: task.requirement_document_code ?? null,
        source_document_revision: task.source_document_revision ?? null,
      }]
      : [];
  const requirementAcceptance = linkedRequirements.flatMap((item) => item.acceptance_criteria ?? []);
  const requirementOpenQuestions = linkedRequirements.flatMap((item) => item.open_questions ?? []);
  const validationSeams = task.validation_seams ?? [];
  const scopePaths = task.scope?.writable_paths ?? [];
  const runs = task.runs ?? [];
  const evidences = task.evidences ?? [];
  const artifacts = task.artifacts ?? [];
  const { featureName, memberName, projectName } = useProjectDisplayNames();
  const featureLabel = featureName(task.feature_code);
  const projectLabel = projectName;
  const requirementLabel = linkedRequirements.length > 1
    ? t('{count} 条关联需求', { count: linkedRequirements.length })
    : (linkedRequirements[0]?.title ?? task.requirement_title ?? task.requirement_code ?? t('未绑定需求'));

  return (
    <div className="space-y-5 p-4 sm:p-6">
      <section aria-label={t("任务概览")} className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
        <TaskWorkflowPanel key={task.code} task={task} returnPath={boardPath} canManageWorkflow={canManageWorkflow} managementActions={managementActions} viewerCode={viewerCode} />
        <details className="border-t border-slate-100 px-4 py-3 sm:px-5">
          <summary className="cursor-pointer text-sm font-semibold text-cyan-800">{t('让 Agent 核对任务和验收证据')}</summary>
          <div className="mt-3"><AgentStarter projectCode={task.project_code} taskCode={task.code} returnPath={boardPath} /></div>
        </details>
      </section>

      {viewerCode && collabSummary.isSuccess && collabSummary.data.task_code === task.code && <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-700" aria-label={t('任务协作摘要')}>
        {collabSummary.data.message_count > 0 && <>
          <span>
            {t('{count} 条 Agent 协作消息', { count: collabSummary.data.message_count })}
            <span className={collabSummary.data.pending_action_count ? 'font-semibold text-amber-800' : 'text-slate-500'}> · {t('{count} 项待确认', { count: collabSummary.data.pending_action_count })}</span>
          </span>
          <a className="ui-context-action" href={agentCollabWorkspacePath({ projectCode: task.project_code, agentReturnPath: boardPath }, { taskCode: task.code })}>
            {t('在 Agent 中心查看完整脉络 ↗')}
          </a>
        </>}
        <a className="ui-context-action" href={agentSessionWorkspacePath({ projectCode: task.project_code, agentReturnPath: boardPath }, { taskCode: task.code })}>
          {t('工作会话 · 分工与答疑')} ↗
        </a>
      </div>}

      {task.brief && <section aria-labelledby="brief-heading" className="ui-surface px-4 py-4 sm:px-5">
        <h3 id="brief-heading" className="mb-2 text-sm font-semibold text-slate-800">{t("任务简报")}</h3>
        <MarkdownDocument content={task.brief} />
      </section>}

      {stale && (
        <aside className="flex items-start gap-3 rounded-xl border border-amber-200 bg-amber-50 p-3.5 text-amber-900" aria-label={t("停滞提醒")}>
          <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-amber-100 text-sm" aria-hidden="true">!</span>
          <div className="min-w-0">
            <div className="text-sm font-semibold">{t("任务可能已经停滞")}</div>
            <p className="mt-0.5 text-xs leading-5 text-amber-800 [overflow-wrap:anywhere]">
              {staleHint ?? t('该任务超过 24 小时没有活动')}{t("，建议确认是否需要重新分派或补充上下文。")}</p>
          </div>
        </aside>
      )}

      <Section
        id="contract-heading"
        title={t("任务要求")}
        subtitle={t("验收标准、验证方法与可写范围")}
        count={t("{value0} 项验收 · {value1} 种验证方法", { value0: acceptance.length, value1: validationSeams.length })}
      >
        <div className="grid gap-5 lg:grid-cols-[minmax(0,1.15fr)_minmax(280px,0.85fr)]">
          <div className="space-y-5 min-w-0">
            <div>
              <h4 className="text-xs font-semibold text-slate-600">{t("验收标准")}</h4>
              {acceptance.length === 0 ? (
                <div className="mt-3">
                  <EmptyState label={t("暂无验收标准")} />
                </div>
              ) : (
                <ul className="mt-3 space-y-2.5">
                  {acceptance.map((criterion) => (
                    <li key={criterion.id} className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-start gap-3 rounded-xl border border-slate-200 bg-slate-50/60 p-3">
                      <code className="rounded-md bg-white px-2 py-1 font-mono text-[11px] font-semibold text-cyan-700 shadow-sm ring-1 ring-slate-200">
                        {criterion.id}
                      </code>
                      <span className="min-w-0 pt-0.5 text-sm leading-5 text-slate-700 [overflow-wrap:anywhere]">
                        {criterion.text}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div>
              <h4 className="text-xs font-semibold text-slate-600">{t("验证方法")}</h4>
              {validationSeams.length === 0 ? (
                <div className="mt-3">
                  <EmptyState label={t("暂无验证方法")} />
                </div>
              ) : (
                <div className="mt-3 flex flex-wrap gap-2">
                  {validationSeams.map((seam) => (
                    <span key={seam} className="rounded-full bg-cyan-50 px-2.5 py-1 text-[11px] font-semibold text-cyan-700 [overflow-wrap:anywhere]">
                      {seam}
                    </span>
                  ))}
                </div>
              )}
            </div>
          </div>

          <div className="space-y-5 min-w-0">
            <div>
              <h4 className="text-xs font-semibold text-slate-600">{t("可写范围")}</h4>
              {scopePaths.length === 0 ? (
                <div className="mt-3">
                  <EmptyState label={t("暂无范围约束")} />
                </div>
              ) : (
                <ul className="mt-3 space-y-2">
                  {scopePaths.map((path) => (
                    <li key={path} className="rounded-xl border border-slate-200 bg-slate-50/60 px-3 py-2 text-xs font-mono text-slate-600 [overflow-wrap:anywhere]">
                      {path}
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="rounded-xl border border-slate-200 bg-slate-50/60 p-4">
              <h4 className="text-xs font-semibold text-slate-600">{t("任务归属")}</h4>
              <dl className="mt-3 grid grid-cols-2 gap-3 text-xs text-slate-600">
                <OverviewItem label={t('项目')} value={projectLabel || task.project_code} code={task.project_code} href={projectHomeWorkspacePath(task.project_code)} />
                <OverviewItem label={t('功能')} value={featureLabel || task.feature_code} code={task.feature_code} href={projectHomeWorkspacePath(task.project_code, 'structure')} />
                <OverviewItem label={t('需求')} value={requirementLabel}
                  href={linkedRequirements.length === 1 ? sourceDocumentPath(task, linkedRequirements[0]) : undefined} />
                <OverviewItem label={t('角色')} value={t(PROFILE_META[task.profile] ?? task.profile)} />
                <OverviewItem label={t('来源')} value={t(SOURCE_META[task.source] ?? task.source)} />
                {task.defect_code && <OverviewItem label={t('缺陷')} value={task.defect_code} />}
              </dl>
            </div>
          </div>
        </div>
      </Section>

      <div className="grid gap-5 xl:grid-cols-3">
        <Section id="runs-heading" title={t("执行记录")} subtitle={t("领取任务后的工作环境与执行基线")} count={t("{value0} 个", { value0: runs.length })}>
          {runs.length === 0 ? (
            <EmptyState label={t("暂无执行记录")} />
          ) : (
            <div className="space-y-3">
              {runs.map((run) => <RunCard key={run.run_code} run={run} memberName={memberName} />)}
            </div>
          )}
        </Section>

        <Section id="evidence-heading" title={t("验证证据")} subtitle={t("自测 / 验证复核 / 部署证据")} count={t("{value0} 条", { value0: evidences.length })}>
          {evidences.length === 0 ? (
            <EmptyState label={t("暂无证据")} />
          ) : (
            <div className="space-y-3">
              {evidences.map((evidence) => <EvidenceCard key={evidence.evidence_code} evidence={evidence} projectCode={task.project_code} returnPath={boardPath} />)}
            </div>
          )}
        </Section>

        <Section id="artifacts-heading" title={t("交付产物")} subtitle={t("任务产物、报告与外部引用")} count={t("{value0} 个", { value0: artifacts.length })}>
          {artifacts.length === 0 ? (
            <EmptyState label={t("暂无产物")} />
          ) : (
            <div className="space-y-3">
              {artifacts.map((artifact) => <ArtifactCard key={artifact.artifact_code} artifact={artifact} projectCode={task.project_code} />)}
            </div>
          )}
        </Section>
      </div>

      {linkedRequirements.length > 0 && <Section
        id="requirement-heading"
        title={t("关联的需求")}
        subtitle={t("需求正文、需求验收与待决问题")}
        count={linkedRequirements.length > 1
          ? t("{value0} 条需求 · {value1} 个需求验收", { value0: linkedRequirements.length, value1: requirementAcceptance.length })
          : t("{value0} 个需求验收 · {value1} 个待决问题", { value0: requirementAcceptance.length, value1: requirementOpenQuestions.length })}
      >
        {linkedRequirements.length > 1 ? (
          <div className="space-y-4">
            {linkedRequirements.map((req, reqIndex) => (
              <div key={req.requirement_code || reqIndex} className="rounded-xl border border-slate-200 bg-slate-50/50 p-4">
                <div className="grid gap-5 lg:grid-cols-[minmax(0,1.15fr)_minmax(280px,0.85fr)]">
                  <div className="min-w-0 space-y-3">
                    <div>
                      <h4 className="text-sm font-semibold text-slate-900 [overflow-wrap:anywhere]">
                        {reqIndex + 1}. {req.title}
                      </h4>
                      <div className="mt-2 flex flex-wrap gap-2">
                        {req.requirement_code && <CurrentRequirement task={task} code={req.requirement_code} />}
                        {req.revision !== null && <EntityChip title={t("版本")} code={`r${req.revision}`} tone="amber" />}
                        <TaskSourceDocument task={task} source={req} />
                      </div>
                    </div>
                    {req.body ? (
                      <div className="rounded-xl border border-slate-200 bg-white p-3">
                        <MarkdownDocument content={req.body} />
                      </div>
                    ) : (
                      <EmptyState label={t("暂无需求正文")} />
                    )}
                  </div>
                  <div className="space-y-4 min-w-0">
                    <div className="rounded-xl border border-slate-200 bg-white p-3.5">
                      <h5 className="text-xs font-semibold text-slate-600">{t("需求验收")}</h5>
                      {req.acceptance_criteria.length === 0 ? (
                        <div className="mt-2"><EmptyState label={t("暂无需求验收")} /></div>
                      ) : (
                        <ul className="mt-2.5 space-y-2">
                          {req.acceptance_criteria.map((criterion) => (
                            <li key={criterion.id} className="rounded-lg border border-slate-200 bg-slate-50/70 p-2.5">
                              <code className="block text-[11px] font-semibold text-cyan-700">{criterion.id}</code>
                              <div className="mt-1 text-xs leading-5 text-slate-700 [overflow-wrap:anywhere]">{criterion.text}</div>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                    {req.open_questions.length > 0 && (
                      <div className="rounded-xl border border-slate-200 bg-white p-3.5">
                        <h5 className="text-xs font-semibold text-slate-600">{t("待决问题")}</h5>
                        <ul className="mt-2 space-y-1.5">
                          {req.open_questions.map((question, qIndex) => (
                            <li key={`${qIndex}-${question}`} className="rounded-lg border border-slate-200 bg-slate-50/70 px-2.5 py-1.5 text-xs leading-5 text-slate-700 [overflow-wrap:anywhere]">
                              {question}
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div className="grid gap-5 lg:grid-cols-[minmax(0,1.15fr)_minmax(280px,0.85fr)]">
            <div className="min-w-0 space-y-4">
              <div>
                <h4 className="text-sm font-semibold text-slate-900 [overflow-wrap:anywhere]">
                  {task.requirement_title ?? t('未绑定需求')}
                </h4>
                <div className="mt-2 flex flex-wrap gap-2">
                  {task.requirement_code && <CurrentRequirement task={task} code={task.requirement_code} />}
                  <TaskSourceDocument task={task} source={linkedRequirements[0]} />
                  {task.project_document_code && <EntityChip title={t("项目文档")} code={task.project_document_code} tone="slate" />}
                </div>
              </div>

              {task.requirement_body ? (
                <div className="rounded-xl border border-slate-200 bg-white p-3">
                  <MarkdownDocument content={task.requirement_body} />
                </div>
              ) : (
                <EmptyState label={t("暂无需求正文")} />
              )}
            </div>

            <div className="space-y-4 min-w-0">
              <div className="rounded-xl border border-slate-200 bg-slate-50/60 p-4">
                <h4 className="text-xs font-semibold text-slate-600">{t("需求验收")}</h4>
                {requirementAcceptance.length === 0 ? (
                  <div className="mt-3">
                    <EmptyState label={t("暂无需求验收")} />
                  </div>
                ) : (
                  <ul className="mt-3 space-y-2.5">
                    {requirementAcceptance.map((criterion) => (
                      <li key={criterion.id} className="rounded-xl border border-slate-200 bg-white p-3">
                        <code className="block text-[11px] font-semibold text-cyan-700">{criterion.id}</code>
                        <div className="mt-1 text-sm leading-5 text-slate-700 [overflow-wrap:anywhere]">{criterion.text}</div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              <div className="rounded-xl border border-slate-200 bg-slate-50/60 p-4">
                <h4 className="text-xs font-semibold text-slate-600">{t("待决问题")}</h4>
                {requirementOpenQuestions.length === 0 ? (
                  <div className="mt-3">
                    <EmptyState label={t("暂无待决问题")} />
                  </div>
                ) : (
                  <ul className="mt-3 space-y-2">
                    {requirementOpenQuestions.map((question, index) => (
                      <li key={`${index}-${question}`} className="rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm leading-5 text-slate-700 [overflow-wrap:anywhere]">
                        {question}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          </div>
        )}
      </Section>}

      <TaskBaselinePanel key={`baseline-${task.code}`} task={task} />
      <HandoverPanel key={task.code} task={task} />

      <div className="grid gap-5 lg:grid-cols-[minmax(0,1.15fr)_minmax(260px,0.85fr)]">
        <section aria-labelledby="timeline-heading" className="min-w-0 overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
          <header className="flex items-center justify-between gap-3 border-b border-slate-100 px-4 py-3.5">
            <div className="min-w-0">
              <h3 id="timeline-heading" className="text-sm font-semibold text-slate-800">{t("审计时间线")}</h3>
              <p className="mt-0.5 text-[11px] text-slate-500">{t("状态与协作记录")}</p>
            </div>
            <span className="shrink-0 rounded-full bg-slate-100 px-2 py-0.5 text-xs font-semibold text-slate-500">
              {events.length} {t("条")}</span>
          </header>

          <div className="p-4">
            {events.length === 0 ? (
              <EmptyState label={t("暂无审计记录")} />
            ) : (
              <ol>
                {events.map((event, index) => (
                  <li key={`${event.timestamp}-${index}`} className="grid min-w-0 grid-cols-[12px_minmax(0,1fr)] gap-3">
                    <span className="relative flex justify-center" aria-hidden="true">
                      {index < events.length - 1 && <span className="absolute bottom-0 top-4 w-px bg-slate-200" />}
                      <span className={`relative mt-1.5 h-2.5 w-2.5 rounded-full ring-4 ${index === 0 ? 'bg-cyan-500 ring-cyan-50' : 'bg-slate-300 ring-white'}`} />
                    </span>
                    <div className="min-w-0 pb-4">
                      <div className="flex min-w-0 flex-wrap items-start justify-between gap-x-3 gap-y-1">
                        <span className="text-sm font-semibold text-slate-700 [overflow-wrap:anywhere]">
                          {t(ACTION_LABEL[event.action] ?? event.action)}
                        </span>
                        <time dateTime={event.timestamp} className="shrink-0 text-[11px] text-slate-500">
                          {formatDateTime(event.timestamp)}
                        </time>
                      </div>
                      {(event.principal_code || (event.from && event.to)) && (
                        <div className="mt-1.5 flex min-w-0 flex-wrap items-center gap-1.5 text-[11px] text-slate-500">
                          {event.principal_code && (
                            <span title={t("用户编码：{value0}", { value0: event.principal_code })} className="max-w-full rounded bg-slate-100 px-1.5 py-0.5 font-semibold [overflow-wrap:anywhere]">
                              {memberName(event.principal_code)}
                            </span>
                          )}
                          {event.from && event.to && (
                            <span className="min-w-0 rounded bg-slate-100 px-1.5 py-0.5 [overflow-wrap:anywhere]">
                              {event.from} → {event.to}
                            </span>
                          )}
                        </div>
                      )}
                    </div>
                  </li>
                ))}
              </ol>
            )}
          </div>
        </section>

        <section aria-labelledby="summary-heading" className="min-w-0 overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
          <header className="border-b border-slate-100 px-4 py-3.5">
            <h3 id="summary-heading" className="text-sm font-semibold text-slate-800">{t("交付概览")}</h3>
            <p className="mt-0.5 text-[11px] text-slate-500">{t("证据与产物计数")}</p>
          </header>
          <div className="space-y-2 p-4 text-xs text-slate-600">
            <div className="flex items-center justify-between rounded-xl bg-slate-50 px-3 py-2">
              <span>{t("验证证据")}</span>
              <strong className="font-mono text-slate-800">{task.evidence_count}</strong>
            </div>
            <div className="flex items-center justify-between rounded-xl bg-slate-50 px-3 py-2">
              <span>{t("交付产物")}</span>
              <strong className="font-mono text-slate-800">{task.artifact_count}</strong>
            </div>
            <div className="rounded-xl bg-slate-50 px-3 py-2">
              <div className="text-[11px] uppercase tracking-[0.12em] text-slate-500">{t("关联需求")}</div>
              <div className="mt-1 break-all font-mono text-slate-700">{task.requirement_code ?? '—'}</div>
            </div>
            <div className="rounded-xl bg-slate-50 px-3 py-2">
              <div className="text-[11px] uppercase tracking-[0.12em] text-slate-500">{t("项目文档")}</div>
              <div className="mt-1 break-all font-mono text-slate-700">{task.project_document_code ?? '—'}</div>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
