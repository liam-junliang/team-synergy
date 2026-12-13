import { SignInPanel } from './SignInPanel';
import type { WorkspaceRoute } from './workspaceRouting';
import { useLocale } from './useLocale';
import { t } from './i18n.ts';
import { useId, useState, type FormEvent } from 'react';
import { loginWebSession, type AuthUser } from './api';
import { ApiError } from './apiError';
import { browserClientInfo } from './clientIdentity';

const issueMessages = {
  credentials: '账号或密码不正确，初始密码也可能已过期。',
  rate: '尝试次数过多，请稍后再登录。',
  network: '暂时无法连接平台。请检查网络后重试。',
  service: '登录服务暂时不可用，请稍后重试。',
  https: '请使用平台的 HTTPS 地址登录。',
} as const;

export function loginIssue(error: unknown): keyof typeof issueMessages | 'device-limit' {
  if (error instanceof ApiError) {
    if (error.code === 'auth_device_limit_reached') return 'device-limit';
    if (error.code === 'web_auth_https_required') return 'https';
    if (error.status === 429 || error.code === 'slow_down') return 'rate';
    if (error.status === 401) return 'credentials';
  }
  return error instanceof TypeError ? 'network' : 'service';
}

export function SessionUnavailable({ onRetry }: { onRetry: () => void }) {
  useLocale();
  return <SignInPanel title={t('暂时无法确认登录状态')} description={t('请检查网络，稍后重试。恢复后会回到当前页面。')}>
    <button type="button" className="ui-button ui-button-primary ui-button-roomy ui-button-block" onClick={onRetry}>{t('重新检查登录状态')}</button>
  </SignInPanel>;
}

export function LoginPage({ onLogin, route }: { onLogin: (user: AuthUser) => void; route?: WorkspaceRoute }) {
  useLocale();
  const [account, setAccount] = useState('');
  const [password, setPassword] = useState('');
  const [passwordVisible, setPasswordVisible] = useState(false);
  const passwordId = useId();
  const passwordVisibilityLabel = passwordVisible ? t('隐藏密码') : t('显示密码');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<ReturnType<typeof loginIssue> | null>(null);
  const description = route?.agentTab === 'authorize' ? t('登录后核对终端中的设备授权码。仅确认由你发起的登录。')
    : route?.agentTab === 'mcp-consent' ? t('登录后核对客户端、返回地址和权限，再决定是否允许 Agent 连接。')
    : route?.projectCode ? t('登录后将返回你打开的项目页面。请使用有权访问该项目的账号。')
    : t('进入团队项目，查看待办或接入 Agent。');

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (pending || !account.trim() || !password) return;
    setPending(true);
    setError(null);
    try {
      const user = await loginWebSession({
        account: account.trim(),
        password,
        device_name: browserClientInfo(navigator.userAgent).name,
      });
      onLogin(user);
    } catch (cause) {
      setError(loginIssue(cause));
    } finally {
      setPending(false);
    }
  }

  return (
    <SignInPanel title={t('登录项目工作台')} description={description}>
      <form onSubmit={submit} aria-busy={pending} className="space-y-4">
        <label className="block text-sm font-semibold text-slate-700">{t("用户账号")}<input autoFocus required type="text" name="username" autoComplete="username" autoCapitalize="none" spellCheck={false} value={account} onChange={(event) => setAccount(event.target.value)} placeholder={t("请输入用户账号")} className="form-control mt-1.5" />
        </label>
        <div>
          <label htmlFor={passwordId} className="block text-sm font-semibold text-slate-700">{t("密码")}</label>
          <div className="relative mt-1.5">
            <input id={passwordId} name="password" required maxLength={128} type={passwordVisible ? 'text' : 'password'} autoComplete="current-password" autoCapitalize="none" spellCheck={false} value={password} onChange={(event) => setPassword(event.target.value)} placeholder={t("输入密码或初始密码")} className="form-control pr-12 [&::-ms-reveal]:hidden" />
            <button
              type="button"
              aria-label={passwordVisibilityLabel}
              aria-controls={passwordId}
              title={passwordVisibilityLabel}
              onClick={() => setPasswordVisible((visible) => !visible)}
              className="ui-icon-button absolute top-1/2 right-1.5 -translate-y-1/2 !border-transparent !shadow-none"
            >
              <svg aria-hidden="true" viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                <path d="M2 12s3.6-6 10-6 10 6 10 6-3.6 6-10 6-10-6-10-6Z" />
                <circle cx="12" cy="12" r="2.5" />
                {passwordVisible && <path d="m4 4 16 16" />}
              </svg>
            </button>
          </div>
        </div>
        {error === 'device-limit' && <div role="alert" className="rounded-lg bg-slate-100 px-3 py-2 text-sm text-slate-700">
          <p className="font-semibold">{t('登录设备已满')}</p>
          <p className="mt-1">{t('请在已登录的浏览器中进入「个人设置」的「设备与登录会话」，吊销一个不再使用的设备后再试。')}</p>
        </div>}
        {error && error !== 'device-limit' && <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{t(issueMessages[error])}</p>}
        <button disabled={pending || !account.trim() || !password} className="ui-button ui-button-primary ui-button-roomy ui-button-block">{pending ? t('正在登录…') : t('登录')}</button>
        <p className="ui-help">{t('首次登录请使用管理员提供的初始密码。没有账号或密码已过期，请联系管理员。')}</p>
      </form>
    </SignInPanel>
  );
}
