import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState, type MouseEvent } from 'react';
import { AgentStarter, safeCode } from './AgentStarter';
import { CopyCommand } from './SkillShared';
import type { ProjectSummary } from './api';
import { t, type Locale } from './i18n';
import { handleMarkdownAnchorClick, MarkdownDocument } from './MarkdownDocument';
import { useLocale } from './useLocale';
import { agentFleetWorkspacePath, type WorkspaceRoute } from './workspaceRouting';

type GuideHeading = { id: string; title: string };
type GuideChapter = GuideHeading & { sections: GuideHeading[] };

function guideMarkdownPath(locale: Locale): string {
  return `/agent/guide.${locale}.md`;
}

export async function readAgentGuide(locale: Locale, signal?: AbortSignal): Promise<string> {
  const response = await fetch(guideMarkdownPath(locale), {
    signal,
    credentials: 'omit',
    redirect: 'error',
    headers: { Accept: 'text/markdown, text/plain' },
  });
  if (!response.ok || response.headers.get('content-type')?.includes('text/html')) {
    throw new Error('agent_guide_unavailable');
  }
  const content = await response.text();
  if (!content.trim()) throw new Error('agent_guide_unavailable');
  return content;
}

export function applyGuideProjectCode(content: string, projectCode?: string): string {
  const code = safeCode(projectCode);
  return code ? content.replace(/\bPROJECT_CODE\b/g, () => code) : content;
}

export function buildConciseAgentGuidePrompt(locale: Locale, projectCode?: string): string {
  const code = safeCode(projectCode) || 'PROJECT_CODE';
  if (locale === 'en-US') {
    return [
      `# Team Synergy Agent Quick Brief (Project: ${code})`,
      '',
      'Start read-only. Stop on a project or identity mismatch. Ask before any changes. These examples do not authorize execution.',
      '1. Verify connection & environment:',
      '   - Connector: `get_connection_context {}`, `list_projects {}`',
      `   - Check firstRead in get_connection_context. Use search_tools {"projectCode":"${code}","query":"get_project_delivery_brief","includeSchema":true} for the permitted input.`,
      `   - Read my work: tsp tools call get_project_delivery_brief --project ${code}`,
      '   - CLI: `tsp doctor`, `tsp auth whoami` (add `--timing` for per-stage latency)',
      '2. Read materials & Wiki knowledge graph:',
      `   - Connector: \`list_project_materials {"projectCode":"${code}","limit":10}\`, \`query_project_wiki_graph {"projectCode":"${code}","query":"KEYWORD"}\``,
      `   - CLI: \`tsp docs index --project ${code} --limit 10\`, \`tsp docs graph --project ${code} --query KEYWORD\``,
      '3. Claim/attach & deliver tasks:',
      `   - List: \`tsp task list --project ${code} --assigned-to me\``,
      '   - Check `tsp task status TASK_CODE` and `tsp task workflow TASK_CODE` first. Use the assigned profile. HTTP claim_task only supports builder. The examples below use a builder task.',
      '   - New worktree: `tsp task claim TASK_CODE --profile builder --repo "REPO_PATH"`',
      '   - Existing worktree: `tsp task attach TASK_CODE --profile builder --workspace .`',
      '   - Submit: `tsp task submit TASK_CODE --run-code BUILDER_RUN ...`',
      '4. Revise requirement docs & requirements:',
      '   - Doc: `tsp requirement-doc revise DOC_CODE --body-file doc.md --change "SUMMARY"`',
      '   - Item (partial update): `tsp requirement update REQ_CODE --body-file req.md`',
      '5. Independent verification:',
      '   - Continue any existing Web review in the assigned workflow. Start a separate verifier run only if required.',
      '   - `tsp task claim TASK_CODE --profile verifier --repo "REVIEW_REPO_PATH"` -> `tsp task verify TASK_CODE ...`',
      '   - Inspect memory and capture records under Agent Center → Memory (`/agent/memory`).',
    ].join('\n');
  }
  return [
    `# Team Synergy Agent 精简指引（项目：${code}）`,
    '',
    '先只读检查。身份或项目不符时请停止。示例仅供参考，任何写入或执行都需另行确认。',
    '1. 核对连接与环境：',
    '   - Connector：`get_connection_context {}`、`list_projects {}`',
    `   - 按 get_connection_context 返回的 firstRead 选入口。用 search_tools {"projectCode":"${code}","query":"get_project_delivery_brief","includeSchema":true} 核对参数。`,
    `   - 查询我的待办用 tsp tools call get_project_delivery_brief --project ${code}`,
    '   - CLI：`tsp doctor`、`tsp auth whoami`（排查耗时可加 `--timing`）',
    '2. 查项目资料与 Wiki 知识图谱：',
    `   - Connector：\`list_project_materials {"projectCode":"${code}","limit":10}\`、\`query_project_wiki_graph {"projectCode":"${code}","query":"KEYWORD"}\``,
    `   - CLI：\`tsp docs index --project ${code} --limit 10\`、\`tsp docs graph --project ${code} --query KEYWORD\``,
    '3. 领任务与交付：',
    `   - 列表：\`tsp task list --project ${code} --assigned-to me\``,
    '   - 先查 `tsp task status TASK_CODE` 和 `tsp task workflow TASK_CODE`，以当前任务的 profile 为准。HTTP claim_task 只支持 builder。以下为研发任务示例。',
    '   - 新建工作树：`tsp task claim TASK_CODE --profile builder --repo "REPO_PATH"`',
    '   - 挂载已有工作区：`tsp task attach TASK_CODE --profile builder --workspace .`',
    '   - 提交证据：`tsp task submit TASK_CODE --run-code BUILDER_RUN ...`',
    '4. 修订需求文档与需求条目：',
    '   - 文档：`tsp requirement-doc revise DOC_CODE --body-file doc.md --change "变更说明"`',
    '   - 条目（支持部分字段更新）：`tsp requirement update REQ_CODE --body-file req.md`',
    '5. 独立验收与记忆中心：',
    '   - 已安排 Web 验收时，继续原验收流程。只有需要独立运行验收时才使用 verifier。',
    '   - 验收：`tsp task claim TASK_CODE --profile verifier --repo "REVIEW_REPO_PATH"` → `tsp task verify TASK_CODE ...`',
    '   - 记忆查看与采集记录：平台顶部「Agent 中心 → 记忆」（`/agent/memory`）。',
  ].join('\n');
}

