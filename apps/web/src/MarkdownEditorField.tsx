import { useState, type ChangeEvent } from 'react';
import { t } from './i18n';

export function MarkdownEditorField({ value, placeholder, onChange, onImport, onReading }: {
  value: string;
  placeholder?: string;
  onChange: (value: string) => void;
  onImport: (content: string, baseName: string) => void;
  onReading: (reading: boolean) => void;
}) {
  const [failed, setFailed] = useState(false);
  async function load(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    event.target.value = '';
    setFailed(false);
    onReading(true);
    try {
      onImport(await file.text(), file.name.replace(/\.(md|markdown|txt)$/i, ''));
    } catch {
      setFailed(true);
    } finally {
      onReading(false);
    }
  }

  return <div className="min-w-0 space-y-1.5">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span className="ui-field-label">{t('Markdown 正文')}</span>
      <label className="ui-next-action cursor-pointer focus-within:underline">{t('导入本地文件')}
        <input type="file" accept=".md,.markdown,.txt,text/markdown,text/plain" onChange={load} className="sr-only" />
      </label>
    </div>
    {failed && <p role="alert" className="text-sm text-rose-700">{t('文件读取失败，请重新选择')}</p>}
    <textarea aria-label={t('Markdown 正文')} required value={value} onChange={event => onChange(event.target.value)}
      rows={12} className="form-control h-[26dvh] min-h-32 w-full resize-y font-mono text-sm leading-6 sm:h-[34dvh]"
      placeholder={placeholder} />
  </div>;
}
