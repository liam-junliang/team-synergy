import type { ReactNode } from 'react';
import { t } from './i18n';
import { agentFleetWorkspacePath, agentWorkspacePath, pluginWorkspacePath, type AgentWorkspaceContext, type PluginWorkspaceView } from './workspaceRouting';
import './resource-library.css';

const paths = {
  skill: 'M12 5.5C9 3.8 5 3.5 2.5 4.4V19c3.5-1 6.4-.5 9.5 1 3.1-1.5 6-2 9.5-1V4.4C19 3.5 15 3.8 12 5.5V20M6 9l2.5.4M6 13l2.5.4',
  plugin: 'M9 2v5m6-5v5M5 7h14v3a7 7 0 0 1-14 0ZM12 17v5',
  agent: 'M8 5h8a5 5 0 0 1 5 5v5a5 5 0 0 1-5 5H8a5 5 0 0 1-5-5v-5a5 5 0 0 1 5-5ZM12 2v3m-4 6v2m8-2v2',
  arrow: 'M4 12h16m-6-6 6 6-6 6',
  search: 'M17 10.5a6.5 6.5 0 1 1-13 0 6.5 6.5 0 1 1 13 0Zm-2 4.8 5 5',
  download: 'M12 3v12m-5-5 5 5 5-5M4 15v4a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-4',
  folder: 'M3 18V6a2 2 0 0 1 2-2h5l3 3h6a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2ZM3 11h18',
};

export function LibraryIcon({ name, size = 17 }: { name: keyof typeof paths; size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="shrink-0"><path d={paths[name]} /></svg>;
}

function LibraryArt({ plugins }: { plugins: boolean }) {
  return <svg className="resource-art" aria-hidden="true" viewBox="0 0 236 128" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round">
    <ellipse cx="120" cy="64" rx="113" ry="32" transform="rotate(-18 120 64)" strokeDasharray="3 6" opacity=".38" />
    <g opacity=".65" strokeLinecap="round"><path d="M46 29v13m-6.5-6.5h13m133 46v16m-8-8h16M147 16v8m-4-4h8" />
      <circle cx="36" cy="68" r="3.5" fill="white" /><circle cx="203" cy="39" r="3" fill="currentColor" />
    </g>
    <g transform="translate(117 65) rotate(-12)">
      <rect x="-49" y="-37" width="75" height="77" rx="13" fill="currentColor" opacity=".16" />
      <rect x="-43" y="-42" width="75" height="77" rx="13" fill="white" />
      <path d="M-32-30h23M-32-23h42M-32-16h32" opacity=".5" />
    </g>
    <g transform="translate(130 65) rotate(10)">
      <rect x="-34" y="-29" width="74" height="72" rx="15" fill="currentColor" opacity=".12" />
      <rect x="-35" y="-34" width="74" height="72" rx="15" fill="var(--art-paper)" />
      <path d={plugins ? paths.plugin : paths.skill} transform="translate(-18 -18) scale(1.7)" strokeWidth="1.2" strokeLinecap="round" />
    </g>
  </svg>;
}

export function LibraryHeading({ route, view }: { route: AgentWorkspaceContext; view?: PluginWorkspaceView }) {
  const title = view === 'market' ? '插件市场' : view === 'my' ? '我的插件' : view === 'project' ? '项目插件' : '技能库';
  const description = view === 'market' ? '按宿主查找插件，收藏指定版本，或按说明安装到本机。'
    : view === 'my' ? '管理自己创建的插件和已收藏的版本。'
      : view === 'project' ? '查看当前项目的插件，提交新版本并跟进审核。'
        : '查看技能内容和版本，在「我的 Agent」中为分身装备已发布的技能。';
  return <header className={'resource-heading ' + (view ? 'resource-heading-plugins' : '')}>
    <div className="relative z-10 min-w-0">
      <h1 className="ui-page-title">{t(title)}</h1>
      <p className="mt-1.5 text-sm leading-6 text-slate-600">{t(description)}</p>
      <div className="mt-3.5 flex flex-wrap items-center gap-3">
        <a className="resource-primary" href={view ? agentWorkspacePath('fleet', route) : agentFleetWorkspacePath(route, { panel: 'equipment' })}>
          <LibraryIcon name="agent" />{t(view ? '我的 Agent' : '为 Agent 装备技能')}<LibraryIcon name="arrow" size={15} />
        </a>
        <a className="resource-link" href={view ? agentWorkspacePath('skills', route) : pluginWorkspacePath(route, { view: 'market' })}>
          <LibraryIcon name={view ? 'skill' : 'plugin'} />{t(view ? '浏览技能库' : '浏览插件市场')}
        </a>
      </div>
    </div>
    <LibraryArt plugins={!!view} />
  </header>;
}

export function LibrarySearch({ label, placeholder, value, onChange, maxLength }: {
  label: string; placeholder: string; value: string; onChange: (value: string) => void; maxLength?: number;
}) {
  return <label className="resource-search">
    <LibraryIcon name="search" size={18} />
    <input type="search" className="form-control" placeholder={placeholder} aria-label={label} value={value}
      maxLength={maxLength} onChange={event => onChange(event.target.value)} />
  </label>;
}

export function LibraryEmpty({ icon, title, detail, children }: {
  icon: 'skill' | 'plugin' | 'search' | 'folder'; title: string; detail?: string; children?: ReactNode;
}) {
  return <section className="resource-empty">
    <div className="resource-empty-symbol"><LibraryIcon name={icon} size={24} /></div>
    <h2 className="mt-3 text-base font-semibold text-slate-900">{title}</h2>
    {detail && <p className="mt-1.5 max-w-lg text-sm leading-6 text-slate-500">{detail}</p>}
    {children && <div className="mt-4 flex flex-wrap justify-center gap-2">{children}</div>}
  </section>;
}
