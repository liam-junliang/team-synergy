import { onlineManager, type QueryClient, type QueryKey } from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';

function online() {
  return onlineManager.isOnline() && (typeof navigator === 'undefined' || navigator.onLine !== false);
}

function subscribe(notify: () => void) {
  // A tab opened offline can miss the initial transition in the query manager.
  const unsubscribe = onlineManager.subscribe(notify);
  window.addEventListener('online', notify);
  return () => { unsubscribe(); window.removeEventListener('online', notify); };
}

export function useAuthorizationOnline() {
  return useSyncExternalStore(subscribe, online, online);
}

// A poll or a session change can invalidate the rendered preview before a click is handled.
export function currentAuthorization(client: QueryClient, key: QueryKey, preview: unknown): boolean {
  const state = client.getQueryState(key);
  return online() && !!preview && state?.status === 'success' && state.fetchStatus === 'idle'
    && !state.isInvalidated && state.data === preview;
}
