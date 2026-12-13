import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createSsrServer } from './ssr-server.mjs';

let vite;
let navigation;
before(async () => {
  vite = await createSsrServer();
  navigation = await vite.ssrLoadModule('/src/workspaceNavigation.ts');
});
after(async () => { await vite?.close(); });

test('the header keeps whole tabs with the current view and quick links before opening the page directory', async () => {
  const { fitWorkspaceLinks } = await vite.ssrLoadModule('/src/WorkspaceNavLinks.tsx');
  const links = [
    { width: 75.5 }, { width: 52, quick: true }, { width: 43.25 }, { width: 40, quick: true }, { width: 85, current: true },
  ];
  const fit = width => fitWorkspaceLinks(links, width);
  assert.deepEqual(fit(295.75), [true, true, true, true, true]);
  assert.deepEqual(fit(295.5), [true, true, false, true, true]);
  assert.deepEqual(fit(177), [false, true, false, true, true]);
  assert.deepEqual(fit(90), [false, false, false, false, true]);
  assert.deepEqual(fit(70), [false, false, false, false, true], 'a very long page name stays accessible');
  assert.deepEqual(fitWorkspaceLinks([{ width: 0 }, { width: 80 }, { width: 75 }], 90), [false, true, false]);
  assert.deepEqual(fit(300), [true, true, true, true, true], 'expanding the window restores hidden tabs');
});

function browserAt(href) {
  const events = new EventTarget();
  const clicks = new Set();
  const entries = [{ href, state: { retained: 'initial history state' } }];
  let index = 0;
  const browser = {
    get location() { return new URL(entries[index].href); },
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
    dispatchEvent: events.dispatchEvent.bind(events),
    document: {
      addEventListener(type, handler) { assert.equal(type, 'click'); clicks.add(handler); },
      removeEventListener(type, handler) { assert.equal(type, 'click'); clicks.delete(handler); },
    },
    history: {
      get state() { return entries[index].state; },
      get length() { return entries.length; },
      pushState(state, _, destination) {
        entries.splice(index + 1, entries.length, { href: new URL(destination, browser.location.href).href, state });
        index += 1;
      },
      replaceState(state, _, destination) { entries[index] = { href: new URL(destination, browser.location.href).href, state }; },
      back() { if (index > 0) { index -= 1; events.dispatchEvent(new Event('popstate')); } },
      forward() { if (index < entries.length - 1) { index += 1; events.dispatchEvent(new Event('popstate')); } },
    },
    hash(hash) {
      browser.history.pushState(null, '', `${browser.location.pathname}${browser.location.search}${hash}`);
      events.dispatchEvent(new Event('hashchange'));
    },
    click(attributes, overrides = {}) {
      const anchor = { getAttribute: key => attributes[key] ?? null, hasAttribute: key => Object.hasOwn(attributes, key) };
      const event = { ...normalClick(), ...overrides, target: { closest: selector => selector === 'a[href]' ? anchor : null },
        preventDefault() { this.defaultPrevented = true; } };
      for (const handler of clicks) handler(event);
      return event;
    },
  };
  return browser;
}

function normalClick() { return { defaultPrevented: false, button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false }; }

test('browser history restores the selected source, conversation, and project memory panel', () => {
  const browser = browserAt('https://app.example/agent/memory?project=P&memory_view=projects&panel=sources');
  const routes = [];
  const stop = navigation.listenWorkspaceNavigation(route => routes.push(route), browser);
  try {
    browser.click({ href: '/projects/P/requirements?tab=topics&topic=B&entry=B2&from=memory' });
    const selected = { code: 'B', entryCode: 'B2', origin: 'memory' };
    assert.deepEqual(routes.at(-1).topicTarget, selected);
    browser.click({ href: '/projects/P/requirements?tab=topics&topic=A&thread=THREAD-1' });
    assert.deepEqual(routes.at(-1).topicTarget, { code: 'A', origin: { threadCode: 'THREAD-1' } });
    browser.history.back();
    assert.deepEqual(routes.at(-1).topicTarget, selected);
    browser.history.back();
    assert.equal(routes.at(-1).memorySources, true);
    browser.history.forward();
    assert.deepEqual(routes.at(-1).topicTarget, selected);
    assert.equal(routes.at(-1).projectCode, 'P');
  } finally { stop(); }
});

