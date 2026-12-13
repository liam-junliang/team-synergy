import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { t } from './i18n';
import { WorkspaceDialog } from './WorkspaceDialog';

type LinkSize = { width: number; current?: boolean; quick?: boolean };

// Keep the current destination and shortcuts in the row. The directory includes every link.
export function fitWorkspaceLinks(links: LinkSize[], available: number) {
  const visible = links.map(() => false);
  const priority = (link: LinkSize) => link.current ? 2 : link.quick ? 1 : 0;
  const order = links.map((_, index) => index).sort((a, b) => priority(links[b]) - priority(links[a]));
  for (const index of order) {
    const { width, current } = links[index];
    if (!width) continue;
    if (!current && width > available) break;
    visible[index] = true;
    available -= width;
  }
  return visible;
}

export function WorkspaceNavLinks({ children }: { children: ReactNode }) {
  const viewport = useRef<HTMLDivElement>(null);
  const [overflow, setOverflow] = useState(false);
  const [open, setOpen] = useState(false);

  useLayoutEffect(() => {
    const scroll = viewport.current;
    const rail = scroll?.firstElementChild;
    const nav = scroll?.parentElement;
    if (!scroll || !rail || !nav) return;
    const links = Array.from(rail.querySelectorAll('a'));
    const measure = () => {
      const sizes = links.map(link => ({
        width: link.getBoundingClientRect().width, current: link.hasAttribute('aria-current'), quick: link.hasAttribute('data-quick'),
      }));
      // Compare with the whole row, so a visible directory button cannot keep itself on screen.
      const compact = sizes.some(link => !link.width)
        || sizes.reduce((total, link) => total + link.width, 0) > nav.getBoundingClientRect().width;
      setOverflow(compact);
      const visible = fitWorkspaceLinks(sizes, (compact ? scroll : nav).getBoundingClientRect().width);
      links.forEach((link, index) => link.toggleAttribute('data-overflowed', !visible[index]));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(nav);
    observer.observe(scroll);
    links.forEach(link => observer.observe(link));
    return () => observer.disconnect();
  }, []);

  return <>
    <div ref={viewport} className="workspace-scroll">
      <div className="workspace-links">{children}</div>
    </div>
    {overflow && <button type="button" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}
      aria-label={t('全部页面')} title={t('全部页面')}
      className="ml-1 grid h-9 w-9 shrink-0 place-items-center self-center rounded-lg border border-slate-700 bg-slate-900 text-slate-100 hover:bg-slate-800 focus-visible:outline-cyan-400">
      <svg viewBox="0 0 20 20" aria-hidden="true" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="1.6">
        <rect x="2" y="2" width="6" height="6" rx="1.5" /><rect x="12" y="2" width="6" height="6" rx="1.5" />
        <rect x="2" y="12" width="6" height="6" rx="1.5" /><rect x="12" y="12" width="6" height="6" rx="1.5" />
      </svg>
    </button>}
    {open && <WorkspaceDialog id="workspace-navigation" title={t('全部页面')} description={t('选择要打开的页面。')} onClose={() => setOpen(false)}>
      <div className="workspace-directory" onClick={event => { if ((event.target as Element).closest('a')) setOpen(false); }}>
        {children}
      </div>
    </WorkspaceDialog>}
  </>;
}