export function AgentUsageGuide({ route, project }: { route: WorkspaceRoute; project?: ProjectSummary }) {
  const locale = useLocale();
  const sourcePath = guideMarkdownPath(locale);
  const candidateProject = project?.status === 'active' && safeCode(project.code) && project.code === route.projectCode ? project : undefined;
  const scrollRef = useRef<HTMLElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const [outline, setOutline] = useState<{ source: string; chapters: GuideChapter[] }>();
  const [active, setActive] = useState<string>();
  const [autoFillProject, setAutoFillProject] = useState(true);
  const guide = useQuery({
    queryKey: ['agent-usage-guide', locale],
    queryFn: ({ signal }) => readAgentGuide(locale, signal),
    retry: false,
  });
  const effectiveProjectCode = candidateProject && autoFillProject ? candidateProject.code : undefined;
  const renderedGuide = guide.data ? applyGuideProjectCode(guide.data, effectiveProjectCode) : undefined;
  const displayProjectCode = effectiveProjectCode ?? 'PROJECT_CODE';

  useEffect(() => {
    const scroller = scrollRef.current;
    if (!guide.data || !scroller || !bodyRef.current) return;
    const headings = Array.from(bodyRef.current.querySelectorAll<HTMLElement>('h2[id], h3[id]'));
    const chapters: GuideChapter[] = [];
    for (const element of headings) {
      const heading = { id: element.id, title: element.textContent ?? '' };
      const parent = chapters.at(-1);
      if (element.tagName === 'H3' && parent) parent.sections.push(heading);
      else chapters.push({ ...heading, sections: [] });
    }
    setOutline({ source: guide.data, chapters });

    function updateActive() {
      if (!scroller) return;
      const threshold = scroller.getBoundingClientRect().top + 80;
      let index = headings.length - 1;
      while (index > 0 && headings[index].getBoundingClientRect().top > threshold) index--;
      const bottom = scroller.scrollTop > 0 && scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2;
      setActive((bottom ? headings.at(-1) : headings[index])?.id);
    }
    let frame = window.requestAnimationFrame(updateActive);
    function scheduleUpdate() {
      window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(updateActive);
    }
    scroller.addEventListener('scroll', scheduleUpdate, { passive: true });
    window.addEventListener('resize', scheduleUpdate);
    return () => {
      scroller.removeEventListener('scroll', scheduleUpdate);
      window.removeEventListener('resize', scheduleUpdate);
      window.cancelAnimationFrame(frame);
    };
  }, [guide.data]);
  const chapters = outline?.source === guide.data ? outline?.chapters ?? [] : [];

  return <main ref={scrollRef} aria-label={t('使用指南')} className="min-h-0 min-w-0 flex-1 overflow-y-auto bg-slate-50">
    <div onClick={handleMarkdownAnchorClick} className="mx-auto grid max-w-[1280px] items-start gap-4 px-4 py-5 sm:px-6 sm:py-6 min-[900px]:grid-cols-[15rem_minmax(0,1fr)] min-[900px]:gap-5 xl:grid-cols-[18rem_minmax(0,1fr)]">
      <aside className="min-w-0 min-[900px]:sticky min-[900px]:top-4" aria-label={t('目录')}>
        <details open className="hidden max-h-[calc(100dvh-9rem)] overflow-y-auto rounded-xl border border-slate-200 bg-white shadow-sm min-[900px]:block">
          <summary className="cursor-pointer px-4 py-3 text-sm font-semibold text-slate-950">{t('目录')}</summary>
          <GuideOutline chapters={chapters} active={active} idPrefix="guide-desktop" />
        </details>
        <details className="rounded-xl border border-slate-200 bg-white shadow-sm min-[900px]:hidden">
          <summary className="cursor-pointer px-4 py-3 text-sm font-semibold text-slate-950">{t('目录')}</summary>
          <GuideOutline chapters={chapters} active={active} idPrefix="guide-mobile" closeOnNavigate />
        </details>
      </aside>
      <article className="min-w-0 rounded-2xl border border-slate-200 bg-white shadow-sm">
        <header className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 px-5 py-4 sm:px-7">
          <div className="min-w-0 space-y-1.5">
            <p className="text-sm font-semibold text-slate-950">{t('Agent 操作手册')}</p>
            {candidateProject && <div className="space-y-1.5">
              <p className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-xs text-slate-600">
                <span>{t('当前页面的候选项目')} · {candidateProject.name}</span>
                <code className="break-all text-cyan-800">{candidateProject.code}</code>
                <span>{t('通过连接工具确认后使用。')}</span>
              </p>
              <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-slate-700">
                <input type="checkbox" className="accent-cyan-700" checked={autoFillProject} onChange={event => setAutoFillProject(event.target.checked)} />
                <span>{t('用当前项目编码自动填充示例命令')}</span>
              </label>
            </div>}
          </div>
          <div className="flex flex-wrap gap-2">
            {renderedGuide && <CopyCommand compact command={buildConciseAgentGuidePrompt(locale, effectiveProjectCode)} copyLabel={t('复制精简指引给 Agent')} />}
            <a className="ui-button ui-button-secondary" href={agentFleetWorkspacePath(route, { drawer: 'connect' })}>{t('查看接入方式')}</a>
            <a className="ui-button ui-button-primary" href={sourcePath} type="text/markdown">{t('读取 Markdown')}</a>
          </div>
        </header>
        <details className="mx-5 mt-4 rounded-xl bg-slate-50 p-4 sm:mx-7">
          <summary className="cursor-pointer text-sm font-semibold">{t('给 Agent 一条指令')}</summary>
          <div className="mt-3"><AgentStarter projectCode={effectiveProjectCode} returnPath={route.agentReturnPath} /></div>
        </details>
        <div ref={bodyRef} className="mx-auto max-w-[900px] p-5 sm:p-7">
          {renderedGuide ? <>
            <section aria-label={t('30 秒按场景速查')} className="mb-6 rounded-xl border border-cyan-200/80 bg-cyan-50/40 p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-bold text-slate-900">{t('30 秒按场景速查')}</h2>
                <p className="text-xs text-slate-600">{t('按高频任务直接取用，详细规则见下方完整手册。')}</p>
              </div>
              <div className="mt-3 overflow-x-auto">
                <table className="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-cyan-200/70 text-slate-600">
                      <th className="py-1.5 pr-3 font-semibold">{t('场景')}</th>
                      <th className="py-1.5 pr-3 font-semibold">{t('推荐入口 / 命令')}</th>
                      <th className="py-1.5 font-semibold">{t('说明')}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-cyan-200/50 text-slate-700">
                    <tr>
                      <td className="py-2 pr-3 font-medium whitespace-nowrap">{t('查资料 / Wiki 图谱')}</td>
                      <td className="py-2 pr-3"><code className="break-all text-cyan-900">{`tsp docs graph --project ${displayProjectCode} --query KEYWORD`}</code></td>
                      <td className="py-2">{t('定位文档与关联关系；Connector 可用 query_project_wiki_graph。')}</td>
                    </tr>
                    <tr>
                      <td className="py-2 pr-3 font-medium whitespace-nowrap">{t('领任务并交付')}</td>
                      <td className="py-2 pr-3"><code className="break-all text-cyan-900">{`tsp task list --project ${displayProjectCode} --assigned-to me`}</code></td>
                      <td className="py-2">{t('新工作树用 task claim，已有目录用 task attach --workspace .。')}</td>
                    </tr>
                    <tr>
                      <td className="py-2 pr-3 font-medium whitespace-nowrap">{t('修订需求与文档')}</td>
                      <td className="py-2 pr-3"><code className="break-all text-cyan-900">tsp requirement update REQ_CODE --body-file req.md</code></td>
                      <td className="py-2">{t('支持部分字段更新与文件输入，修订文档用 requirement-doc revise。')}</td>
                    </tr>
                    <tr>
                      <td className="py-2 pr-3 font-medium whitespace-nowrap">{t('独立验收与排查')}</td>
                      <td className="py-2 pr-3"><code className="break-all text-cyan-900">tsp doctor / tsp --timing task status TASK_CODE</code></td>
                      <td className="py-2">{t('一键诊断本机环境与耗时；验收用 verifier Run + task verify。')}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </section>
            <MarkdownDocument content={renderedGuide} allowImages={false} copyCodeBlocks />
          </>
            : guide.isPending ? <p role="status" className="text-sm text-slate-500">{t('正在读取使用指南…')}</p>
            : <div className="flex flex-wrap items-center gap-3">
              <p role="alert" className="text-sm text-slate-700">{t('使用指南暂时无法读取。')}</p>
              <button type="button" className="ui-button ui-button-secondary" onClick={() => void guide.refetch()}>{t('重试')}</button>
            </div>}
        </div>
      </article>
    </div>
  </main>;
}