test('History navigation updates route subscriptions and supports Back/Forward, replace and cleanup', () => {
  const browser = browserAt('https://app.example/teams');
  const routes = [];
  const stop = navigation.listenWorkspaceNavigation(route => routes.push(route), browser);
  assert.deepEqual(routes.at(-1), { view: 'teams' });
  assert.equal(navigation.navigateWorkspace('/projects/A/requirements?tab=documents&document=D', {}, browser), true);
  assert.deepEqual(routes.at(-1), { view: 'requirements', projectCode: 'A', requirementsTab: 'documents', documentCode: 'D' });
  assert.equal(browser.history.length, 2);
  navigation.navigateWorkspace('/projects/A/requirements?tab=documents&document=D', {}, browser);
  assert.equal(browser.history.length, 2, 'same route does not add duplicate history');
  navigation.navigateWorkspace('/account', { replace: true }, browser);
  assert.equal(browser.history.length, 2);
  assert.deepEqual(routes.at(-1), { view: 'account' });
  browser.history.back();
  assert.deepEqual(routes.at(-1), { view: 'teams' });
  browser.history.forward();
  assert.deepEqual(routes.at(-1), { view: 'account' });
  assert.equal(navigation.navigateWorkspace('https://external.example/projects/A/board', {}, browser), false);
  assert.equal(navigation.navigateWorkspace('/api/projects/A', {}, browser), false);
  const count = routes.length;
  stop();
  browser.history.back();
  navigation.navigateWorkspace('/projects/A/board', {}, browser);
  assert.equal(routes.length, count, 'cleanup removes native and application event listeners');
  assert.equal(browser.click({ href: '/teams' }).defaultPrevented, false, 'cleanup removes click interception');
});

test('legacy hash links canonicalize in place with query and state, while Markdown fragments remain native', () => {
  const browser = browserAt('https://app.example/stale?old=1#/projects/A/documents?document=D%2B1');
  assert.deepEqual(navigation.readWorkspaceRoute(browser.location), { view: 'documents', projectCode: 'A', documentCode: 'D+1' });
  const routes = [];
  const stop = navigation.listenWorkspaceNavigation(route => routes.push(route), browser);
  assert.equal(browser.location.href, 'https://app.example/projects/A/documents?document=D%2B1');
  assert.equal(browser.history.length, 1);
  assert.deepEqual(browser.history.state, { retained: 'initial history state' });
  browser.hash('#installation');
  assert.equal(browser.location.hash, '#installation');
  assert.equal(routes.length, 1, 'a heading does not trigger workspace navigation');
  assert.equal(navigation.canonicalizeWorkspaceLocation(browser), false);
  browser.hash('#/projects/B/handovers?handover=H1');
  assert.equal(browser.location.href, 'https://app.example/projects/B/handovers?handover=H1');
  assert.equal(browser.history.length, 3, 'legacy hash entry is replaced, not pushed again');
  assert.deepEqual(routes.at(-1), { view: 'handovers', projectCode: 'B', handoverCode: 'H1' });
  browser.history.back();
  assert.equal(browser.location.hash, '#installation');
  assert.deepEqual(routes.at(-1), { view: 'documents', projectCode: 'A', documentCode: 'D+1' });
  stop();
});

