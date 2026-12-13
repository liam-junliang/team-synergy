import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { t } from './i18n';

/** Keep the reader above the fold on compact screens, and the searchable index beside it on desktop. */
export function DocumentDirectory({ label, count, children, filtered, selected, openLabel, closeLabel }: {
  label: string;
  count: number;
  children: ReactNode;
  filtered?: boolean;
  selected?: string | null;
  openLabel?: string;
  closeLabel?: string;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const directory = useRef<HTMLElement>(null);
  useEffect(() => {
    const list = directory.current?.querySelector<HTMLElement>('.scroll-region');
    if (!list || !selected) return;
    // Deep links and compact/desktop transitions should only move the inner list.
    const reveal = () => {
      const item = list.querySelector<HTMLElement>('[aria-current]');
      if (!item || !list.clientHeight) return;
      const bounds = list.getBoundingClientRect();
      const row = item.getBoundingClientRect();
      if (row.top < bounds.top || row.height > bounds.height) list.scrollTop += row.top - bounds.top;
      else if (row.bottom > bounds.bottom) list.scrollTop += row.bottom - bounds.bottom;
    };
    reveal();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(reveal);
    observer.observe(list);
    return () => observer.disconnect();
  }, [open, selected, count]);
  function close() {
    setOpen(false);
    toggle.current?.focus({ preventScroll: true });
    toggle.current?.scrollIntoView({ block: 'nearest' });
  }
  return <>
    {(count > 0 || filtered || open) && <button ref={toggle} type="button" aria-expanded={open} aria-controls={id}
      className="ui-button ui-button-secondary justify-self-start xl:hidden"
      onClick={() => open ? close() : setOpen(true)}>
      <svg aria-hidden="true" className="size-4" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
        <path d="M3 5h1m3 0h10M3 10h1m3 0h10M3 15h1m3 0h10" />
      </svg>
      {open ? closeLabel ?? t('返回文档正文') : openLabel ?? t('文档目录')}
      <span className="text-slate-500">{count}</span>
    </button>}
    <aside ref={directory} id={id} aria-label={label} data-open={open} className="document-library-sidebar"
      onKeyDown={event => {
        if (open && event.key === 'Escape') { event.stopPropagation(); close(); }
      }}
      onClick={event => {
        if (!open || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
        if ((event.target as Element).closest('a[href], [data-document-choice]')) close();
      }}>
      {children}
    </aside>
  </>;
}
