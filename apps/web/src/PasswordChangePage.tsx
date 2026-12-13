import { SignInPanel } from './SignInPanel';
import { ApiError } from './apiError';
import { useLocale } from './useLocale';
import { t } from './i18n.ts';
import { useState, type FormEvent } from 'react';
import { changeWebPassword, type AuthUser } from './api';

export function PasswordChangePage({ user, onChanged, onLogout }: { user: AuthUser; onChanged: (user: AuthUser) => void; onLogout: () => void }) {
  useLocale();
  const [currentPassword, setCurrentPassword] = useState('');
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (pending) return;
    if (password !== confirmation) {
      setError('两次输入的密码不一致。');
      return;
    }
    setPending(true);
    setError(null);
    try {
      onChanged(await changeWebPassword(password, currentPassword || undefined));
    } catch (e) {
      const code = e instanceof ApiError ? e.code : '';
      if (code === 'auth_credentials_invalid') {
        setError('当前密码错误，请重新输入。');
      } else if (code === 'auth_current_password_required') {
        setError('请输入当前密码。');
      } else if (code === 'auth_initial_password_expired') {
        setError('初始密码已过期，请联系管理员重新发放。');
      } else if (!(e instanceof ApiError) || e.status >= 500) {
        setError('未能确认修改结果。请检查网络并刷新页面，确认登录状态后再试。');
      } else {
        setError('密码修改失败，请确认密码为 8 到 128 个字符。');
      }
    } finally {
      setPending(false);
    }
  }

  return (
    <SignInPanel title={t('请先设置新密码')} description={t('账号 {account} 正在使用临时初始密码。完成修改后才能进入团队和项目。', { account: user.account })}>
      <form onSubmit={submit} aria-busy={pending} className="space-y-4">
        <label className="block text-sm font-semibold text-slate-700">{t("当前密码")}<input required autoComplete="current-password" type="password" value={currentPassword} onChange={(event) => setCurrentPassword(event.target.value)} placeholder={t("管理员发放的初始密码")} className="form-control mt-1.5" />
        </label>
        <label className="block text-sm font-semibold text-slate-700">{t("新密码")}<input autoFocus required minLength={8} maxLength={128} type="password" autoComplete="new-password" value={password} onChange={(event) => setPassword(event.target.value)} placeholder={t("8 到 128 个字符")} className="form-control mt-1.5" />
        </label>
        <label className="block text-sm font-semibold text-slate-700">{t("确认新密码")}<input required minLength={8} maxLength={128} type="password" autoComplete="new-password" value={confirmation} onChange={(event) => setConfirmation(event.target.value)} placeholder={t("再次输入新密码")} className="form-control mt-1.5" />
        </label>
        {error && <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{t(error)}</p>}
        <button disabled={pending} className="ui-button ui-button-primary ui-button-roomy ui-button-block">{pending ? t('正在保存…') : t('保存新密码并进入')}</button>
        <button type="button" onClick={onLogout} disabled={pending} className="ui-button ui-button-secondary ui-button-block">{t("退出当前账号")}</button>
      </form>
    </SignInPanel>
  );
}