test('SPA intercepts only plain left clicks on known same-origin workspace paths', () => {
  const current = 'https://app.example/projects/A/documents?document=D';
  const destination = '/projects/B/documents?folder=RULES&create=document';
  const { workspaceNavigationTarget } = navigation;
  assert.equal(workspaceNavigationTarget(normalClick(), { href: destination }, current), destination);
  assert.equal(workspaceNavigationTarget(normalClick(), { href: `https://app.example${destination}` }, current), destination);
  for (const href of ['https://external.example/teams', '/api/projects/A', '/projects/A/home', '/projects/A/documents/download', '/assets/app.js', 'mailto:team@example.com', '#installation', '#/teams', `${destination}#setup`, `${destination}#`]) {
    assert.equal(workspaceNavigationTarget(normalClick(), { href }, current), null, href);
  }
  for (const overrides of [{ button: 1 }, { button: 2 }, { ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true }, { defaultPrevented: true }]) {
    assert.equal(workspaceNavigationTarget({ ...normalClick(), ...overrides }, { href: destination }, current), null);
  }
  for (const attributes of [{ download: true }, { target: '_blank' }, { target: '_self' }, { target: 'named-window' }, { rel: 'noopener external' }]) {
    assert.equal(workspaceNavigationTarget(normalClick(), { href: destination, ...attributes }, current), null);
  }
  const browser = browserAt(current);
  const routes = [];
  const stop = navigation.listenWorkspaceNavigation(route => routes.push(route), browser);
  const clicked = browser.click({ href: destination });
  assert.equal(clicked.defaultPrevented, true);
  assert.equal(browser.location.pathname + browser.location.search, destination);
  assert.deepEqual(routes.at(-1), { view: 'documents', projectCode: 'B', folderCode: 'RULES', createDocument: true });
  const count = routes.length;
  assert.equal(browser.click({ href: '/teams', download: '' }).defaultPrevented, false);
  assert.equal(browser.click({ href: '/teams' }, { ctrlKey: true }).defaultPrevented, false);
  assert.equal(browser.click({ href: '#setup' }).defaultPrevented, false);
  assert.equal(routes.length, count);
  stop();
});

test('旧需求功能模块入口替换为项目入口，保留查询上下文、页内锚点与当前历史条目', () => {
  for (const href of [
    'https://app.example/projects/A/requirements?tab=structure&module=M%2B1#details',
    'https://app.example/stale#/projects/A/requirements?tab=structure&module=M%2B1#details',
  ]) {
    const browser = browserAt(href);
    const routes = [];
    const stop = navigation.listenWorkspaceNavigation((route) => routes.push(route), browser);
    assert.equal(browser.location.href, 'https://app.example/projects/A/overview?tab=structure&module=M%2B1#details');
    assert.equal(browser.history.length, 1);
    assert.deepEqual(browser.history.state, { retained: 'initial history state' });
    assert.deepEqual(routes.at(-1), { view: 'overview', projectCode: 'A', projectTab: 'structure' });
    stop();
  }
  const browser = browserAt('https://app.example/projects/A/overview?tab=architecture&document=D#notes');
  assert.equal(navigation.canonicalizeWorkspaceLocation(browser), false);
  assert.equal(browser.location.hash, '#notes');
});

test('leaving an unsaved draft checks permission before logout and commits only after success', () => {
  const original = 'https://app.example/agent/memory?memory_view=personal';
  const browser = browserAt(original);
  let checks = 0;
  const stop = navigation.registerWorkspaceNavigationGuard(path => {
    assert.equal(path, '/teams');
    return ++checks > 1;
  });
  try {
    assert.equal(navigation.prepareWorkspaceNavigation('/teams', { replace: true }, browser), null);
    assert.equal(browser.location.href, original);
    const finish = navigation.prepareWorkspaceNavigation('/teams', { replace: true }, browser);
    assert.equal(typeof finish, 'function');
    assert.equal(browser.location.href, original);
    finish();
    assert.equal(browser.location.pathname, '/teams');
    assert.equal(browser.history.length, 1);
    assert.equal(checks, 2, 'do not prompt a second time after ending the session');
  } finally { stop(); }
});

test('Back preserves the draft route on dismissal and publishes the chosen memory source or tab only after confirmation', () => {
  for (const previous of ['memory_view=personal&source_project=PROJECT-A', 'memory_view=overview']) {
    const browser = browserAt('https://app.example/agent/memory?' + previous);
    const routes = [];
    const unlisten = navigation.listenWorkspaceNavigation(route => routes.push(route), browser);
    const editing = '/agent/memory?memory_view=personal&source_project=PROJECT-B';
    navigation.navigateWorkspace(editing, {}, browser);
    let confirmed = false;
    const stop = navigation.registerWorkspaceNavigationGuard(() => confirmed);
    try {
      browser.history.back();
      assert.equal(browser.location.href, 'https://app.example' + editing);
      assert.equal(routes.length, 2);
      assert.equal(routes.at(-1).personalMemoryProject, 'PROJECT-B');
      confirmed = true;
      browser.history.back();
      assert.equal(routes.length, 3);
      assert.deepEqual(routes.at(-1), routes[0]);
    } finally { stop(); unlisten(); }
  }
});
