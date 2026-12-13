import { useCallback, useEffect, useRef } from 'react';
import { registerWorkspaceNavigationGuard } from './workspaceNavigation';

export function useDraftGuard(dirty: boolean, message: string) {
  const saved = useRef(false);
  const confirmDiscard = useCallback(() => !dirty || saved.current || window.confirm(message), [dirty, message]);

  useEffect(() => {
    if (!dirty || typeof window === 'undefined') return;
    const warn = (event: BeforeUnloadEvent) => {
      if (saved.current) return;
      event.preventDefault();
      event.returnValue = '';
    };
    const unregister = registerWorkspaceNavigationGuard(confirmDiscard);
    window.addEventListener('beforeunload', warn);
    return () => {
      unregister();
      window.removeEventListener('beforeunload', warn);
    };
  }, [dirty, confirmDiscard]);

  // Successful writes can navigate synchronously, before React has unmounted the form.
  return { confirmDiscard, markSaved: () => { saved.current = true; } };
}
