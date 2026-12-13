import { useEffect, useRef, useState } from 'react';
import { t } from './i18n';

export type GraphView = 'graph' | 'list';

// At the standard panel height, more than this many labeled nodes overlap.
export const FULL_LABEL_LIMIT = 32;

export function useGraphView(size: number, selectedKey?: string, initialMode?: GraphView) {
  const [preferred, setViewMode] = useState<GraphView | undefined>(initialMode);
  const [compact] = useState(() => typeof window !== 'undefined' && Boolean(window.matchMedia?.('(max-width: 767px)').matches));
  const viewMode = preferred ?? (compact || size > FULL_LABEL_LIMIT ? 'list' : 'graph');
  const detail = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!selectedKey || !detail.current || !window.matchMedia?.('(max-width: 1279px)').matches) return;
    detail.current.focus({ preventScroll: true });
    detail.current.scrollIntoView({ block: 'nearest' });
  }, [selectedKey]);
  return { viewMode, setViewMode, detail };
}

export function GraphViewSwitcher({ personal = false, value, onChange }: {
  personal?: boolean;
  value: GraphView;
  onChange: (mode: GraphView) => void;
}) {
  return (
    <div role="group" aria-label={t(personal ? '个人树图展示方式' : '图谱展示方式')} className="ui-segmented">
      <button type="button" aria-pressed={value === 'graph'} onClick={() => onChange('graph')} className="ui-segmented-item">
        {t(personal ? '树图' : '关系图谱')}
      </button>
      <button type="button" aria-pressed={value === 'list'} onClick={() => onChange('list')} className="ui-segmented-item">
        {t(personal ? '树列表' : '双链列表')}
      </button>
    </div>
  );
}
