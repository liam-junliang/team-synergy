import { AccountWorkbench } from './AccountWorkbench';
import { AdminTeamsProjects } from './AdminTeamsProjects';
import { SystemSettings } from './SystemSettings';
import { PluginWorkbench } from './PluginWorkbench';
import { useLocale } from './useLocale';
import { t } from './i18n';
import type { AdminSection } from './workspaceRouting';

export function AdminWorkspace({ tab = 'teams', isSystemAdmin, accountCode = '' }: { tab?: AdminSection; isSystemAdmin: boolean; accountCode?: string }) {
  useLocale();
  if (!isSystemAdmin) return <div role="alert" className="flex flex-1 items-center justify-center bg-slate-50 p-6 text-sm text-slate-500">{t('只有系统管理员可以进入管理控制台。')}</div>;
  if (tab === 'users') return <AccountWorkbench />;
  if (tab === 'plugins') return <main className="min-h-0 min-w-0 flex-1 overflow-y-auto bg-slate-50 p-4 lg:p-7">
    <section className="mx-auto max-w-[1400px]">
      <h1 className="ui-page-title mb-5">{t('平台插件管理')}</h1>
      <PluginWorkbench accountCode={accountCode} view="market" administration />
    </section>
  </main>;
  return <main className="min-h-0 min-w-0 flex-1 overflow-y-auto bg-slate-50 p-4 lg:p-7">
    <section className="mx-auto max-w-[1400px]">
      <header className="mb-5"><h1 className="ui-page-title">{t(tab === 'settings' ? '系统配置' : '团队项目管理')}</h1><p className="ui-page-description">{t(tab === 'settings' ? '配置记忆模型和平台公开地址，检查 CLI 发布状态。' : '管理平台内的团队和项目，查看归属、成员规模及项目状态。')}</p></header>
      {tab === 'settings' ? <SystemSettings key={accountCode} accountCode={accountCode} /> : <AdminTeamsProjects />}
    </section>
  </main>;
}