function GuideOutline({ chapters, active, idPrefix, closeOnNavigate = false }: {
  chapters: GuideChapter[];
  active?: string;
  idPrefix: string;
  closeOnNavigate?: boolean;
}) {
  const [collapsed, setCollapsed] = useState<string[]>([]);
  function closeMobileOutline(event: MouseEvent<HTMLElement>) {
    if (event.defaultPrevented || event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (!(event.target as HTMLElement).closest('a[href^="#"]')) return;
    const details = event.currentTarget.closest('details');
    if (details) details.open = false;
  }
  return <nav aria-label={t('指南章节')} onClick={closeOnNavigate ? closeMobileOutline : undefined}>
    <ul className="space-y-1 border-t border-slate-100 px-2 py-2">
      {chapters.map(chapter => {
        const expanded = !collapsed.includes(chapter.id);
        const sectionId = `${idPrefix}-${chapter.id}`;
        return <li key={chapter.id}>
          <div className="flex items-center gap-1">
            <OutlineLink heading={chapter} current={active === chapter.id || (!expanded && chapter.sections.some(section => section.id === active))} />
            {chapter.sections.length > 0 && <button type="button" aria-controls={sectionId} aria-expanded={expanded}
              aria-label={t(expanded ? '收起 {section} 的小节' : '展开 {section} 的小节', { section: chapter.title })}
              onClick={() => setCollapsed(items => expanded ? [...items, chapter.id] : items.filter(id => id !== chapter.id))}
              className="grid size-8 shrink-0 place-items-center rounded-md text-slate-600 hover:bg-slate-100 focus-visible:outline-cyan-700"
            >{expanded ? '−' : '+'}</button>}
          </div>
          {chapter.sections.length > 0 && <ul id={sectionId} hidden={!expanded} className="mb-2 ml-3.5 border-l border-slate-200 pl-1.5">
            {chapter.sections.map(section => <li key={section.id}><OutlineLink heading={section} current={active === section.id} nested /></li>)}
          </ul>}
        </li>;
      })}
    </ul>
  </nav>;
}

function OutlineLink({ heading, current, nested = false }: { heading: GuideHeading; current: boolean; nested?: boolean }) {
  return <a href={`#${encodeURIComponent(heading.id)}`} aria-current={current ? 'location' : undefined}
    className={`block min-w-0 flex-1 wrap-anywhere rounded-md px-2 py-1.5 leading-snug focus-visible:outline-cyan-700 ${nested ? 'text-xs' : 'text-sm font-semibold'} ${current ? 'bg-cyan-50 text-cyan-900' : 'text-slate-600 hover:bg-slate-50 hover:text-slate-950'}`}
  >{heading.title}</a>;
}
