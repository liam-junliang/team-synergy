export type Locale = 'zh-CN' | 'en-US';
export const LOCALE_STORAGE_KEY = 'tsp:web:locale';
// Servers can translate either language synchronously. Browsers fetch English on first use.
const emptyCatalog: Readonly<Record<string, string>> = {};
export let englishMessages: Readonly<Record<string, string>> = import.meta.env?.SSR === false
  ? emptyCatalog : (await import('./locales/english.ts')).default;
type Parameters = Record<string, string | number>;
let currentLocale: Locale = 'zh-CN';
const listeners = new Set<() => void>();

export function resolveLocale(saved: string | null, languages: readonly string[] = []): Locale {
  if (saved === 'zh-CN' || saved === 'en-US') return saved;
  for (const language of languages) {
    if (/^zh(?:-|$)/i.test(language)) return 'zh-CN';
    if (/^en(?:-|$)/i.test(language)) return 'en-US';
  }
  return 'zh-CN';
}

export function translate(locale: Locale, message: string, parameters: Parameters = {}): string {
  const template = locale === 'en-US' && Object.hasOwn(englishMessages, message) ? englishMessages[message] : message;
  return template.replace(/\{(\w+)\}/g, (match, key: string) => {
    if (!Object.prototype.hasOwnProperty.call(parameters, key)) return match;
    const value = parameters[key];
    return typeof value === 'number' ? new Intl.NumberFormat(locale).format(value) : value;
  });
}

export function t(message: string, parameters?: Parameters): string {
  return translate(currentLocale, message, parameters);
}

// Only the first revision can carry one of these platform-generated summaries.
export function formatRevisionSummary({ revision, change_summary }: { revision: number; change_summary: string }): string {
  if (revision === 1 && ['初始版本', '初始原型', '创建交接文档', '创建需求文档'].includes(change_summary)) {
    return t(change_summary);
  }
  return change_summary;
}

export function getLocale(): Locale { return currentLocale; }
export function getServerLocale(): Locale { return currentLocale; }
export function subscribeLocale(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function updateDocument(): void {
  if (typeof document === 'undefined') return;
  document.documentElement.lang = currentLocale;
  document.title = `Team Synergy · ${t('项目协作工作台')}`;
}

/** A later click or storage event takes precedence over a slow language download. */
let localeRequest = 0;
let loadState: 'ready' | 'loading' | 'failed' = 'ready';
export const getLanguageLoadState = () => loadState;

function notifyLocale() {
  listeners.forEach(listener => listener());
}

export async function setLocale(locale: Locale, persist = true): Promise<void> {
  if (locale !== 'zh-CN' && locale !== 'en-US') return;
  const request = ++localeRequest;
  if (locale === 'en-US' && englishMessages === emptyCatalog) {
    loadState = 'loading';
    notifyLocale();
    try {
      englishMessages = (await import('./locales/english.ts')).default;
    } catch {
      if (request === localeRequest) {
        loadState = 'failed';
        updateDocument();
        notifyLocale();
      }
      return;
    }
    if (request !== localeRequest) return;
  }
  if (persist && typeof window !== 'undefined') {
    try { window.localStorage.setItem(LOCALE_STORAGE_KEY, locale); } catch { /* Storage may be disabled. */ }
  }
  const changed = currentLocale !== locale || loadState !== 'ready';
  loadState = 'ready';
  currentLocale = locale;
  updateDocument();
  if (changed) notifyLocale();
}

/** Keep startup and subsequent language changes coherent, including in other tabs. */
export async function initializeLocale(): Promise<() => void> {
  if (typeof window === 'undefined') return () => {};
  const languages = window.navigator.languages ?? [window.navigator.language];
  let saved: string | null = null;
  try { saved = window.localStorage.getItem(LOCALE_STORAGE_KEY); } catch { /* In-memory switching still works. */ }
  const onStorage = (event: StorageEvent) => {
    if (event.key === LOCALE_STORAGE_KEY || event.key === null) {
      void setLocale(resolveLocale(event.newValue, languages), false);
    }
  };
  window.addEventListener('storage', onStorage);
  await setLocale(resolveLocale(saved, languages), false);
  return () => window.removeEventListener('storage', onStorage);
}

function dateValue(value: string | number | Date): Date {
  if (value instanceof Date) return value;
  // Calendar dates must not shift to the previous day in western time zones.
  return new Date(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00` : value);
}

export function formatDate(value: string | number | Date | null | undefined, options?: Intl.DateTimeFormatOptions, locale: Locale = currentLocale): string {
  if (value == null || value === '') return '—';
  const date = dateValue(value);
  return Number.isNaN(date.getTime()) ? '—' : new Intl.DateTimeFormat(locale, options).format(date);
}

export function formatDateTime(value: string | number | Date | null | undefined, options?: Intl.DateTimeFormatOptions, locale: Locale = currentLocale): string {
  return formatDate(value, options ?? { year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' }, locale);
}

export function formatNumber(value: number, options?: Intl.NumberFormatOptions, locale: Locale = currentLocale): string {
  return new Intl.NumberFormat(locale, options).format(value);
}

export function systemFolderName(folder: { name: string; system_role?: string | null }): string {
  switch (folder.system_role) {
    case 'root': return t('项目资料');
    case 'overview': return t('项目说明');
    case 'standards': return t('项目规范');
    case 'requirements': return t('需求文档');
    case 'architecture': return t('架构设计');
    case 'testing': return t('测试资料');
    default: return folder.name;
  }
}
