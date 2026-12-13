import { isWorkspacePath, legacyWorkspacePath, migratedAgentWorkspacePath, migratedProjectStructurePath, parseWorkspacePath, type WorkspaceRoute } from './workspaceRouting';

const NAVIGATION_EVENT = 'acp:workspace-navigation';
type WorkspaceBrowser = Pick<Window, 'location' | 'history' | 'document' | 'addEventListener' | 'removeEventListener' | 'dispatchEvent'>;
export type WorkspaceNavigationGuard = (destination: string) => boolean;

const navigationGuards = new Set<WorkspaceNavigationGuard>();

export function registerWorkspaceNavigationGuard(guard: WorkspaceNavigationGuard): () => void {
  navigationGuards.add(guard);
  return () => {
    navigationGuards.delete(guard);
  };
}

function allowWorkspaceNavigation(destination: string): boolean {
  for (const guard of navigationGuards) {
    if (!guard(destination)) return false;
  }
  return true;
}

export function readWorkspaceRoute(location: Pick<Location, 'pathname' | 'search' | 'hash'>): WorkspaceRoute {
  return parseWorkspacePath(legacyWorkspacePath(location.hash) ?? `${location.pathname}${location.search}`);
}

/** Replace old workspace URLs in place, preserving query context and history state. */
export function canonicalizeWorkspaceLocation(browser: WorkspaceBrowser = window): boolean {
  const legacyPath = legacyWorkspacePath(browser.location.hash);
  const currentPath = legacyPath ?? `${browser.location.pathname}${browser.location.search}${browser.location.hash}`;
  const path = migratedAgentWorkspacePath(currentPath) ?? migratedProjectStructurePath(currentPath) ?? legacyPath;
  if (!path) return false;
  browser.history.replaceState(browser.history.state, '', path);
  return true;
}

/** Check unsaved changes before starting work that would invalidate the current session. */
export function prepareWorkspaceNavigation(path: string, options: { replace?: boolean } = {}, browser: WorkspaceBrowser = window): (() => void) | null {
  const target = new URL(path, browser.location.href);
  if (target.origin !== browser.location.origin || !isWorkspacePath(target.pathname)) return null;
  const targetPath = `${target.pathname}${target.search}${target.hash}`;
  const destination = migratedAgentWorkspacePath(targetPath) ?? targetPath;
  if (destination === `${browser.location.pathname}${browser.location.search}${browser.location.hash}`) return () => {};
  if (!allowWorkspaceNavigation(destination)) return null;
  return () => {
    if (options.replace) browser.history.replaceState(browser.history.state, '', destination);
    else browser.history.pushState(null, '', destination);
    browser.dispatchEvent(new Event(NAVIGATION_EVENT));
  };
}

export function navigateWorkspace(path: string, options: { replace?: boolean } = {}, browser: WorkspaceBrowser = window): boolean {
  const commit = prepareWorkspaceNavigation(path, options, browser);
  if (!commit) return false;
  commit();
  return true;
}

type NavigationClick = Pick<MouseEvent, 'defaultPrevented' | 'button' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey'>;
interface NavigationLink { href: string; target?: string | null; download?: boolean; rel?: string | null }

/** Native browser behavior owns modified clicks, targets, downloads and anchors. */
export function workspaceNavigationTarget(event: NavigationClick, link: NavigationLink, currentHref: string): string | null {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey
    || link.target || link.download || link.rel?.split(/\s+/).includes('external') || !link.href || link.href.includes('#')) return null;
  let target: URL;
  try { target = new URL(link.href, currentHref); } catch { return null; }
  const current = new URL(currentHref);
  if (target.origin !== current.origin || target.hash || !isWorkspacePath(target.pathname)) return null;
  return `${target.pathname}${target.search}`;
}

/** One App subscription covers anchors and programmatic navigation, including Back/Forward. */
export function listenWorkspaceNavigation(onRoute: (route: WorkspaceRoute) => void, browser: WorkspaceBrowser = window): () => void {
  const currentLocation = () => `${browser.location.pathname}${browser.location.search}${browser.location.hash}`;
  let lastLocation = currentLocation();
  const sync = () => {
    canonicalizeWorkspaceLocation(browser);
    lastLocation = currentLocation();
    onRoute(readWorkspaceRoute(browser.location));
  };
  const onPopState = () => {
    canonicalizeWorkspaceLocation(browser);
    const next = currentLocation();
    if (next !== lastLocation && !allowWorkspaceNavigation(next)) {
      browser.history.pushState(null, '', lastLocation);
      return;
    }
    lastLocation = next;
    onRoute(readWorkspaceRoute(browser.location));
  };
  const onHashChange = () => {
    if (canonicalizeWorkspaceLocation(browser)) {
      lastLocation = currentLocation();
      onRoute(readWorkspaceRoute(browser.location));
    }
  };
  const onClick = (event: MouseEvent) => {
    const anchor = (event.target as Element | null)?.closest?.('a[href]');
    if (!anchor) return;
    const path = workspaceNavigationTarget(event, {
      href: anchor.getAttribute('href') ?? '', target: anchor.getAttribute('target'),
      download: anchor.hasAttribute('download'), rel: anchor.getAttribute('rel'),
    }, browser.location.href);
    if (path === null) return;
    event.preventDefault();
    navigateWorkspace(path, {}, browser);
  };
  browser.addEventListener('popstate', onPopState);
  browser.addEventListener(NAVIGATION_EVENT, sync);
  browser.addEventListener('hashchange', onHashChange);
  browser.document.addEventListener('click', onClick);
  sync();
  return () => {
    browser.removeEventListener('popstate', onPopState);
    browser.removeEventListener(NAVIGATION_EVENT, sync);
    browser.removeEventListener('hashchange', onHashChange);
    browser.document.removeEventListener('click', onClick);
  };
}
