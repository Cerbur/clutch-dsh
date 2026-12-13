import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { URL } from 'node:url';
import test from 'node:test';
import * as React from 'react';
import * as jsx from 'react/jsx-runtime';
import { createPortal } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import ts from 'typescript';

async function load(file, dependencies = {}) {
  const source = await readFile(new URL('../src/client/dashboard/' + file, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022,
  } });
  const exports = {};
  new Function('require', 'exports', outputText)((name) => {
    assert.ok(name in dependencies, name); return dependencies[name];
  }, exports);
  return exports;
}
const selection = await load('popover-target.ts');
const preference = await load('popover-preference.ts');
const placement = await load('popover-placement.ts');

function storedSessionMarkers(dom) {
  const committed = JSON.parse(dom.window.localStorage.getItem(preference.POPOVER_PREFERENCE_KEY) ?? 'null');
  if (committed) return committed.markers;
  const value = JSON.parse(dom.window.localStorage.getItem('clutch-dsh-worktree.popover-closed-sessions') ?? '[]');
  return Array.isArray(value) ? value : value.markers;
}

for (const dismiss of ['close', 'dashboard', 'fullscreen']) {
  test(`real popover shares notification reads and stops history continuations on ${dismiss}`, async () => {
    const dom = new JSDOM('<div id="frame"><header><div data-conversation-header-leading></div><div id="root"></div></header><div data-shell-overlay></div></div>', { url: 'https://dsh.test' });
    dom.window.ResizeObserver = class { observe() {} disconnect() {} };
    const { document } = dom.window;
    const originals = new Map();
    for (const [key, value] of Object.entries({ window: dom.window, document: dom.window.document,
      IS_REACT_ACT_ENVIRONMENT: true })) {
      originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
      Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
    }
    const facts = await import('../lib/client/dashboard/git/git-facts.js');
    const { createWorktreeViewReader } = await import('../lib/client/view/worktree-view-read.js');
    const hook = await load('git/WorktreeGitOverview.tsx', {
      react: React, 'react/jsx-runtime': jsx,
      '../../../contract/index.js': { WORKTREE_GIT_WORKING_TREE: 'working-tree' },
      './git-facts.js': facts, './GitLineStats.js': {}, './GitCommitStats.js': {},
      '../dashboard.css': { default: {} },
    });
    const { WorktreePopover } = await load('WorktreePopover.tsx', {
      react: React, 'react/jsx-runtime': jsx, 'react-dom': { createPortal },
      '@deepseek-ai/dsh-client-ui-primitives': { Tooltip: ({ children }) => children,
        MenuSurface: React.forwardRef((props, ref) => React.createElement('div', { ...props, ref })) },
      '../dsh-icons.js': { IconBranchOutline16: () => null, IconLoadingOutline16: () => null, IconRefreshOutline16: () => null },
      './popover-target.js': selection, './popover-placement.js': placement,
    './popover-preference.js': preference,
      './worktree-popover.css': { default: {} },
      '../PluginAttribution.js': { PluginAttribution: () => null },
      './WorktreeDashboard.js': { WorktreeBaselineEditor: () => null,
        useWorktreeBaselineSync: () => ({ setSyncOpen() {}, syncPending: false, syncDialog: null }) },
      './git/WorktreeGitOverview.js': { ...hook, WorktreeGitOverviewValue: () => null },
    });
    const navigation = { worktrees: [record], bindings: view.bindings,
      checkout: { gitRootPath: '/repo', currentHead: { kind: 'branch', name: 'main', commit: 'a' } },
      gitState: { ok: true, value: { currentBranch: 'main' } } };
    let navigationReads = 0;
    let deferNavigation = false;
    const navigationResolvers = [];
    const histories = [];
    const files = [];
    const manager = {
      readWorkspaceNavigation: async () => {
        navigationReads++;
        return deferNavigation ? new Promise((resolve) => navigationResolvers.push(resolve)) : navigation;
      },
      listWorktreeCommits: () => new Promise((resolve) => histories.push(resolve)),
      listWorktreeCommitFiles: async (input) => { files.push(input); return { files: [] }; },
    };
    const reader = createWorktreeViewReader(manager);
    let notification;
    let dashboard;
    let dashboardChanged;
    const props = { sessionId: 's', t: (key) => key, manager, viewReader: reader,
      useWorktreeContext: (select) => select({ status: 'ready', workspaceId: 'w', sessionId: 's',
        value: { kind: 'worktree', worktreeId: 'tree' } }),
      dashboardStore: { getSnapshot: () => dashboard,
        subscribe: (fn) => { dashboardChanged = fn; return () => {}; } },
      subscribeChanges: (fn) => { notification = fn; return () => { notification = undefined; }; },
      refreshContext: async () => {}, createSession: async () => {}, openSession() {}, expand() {},
    };
    const history = { commits: [{ kind: 'working-tree', sha: 'working-tree' }], truncated: false };
    const root = createRoot(document.getElementById('root'));
    try {
      await React.act(async () => root.render(React.createElement(WorktreePopover, props)));
      // Central notification first invalidates and starts Context's shared read.
      // Exercise both queued (Git pending) and idle notification handling.
      for (const busy of [true, false]) {
        deferNavigation = true;
        const before = navigationReads;
        await React.act(async () => {
          reader.invalidate('w', { changeId: String(busy) });
          void reader.read('w');
          notification({ workspaceId: 'w', requestId: String(busy) });
        });
        assert.equal(navigationReads, before + 1, 'one event starts only one Workspace read');
        if (busy) await React.act(async () => histories.shift()(history));
        assert.equal(navigationReads, before + 1, 'queued notification reuses central invalidation');
        await React.act(async () => navigationResolvers.shift()(navigation));
        await React.act(async () => histories.shift()(history));
      }
      deferNavigation = false;
      await React.act(async () => document.querySelector('[data-popover-refresh]').click());
      assert.equal(histories.length, 1, 'history is pending before dismissal');
      const fileCount = files.length;
      await React.act(async () => {
        if (dismiss === 'close') document.querySelector('[aria-haspopup="dialog"]').click();
        else if (dismiss === 'dashboard') { dashboard = {}; dashboardChanged(); }
        else document.getElementById('frame').setAttribute('data-rightbar-fullscreen', 'true');
      });
      assert.equal(document.querySelector('[data-worktree-popover][data-state="open"]'), null);
      if (dismiss === 'close') {
        const exiting = document.querySelector('[data-state="closing"]');
        assert.ok(exiting, 'closing retains the visual panel for its exit animation');
        assert.equal(exiting.getAttribute('aria-hidden'), 'true');
        assert.ok(exiting.hasAttribute('inert'));
      } else assert.equal(document.querySelector('[data-worktree-popover]'), null);
      assert.equal(notification, undefined);
      await React.act(async () => histories.shift()(history));
      assert.equal(files.length, fileCount, 'late history must not start file reads');
      if (dismiss === 'close') {
        await React.act(async () => document.querySelector('[aria-haspopup="dialog"]').click());
        assert.equal(histories.length, 1, 'reopening during exit starts only one fresh Git read');
        assert.ok(document.querySelector('[data-state="open"]'));
      }
    } finally {
      await React.act(async () => root.unmount());
      reader.dispose();
      for (const [key, descriptor] of originals) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key];
      }
      dom.window.close();
    }
  });
}
test('popover follows Session edges below tabs, including sidebar resize and narrow windows', () => {
  const dom = new JSDOM('<header><div data-conversation-header-leading></div><button></button></header>');
  let resized;
  let disconnected = false;
  dom.window.ResizeObserver = class {
    constructor(callback) { resized = callback; }
    observe() {}
    disconnect() { disconnected = true; }
  };
  const header = dom.window.document.querySelector('header');
  let box = { left: 240, right: 1000, bottom: 120, height: 80 };
  header.getBoundingClientRect = () => box;
  let style;
  const dispose = placement.observePopoverPlacement(header.querySelector('button'), (value) => { style = value; });
  assert.deepEqual(style, { left: 732, top: 132, width: 256, maxHeight: 624 });
  box = { ...box, right: 700 };
  resized();
  assert.equal(style.left, 432, 'right sidebar opening moves the panel with the Session edge');
  box = { ...box, left: 0, right: 240, bottom: 160 };
  resized();
  assert.deepEqual(style, { left: 12, top: 172, width: 216, maxHeight: 584 });
  box = { ...box, bottom: 100 };
  dom.window.dispatchEvent(new dom.window.Event('resize'));
  assert.equal(style.top, 112, 'header height changes move the panel below all tabs');
  header.remove();
  resized();
  assert.equal(style, undefined, 'missing Session geometry must not fall back to the trigger');
  dispose();
  assert.equal(disconnected, true);
  dom.window.close();
});
const record = { workspaceId: 'w', worktreeId: 'tree', branch: 'topic', baseBranch: 'main', absolutePath: '/repo/tree', status: 'active' };
const view = { workspaceId: 'w', knownSessionIds: ['s'], readiness: { status: 'ready' }, worktrees: [record],
  bindings: [{ workspaceId: 'w', worktreeId: 'tree', sessionId: 's', status: 'active' }] };
test('popover target never borrows another Session or Workspace relationship', () => {
  const select = selection.selectPopoverTarget;
  assert.deepEqual(select(view, 's'), { kind: 'worktree', record });
  assert.equal(select(view, 'other').kind, 'unbound');
  assert.equal(select({ ...view, bindings: [] }, 's').kind, 'unbound');
  assert.equal(select({ ...view, bindings: [] }, 's', true).kind, 'main');
  assert.equal(select({ ...view, bindings: [{ ...view.bindings[0], status: 'detached' }] }, 's').kind, 'detached');
  assert.equal(select({ ...view, bindings: [{ ...view.bindings[0], workspaceId: 'other' }] }, 's').kind, 'failed');
  assert.equal(select({ ...view, readiness: { status: 'workspaceMissing' } }, 's').kind, 'missing');
  assert.equal(select({ ...view, worktrees: [{ ...record, health: 'repair' }] }, 's').kind, 'missing');
});

test('production popover toggles accessibly, stays open during conversation, and preserves reads', async () => {
  const dom = new JSDOM('<header><div data-conversation-header-leading></div><div id="root"></div></header><button id="outside">Outside</button>', { url: 'https://dsh.test' });
  dom.window.ResizeObserver = class { observe() {} disconnect() {} };
  dom.window.document.querySelector('header').getBoundingClientRect = () =>
    ({ left: 200, right: 1000, bottom: 100, height: 80 });
  const { document } = dom.window;
  dom.window.localStorage.setItem('clutch-dsh-worktree.popover-open', 'false');
  const timers = new Map();
  const exits = new Map();
  const nativeTimeout = dom.window.setTimeout.bind(dom.window);
  const nativeClearTimeout = dom.window.clearTimeout.bind(dom.window);
  let exitId = -1;
  dom.window.setTimeout = (callback, delay) => {
    if (delay !== 220) return nativeTimeout(callback, delay);
    exits.set(exitId, callback);
    return exitId--;
  };
  dom.window.clearTimeout = (id) => {
    if (exits.has(id)) exits.delete(id);
    else nativeClearTimeout(id);
  };
  let timerId = 0;
  dom.window.setInterval = (callback, delay) => {
    assert.equal(delay, 60_000);
    timers.set(++timerId, callback);
    return timerId;
  };
  dom.window.clearInterval = (id) => timers.delete(id);
  const tick = () => React.act(async () => { for (const callback of [...timers.values()]) callback(); });
  const originals = new Map();
  for (const [key, value] of Object.entries({ window: dom.window, document: dom.window.document,
    Node: dom.window.Node, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true })) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  let listener;
  let resolveRead;
  let slow = true;
  let gitState = { status: 'loading' };
  let expanded;
  let editor;
  let savedInput;
  let syncProps;
  let syncInput;
  let dashboard;
  let dashboardListener;
  const dashboardStore = {
    getSnapshot: () => dashboard,
    subscribe: (listener) => { dashboardListener = listener; return () => { dashboardListener = undefined; }; },
  };
  const invalidations = [];
  const watches = new Map();
  let nextWatch = 0;
  const { WorktreePopover } = await load('WorktreePopover.tsx', {
    react: React, 'react/jsx-runtime': jsx, 'react-dom': { createPortal },
    '@deepseek-ai/dsh-client-ui-primitives': {
      Tooltip: ({ children }) => children,
      MenuSurface: React.forwardRef((props, ref) => React.createElement('div', { ...props, ref })),
      Button: ({ children, onClick, disabled }) => React.createElement('button', { onClick, disabled }, children),
    },
    '../dsh-icons.js': {
      IconBranchOutline16: () => null,
      IconLoadingOutline16: () => React.createElement('span', { 'data-loading-icon': true }),
      IconRefreshOutline16: () => React.createElement('span', { 'data-reload-icon': true }),
    },
    './popover-target.js': selection,
    './popover-placement.js': placement,
    './popover-preference.js': preference,
    './worktree-popover.css': { default: {} },
    '../PluginAttribution.js': { PluginAttribution: () => null },
    './WorktreeDashboard.js': { useWorktreeBaselineSync: (props) => {
      syncProps = props;
      const [syncOpen, setSyncOpen] = React.useState(false);
      return { setSyncOpen, syncPending: false, syncDialog: syncOpen
        ? React.createElement('div', { role: 'dialog', 'data-sync-dialog': true },
          React.createElement('button', { onClick: () => setSyncOpen(false) }, 'cancel')) : null };
    }, WorktreeBaselineEditor: (props) => {
      editor = props;
      return React.createElement('button', { 'data-baseline-pencil': true });
    } },
    './git/WorktreeGitOverview.js': {
      useWorktreeGitOverview: () => gitState,
      WorktreeGitOverviewValue: ({ metric }) => React.createElement('span', null, metric),
    },
  });
  let context = { status: 'ready', workspaceId: 'w', sessionId: 's', workspaceTitle: 'Repo',
    value: { kind: 'worktree', workspaceId: 'w', worktreeId: 'tree' } };
  const props = { sessionId: 's', useWorktreeContext: (select) => select(context), t: (key) => key,
    dashboardStore,
    manager: {
      updateWorktreeBaseBranch: async (input) => { savedInput = input; return input.baseBranch; },
      syncWorktreeBaseline: async (input) => { syncInput = input; return { status: 'dispatched', sessionId: 'sync-session' }; },
    },
    viewReader: { invalidate: (id) => invalidations.push(id), read: () => slow
      ? new Promise((resolve) => { resolveRead = resolve; }) : Promise.resolve(view) },
    subscribeChanges: (fn) => { listener = fn; return () => { listener = undefined; }; },
    refreshContext: async () => {}, openDashboard() {}, openSession() {},
    expand: (...args) => { expanded = args; dashboard = {}; dashboardListener(); },
  };
  const root = createRoot(document.getElementById('root'));
  const render = () => React.act(async () => root.render(React.createElement(WorktreePopover, props)));
  const button = () => document.querySelector('[aria-haspopup="dialog"]');
  const open = () => React.act(async () => button().click());
  try {
    await render();
    assert.ok(document.querySelector('[role="dialog"]'), 'default is open');
    assert.equal(timers.size, 1);
    await tick();
    assert.equal(invalidations.length, 1, 'initial pending read suppresses the polling tick');
    assert.notEqual(document.activeElement.getAttribute('role'), 'dialog', 'default opening does not steal focus');
    const rows = () => [...document.querySelectorAll('[data-popover-metric]')].map((row) => row.dataset.popoverMetric);
    assert.deepEqual(rows(), ['workingTree', 'aheadBehind', 'committed']);
    assert.ok(document.querySelector('[data-loading-icon]'));
    assert.equal(document.querySelectorAll('[data-popover-placeholder]').length, 5);
    assert.ok(!document.querySelector('[role="dialog"]').textContent.includes('popover.loading'));
    const rowElements = [...document.querySelectorAll('[data-popover-metric]')];
    await React.act(async () => resolveRead(view));
    assert.ok(document.querySelector('[data-loading-icon]'), 'spinner lasts through Git loading after Workspace read');
    gitState = { status: 'ready', history: {} };
    await render();
    slow = false;
    assert.ok(document.querySelector('[data-reload-icon]'));
    assert.equal(document.querySelectorAll('[data-popover-placeholder]').length, 0);
    const readyRows = [...document.querySelectorAll('[data-popover-metric]')];
    assert.deepEqual(rows(), ['workingTree', 'aheadBehind', 'committed'], 'sync action keeps the three-row layout');
    assert.equal(readyRows[0], rowElements[0]);
    assert.equal(readyRows[2], rowElements[2]);
    await React.act(async () => document.querySelector('[data-popover-metric="aheadBehind"]').click());
    assert.ok(document.querySelector('[data-sync-dialog]'));
    assert.equal(expanded, undefined, 'ahead/behind opens sync without navigating to Dashboard');
    assert.equal(syncInput, undefined, 'opening the dialog does not dispatch a task');
    await React.act(async () => syncProps.onSyncBaseline('merge', 'main', 'sync-request'));
    assert.deepEqual(syncInput, {
      workspaceId: 'w', worktreeId: 'tree', strategy: 'merge', baseBranch: 'main', requestId: 'sync-request',
    });
    await React.act(async () => document.querySelector('[data-sync-dialog] button').click());
    assert.ok(document.querySelector('[role="dialog"]').textContent.includes('topic→main'));
    assert.ok(document.querySelector('[data-worktree-summary="tree"]'));
    assert.equal(document.querySelector('[aria-label="dialog.close"]'), null);
    assert.ok(!document.querySelector('[role="dialog"]').textContent.includes('/repo/tree'));
    assert.equal(button().getAttribute('aria-pressed'), 'true');
    assert.equal(document.querySelector('[aria-label="dashboard.openSidebar"]'), null);
    assert.deepEqual(invalidations, ['w']);
    const contentBeforeTick = document.querySelector('[data-worktree-summary]');
    await tick();
    assert.equal(invalidations.length, 2, 'idle polling invalidates only the current Workspace');
    assert.strictEqual(document.querySelector('[data-worktree-summary]'), contentBeforeTick);
    assert.equal(document.querySelectorAll('[data-popover-placeholder]').length, 0);
    await tick();
    assert.equal(invalidations.length, 3, 'fast completed reads do not leave polling locked');
    assert.equal(editor.iconOnly, true);
    await React.act(async () => editor.onSave('release', 'main'));
    assert.deepEqual(savedInput, { workspaceId: 'w', worktreeId: 'tree', baseBranch: 'release', expectedBaseBranch: 'main' });
    assert.ok(document.querySelector('[role="dialog"]').textContent.includes('topic→release'));
    slow = true;
    await React.act(async () => document.querySelector('[data-popover-refresh]').click());
    assert.ok(document.querySelector('[data-loading-icon]'));
    assert.equal(document.querySelector('[data-popover-refresh]').disabled, true);
    const pendingInvalidations = invalidations.length;
    await tick();
    assert.equal(invalidations.length, pendingInvalidations, 'slow Workspace reads never overlap with polling');
    assert.equal(document.querySelector('[data-popover-metric="aheadBehind"]').disabled, true,
      'refreshing comparison cannot start synchronization');
    assert.ok(document.querySelector('[data-worktree-summary="tree"]'), 'ready content stays while reading');
    assert.equal(document.querySelectorAll('[data-popover-placeholder]').length, 0, 'refresh retains ready metrics');
    gitState = { status: 'ready', refreshing: true, history: {} };
    await React.act(async () => resolveRead(view));
    assert.ok(document.querySelector('[data-loading-icon]'), 'spinner includes pending Git file reads');
    await tick();
    assert.equal(invalidations.length, pendingInvalidations, 'pending Git reads also suppress polling');
    gitState = { status: 'ready', history: {} };
    await render();
    assert.ok(document.querySelector('[data-reload-icon]'));
    slow = false;
    await React.act(async () => listener({ workspaceId: 'w' }));
    props.manager = { ...props.manager,
      startGitWatch: async (input) => {
        const id = String(++nextWatch);
        watches.set(id, { input });
        return id;
      },
      watchGitChanges: (id, revision, signal) => new Promise((resolve, reject) => {
        watches.get(id).notify = () => resolve(revision + 1);
        watches.get(id).idle = () => resolve(revision);
        watches.get(id).signal = signal;
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      }),
      stopGitWatch: async (id) => { watches.delete(id); return null; },
    };
    await render();
    assert.equal(watches.size, 1);
    assert.deepEqual([...watches.values()][0].input, { workspaceId: 'w', worktreeId: 'tree' });
    const beforeEvent = invalidations.length;
    const preserved = document.querySelector('[data-worktree-summary]');
    await React.act(async () => [...watches.values()][0].notify());
    assert.equal(invalidations.length, beforeEvent + 1, 'filesystem event refreshes the target');
    assert.strictEqual(document.querySelector('[data-worktree-summary]'), preserved);
    assert.equal(document.querySelectorAll('[data-popover-placeholder]').length, 0);
    await React.act(async () => [...watches.values()][0].idle());
    assert.equal(invalidations.length, beforeEvent + 1, 'empty notification wait does not read Git');
    slow = true;
    await React.act(async () => [...watches.values()][0].notify());
    await React.act(async () => [...watches.values()][0].notify());
    await React.act(async () => [...watches.values()][0].notify());
    assert.equal(invalidations.length, beforeEvent + 2, 'events never overlap an active read');
    slow = false;
    await React.act(async () => resolveRead(view));
    assert.equal(invalidations.length, beforeEvent + 3, 'events during reads queue one reconciliation');
    const watchSignal = [...watches.values()][0].signal;
    const modal = document.createElement('div'); modal.setAttribute('role', 'dialog'); document.body.append(modal);
    await React.act(async () => document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    assert.equal(button().getAttribute('aria-expanded'), 'true', 'nested modal owns Escape');
    modal.remove();
    await React.act(async () => document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    assert.equal(button().getAttribute('aria-expanded'), 'false');
    assert.equal(document.activeElement, button());
    assert.equal(watches.size, 0, 'Escape releases filesystem watches');
    assert.equal(watchSignal.aborted, true, 'Escape aborts notification wait');
    await open();
    await React.act(async () => document.getElementById('outside').dispatchEvent(new dom.window.Event('pointerdown', { bubbles: true })));
    assert.equal(button().getAttribute('aria-expanded'), 'true', 'conversation clicks keep the panel visible');
    await React.act(async () => document.getElementById('outside').focus());
    assert.equal(button().getAttribute('aria-expanded'), 'true', 'conversation focus keeps the panel visible');
    await open();
    assert.equal(button().getAttribute('aria-expanded'), 'false', 'header button closes the panel');
    assert.equal(timers.size, 0, 'closing clears the interval');
    assert.equal(watches.size, 0, 'closing releases filesystem watches');
    assert.equal(exits.size, 1, 'only a bounded visual exit timer remains');
    assert.deepEqual(storedSessionMarkers(dom), ['s']);
    await React.act(async () => document.querySelector('[data-state="closing"]')
      .dispatchEvent(new dom.window.Event('animationend', { bubbles: true })));
    assert.equal(document.querySelector('[data-worktree-popover]'), null, 'exit animation releases the visual panel');
    assert.equal(exits.size, 0, 'animationend also cancels the fallback timer');
    await React.act(async () => root.render(null));
    await render();
    assert.equal(button().getAttribute('aria-expanded'), 'false', 'closed preference survives remount');
    await open();
    let completeNative;
    let nativeCurrent;
    props.openNativeChanges = async (_record, id, isCurrent) => {
      assert.equal(id, 's');
      nativeCurrent = isCurrent;
      return new Promise((resolve) => { completeNative = resolve; });
    };
    await render();
    const committed = () => document.querySelector('[data-popover-metric="committed"]');
    await React.act(async () => committed().click());
    assert.equal(committed().disabled, true);
    await React.act(async () => completeNative('opened'));
    assert.equal(expanded, undefined, 'native Diff success does not open Dashboard');
    await React.act(async () => committed().click());
    await open();
    assert.equal(nativeCurrent(), false, 'closing invalidates native navigation immediately');
    await open();
    assert.equal(nativeCurrent(), false, 'reopening cannot revive the old click');
    await React.act(async () => completeNative('unavailable'));
    assert.equal(expanded, undefined, 'late unavailable result cannot open Dashboard');
    await React.act(async () => committed().click());
    await React.act(async () => completeNative('unavailable'));
    assert.deepEqual(expanded, ['s', 'git', 'w', 'tree'], 'unavailable Forge falls back to Dashboard');
    expanded = undefined;
    dashboard = undefined;
    await React.act(async () => dashboardListener());
    await React.act(async () => document.querySelector('[data-popover-metric]').click());
    assert.deepEqual(expanded, ['s', 'git', 'w', 'tree']);
    assert.equal(button().getAttribute('aria-expanded'), 'false');
    assert.equal(document.querySelector('[role="dialog"]'), null, 'Dashboard hides the portal');
    assert.equal(timers.size, 0, 'Dashboard clears the interval');
    assert.equal(watches.size, 0, 'Dashboard releases filesystem watches');
    assert.deepEqual(storedSessionMarkers(dom), []);
    await React.act(async () => { dashboard = undefined; dashboardListener(); });
    assert.ok(document.querySelector('[role="dialog"]'), 'returning to Session restores the open preference');
    assert.equal(timers.size, 1, 'returning creates exactly one fresh interval');
    assert.equal(watches.size, 1, 'returning starts one filesystem watch');
    context = { ...context, sessionId: 'new' }; props.sessionId = 'new';
    await React.act(async () => document.getElementById('outside').focus());
    await render();
    assert.ok(document.querySelector('[role="dialog"]'), 'Session switch preserves open state');
    assert.equal(timers.size, 1, 'Session switch replaces rather than accumulates intervals');
    assert.equal(document.activeElement.id, 'outside', 'Session switch must not steal focus');
    props.sessionId = 's'; context = { ...context, sessionId: 's' };
    await render();
    assert.equal(button().getAttribute('aria-expanded'), 'true', 'returning Session keeps open state');
    context = { ...context, value: { kind: 'main', workspaceId: 'w' } };
    props.viewReader.read = async () => ({ ...view, bindings: [] });
    await render();
    assert.deepEqual(rows(), ['workingTree'], 'Local only shows live changes');
    assert.equal(document.querySelector('[data-baseline-pencil]'), null);
    assert.equal(document.querySelector('[role="separator"]:not([data-worktree-attribution-divider])'), null,
      'Local has no comparison divider');
    assert.equal(document.querySelectorAll('[data-worktree-attribution-divider]').length, 1,
      'Local retains the attribution footer divider');
    await open();
    props.sessionId = 'next'; context = { ...context, sessionId: 'next' };
    await render();
    assert.equal(button().getAttribute('aria-expanded'), 'true', 'a different Session defaults to open');
    props.sessionId = 's'; context = { ...context, sessionId: 's' };
    await render();
    assert.equal(button().getAttribute('aria-expanded'), 'false', 'returning to a marked Session stays closed');
    // Close eleven distinct Sessions; the oldest marker must be evicted.
    for (let index = 0; index < 11; index++) {
      props.sessionId = 'session-' + index; context = { ...context, sessionId: props.sessionId };
      await render();
      assert.equal(button().getAttribute('aria-expanded'), 'true');
      await open();
    }
    const marks = () => storedSessionMarkers(dom);
    assert.deepEqual(marks(), Array.from({ length: 10 }, (_, index) => 'session-' + (index + 1)));
    await open();
    assert.ok(!marks().includes('session-10'), 'manual opening removes its marker');
    props.sessionId = 'session-0'; context = { ...context, sessionId: props.sessionId };
    await render();
    assert.equal(button().getAttribute('aria-expanded'), 'true', 'evicted Session is exposed again');
    await open();
    await React.act(async () => { for (const callback of [...exits.values()]) callback(); });
    assert.equal(document.querySelector('[data-worktree-popover]'), null, 'fallback removes the panel when animationend is absent');
    assert.equal(exits.size, 0);
    await open();
    dom.window.matchMedia = () => ({ matches: true });
    await open();
    assert.equal(document.querySelector('[data-worktree-popover]'), null, 'reduced motion skips exit retention');
    assert.equal(exits.size, 0);
    await React.act(async () => {
      dom.window.localStorage.setItem(preference.POPOVER_PREFERENCE_KEY,
        JSON.stringify({ autoOpen: true, markers: [] }));
      dom.window.dispatchEvent(new dom.window.StorageEvent('storage', { key: preference.POPOVER_PREFERENCE_KEY }));
    });
    assert.equal(button().getAttribute('aria-expanded'), 'true', 'cross-tab marker removal opens the Session');
  } finally {
    await React.act(async () => root.unmount());
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key];
    }
    dom.window.close();
  }
});

test('observePopoverCoverage tracks only the owning AppFrame and disconnects on dispose', async () => {
  const dom = new JSDOM(
    '<div id="other" data-rightbar-fullscreen="true"><div data-shell-overlay></div></div>' +
    '<div id="frame"><header><button id="trigger"></button></header><div data-shell-overlay></div></div>',
  );
  const { document } = dom.window;
  const frame = document.getElementById('frame');
  const other = document.getElementById('other');
  const trigger = document.getElementById('trigger');
  const values = [];
  const dispose = placement.observePopoverCoverage(trigger, (value) => values.push(value));
  assert.deepEqual(values, [false], 'unrelated fullscreen frame does not hide this trigger');
  other.removeAttribute('data-rightbar-fullscreen');
  await Promise.resolve();
  assert.deepEqual(values, [false]);
  frame.setAttribute('data-rightbar-fullscreen', 'true');
  await Promise.resolve();
  assert.equal(values.at(-1), true);
  frame.setAttribute('data-rightbar-fullscreen', 'false');
  await Promise.resolve();
  assert.equal(values.at(-1), false);
  frame.setAttribute('data-rightbar-fullscreen', '');
  await Promise.resolve();
  assert.equal(values.at(-1), true);
  frame.removeAttribute('data-rightbar-fullscreen');
  await Promise.resolve();
  assert.equal(values.at(-1), false);
  dispose();
  const countAfterDispose = values.length;
  frame.setAttribute('data-rightbar-fullscreen', 'true');
  await Promise.resolve();
  assert.equal(values.length, countAfterDispose, 'disposed observer stops reporting changes');
  dom.window.close();
});

test('rightbar fullscreen hides Summary without overwriting preference, restores without stealing focus, and preserves manual close', async () => {
  const dom = new JSDOM(
    '<div id="frame">' +
      '<header><div data-conversation-header-leading></div><div id="root"></div></header>' +
      '<div data-rightbar-col>' +
        '<div data-sidebar-right-session="background" hidden>' +
          '<div data-sidebar-right-panel="fullscreen" data-sidebar-right-open></div></div>' +
        '<div data-sidebar-right-session="s"><div id="panel" data-sidebar-right-panel="push">' +
          '<div data-dockkit-host="dock"><button id="rightbar-control">Rightbar</button></div></div></div></div>' +
      '<div data-shell-overlay></div>' +
    '</div>',
    { url: 'https://dsh.test' },
  );
  dom.window.ResizeObserver = class { observe() {} disconnect() {} };
  const { document } = dom.window;
  const frame = document.getElementById('frame');
  const header = document.querySelector('header');
  let headerBox = { left: 200, right: 1000, bottom: 100, height: 80 };
  header.getBoundingClientRect = () => headerBox;
  const timers = new Map();
  let timerId = 0;
  dom.window.setInterval = (callback, delay) => {
    assert.equal(delay, 60_000);
    timers.set(++timerId, callback);
    return timerId;
  };
  dom.window.clearInterval = (id) => timers.delete(id);
  const exits = new Map();
  const nativeTimeout = dom.window.setTimeout.bind(dom.window);
  const nativeClearTimeout = dom.window.clearTimeout.bind(dom.window);
  let exitId = -1;
  dom.window.setTimeout = (callback, delay) => {
    if (delay !== 220) return nativeTimeout(callback, delay);
    exits.set(exitId, callback);
    return exitId--;
  };
  dom.window.clearTimeout = (id) => {
    if (exits.has(id)) exits.delete(id);
    else nativeClearTimeout(id);
  };
  const originals = new Map();
  for (const [key, value] of Object.entries({ window: dom.window, document: dom.window.document,
    Node: dom.window.Node, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true })) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  const { WorktreePopover } = await load('WorktreePopover.tsx', {
    react: React, 'react/jsx-runtime': jsx, 'react-dom': { createPortal },
    '@deepseek-ai/dsh-client-ui-primitives': {
      Tooltip: ({ children }) => children,
      MenuSurface: React.forwardRef((props, ref) => React.createElement('div', { ...props, ref })),
    },
    '../dsh-icons.js': {
      IconBranchOutline16: () => null,
      IconLoadingOutline16: () => null,
      IconRefreshOutline16: () => null,
    },
    './popover-target.js': selection,
    './popover-placement.js': placement,
    './popover-preference.js': preference,
    './worktree-popover.css': { default: {} },
    '../PluginAttribution.js': { PluginAttribution: () => null },
    './WorktreeDashboard.js': {
      WorktreeBaselineEditor: () => null,
      useWorktreeBaselineSync: () => ({ setSyncOpen() {}, syncPending: false, syncDialog: null }),
    },
    './git/WorktreeGitOverview.js': {
      useWorktreeGitOverview: () => ({ status: 'ready', history: {} }),
      WorktreeGitOverviewValue: ({ metric }) => React.createElement('span', null, metric),
    },
  });
  let dashboard;
  let dashboardListener;
  const dashboardStore = {
    getSnapshot: () => dashboard,
    subscribe: (listener) => { dashboardListener = listener; return () => { dashboardListener = undefined; }; },
  };
  const watches = new Map();
  let nextWatch = 0;
  let reads = 0;
  let context = { status: 'ready', workspaceId: 'w', sessionId: 's', workspaceTitle: 'Repo',
    value: { kind: 'worktree', workspaceId: 'w', worktreeId: 'tree' } };
  const props = {
    sessionId: 's',
    useWorktreeContext: (select) => select(context),
    t: (key) => key,
    dashboardStore,
    manager: {
      startGitWatch: async (input) => {
        const id = String(++nextWatch);
        watches.set(id, { input });
        return id;
      },
      watchGitChanges: (id, _revision, signal) => new Promise((_resolve, reject) => {
        watches.get(id).signal = signal;
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      }),
      stopGitWatch: async (id) => { watches.delete(id); return null; },
    },
    viewReader: { invalidate() {}, read: async () => { reads++; return view; } },
    subscribeChanges: () => () => {},
    refreshContext: async () => {},
    createSession: async () => {},
    openSession() {},
    expand() {},
  };
  const root = createRoot(document.getElementById('root'));
  const render = () => React.act(async () => root.render(React.createElement(WorktreePopover, props)));
  const button = () => document.querySelector('[aria-haspopup="dialog"]');
  const rightbarControl = document.getElementById('rightbar-control');
  const closedMarks = () => storedSessionMarkers(dom);
  try {
    await render();
    assert.ok(document.querySelector('[data-worktree-popover][data-state="open"]'), 'normal layout shows Summary');
    assert.equal(button().getAttribute('aria-expanded'), 'true');
    assert.equal(timers.size, 1);
    assert.equal(watches.size, 1);
    const watchSignal = [...watches.values()][0].signal;

    // Below 768px DSH changes the offset of the already hidden dock.
    const panel = document.getElementById('panel');
    const dock = panel.querySelector('[data-dockkit-host]');
    const summary = document.querySelector('[data-worktree-popover]');
    const readsBeforeResize = reads;
    const pollBeforeResize = [...timers.keys()];
    const resize = Promise.withResolvers();
    dock.style.visibility = 'hidden';
    dock.getAnimations = () => [{ transitionProperty: 'transform', playState: 'running', finished: resize.promise }];
    await React.act(async () => { panel.setAttribute('data-sidebar-right-panel', 'fullscreen'); });
    assert.equal(placement.isPopoverCovered(button()), false, 'a hidden dock cannot cover Summary');
    assert.equal(document.querySelector('[data-worktree-popover]'), summary);
    await React.act(async () => { dock.getAnimations = () => []; resize.resolve(); });
    assert.equal(document.querySelector('[data-worktree-popover]'), summary);
    assert.equal(reads, readsBeforeResize);
    assert.equal(watchSignal.aborted, false);
    assert.equal(nextWatch, 1);
    assert.deepEqual([...timers.keys()], pollBeforeResize);

    // Entering rightbar fullscreen hides Summary immediately without touching closed preference.
    dock.style.visibility = 'visible';
    rightbarControl.focus();
    assert.equal(document.activeElement, rightbarControl);
    await React.act(async () => {
      panel.setAttribute('data-sidebar-right-open', 'true');
      const escape = new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      rightbarControl.dispatchEvent(escape);
      assert.equal(escape.defaultPrevented, false, 'the rightbar owns Escape as soon as the slide starts');
    });
    assert.equal(frame.hasAttribute('data-rightbar-fullscreen'), false, 'AppFrame reports after the slide');
    assert.equal(document.querySelector('[data-worktree-popover]'), null, 'the entering panel already covers Summary');
    assert.equal(button().getAttribute('aria-expanded'), 'false');
    assert.equal(button().getAttribute('aria-pressed'), 'false');
    assert.equal(button().getAttribute('aria-controls'), null);
    assert.equal(timers.size, 0, 'fullscreen clears polling interval');
    assert.equal(watches.size, 0, 'fullscreen releases Git watches');
    assert.equal(watchSignal.aborted, true, 'fullscreen aborts in-flight watch wait');
    assert.deepEqual(closedMarks(), [], 'fullscreen must not mark the Session as closed');

    // Escape inside fullscreen must not close Summary or move focus to the hidden trigger.
    await React.act(async () => {
      document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    assert.deepEqual(closedMarks(), []);
    assert.equal(document.activeElement, rightbarControl);

    // Exiting fullscreen restores Summary at fresh header bounds without stealing focus.
    headerBox = { left: 200, right: 760, bottom: 100, height: 80 };
    await React.act(async () => { frame.setAttribute('data-rightbar-fullscreen', 'true'); });
    assert.equal(document.querySelector('[data-worktree-popover]'), null);
    const beforeExitReads = reads;
    let finishSlide;
    let cancelSlide;
    const slide = { transitionProperty: 'transform', playState: 'running',
      finished: new Promise((_resolve, reject) => { cancelSlide = reject; }) };
    const replacement = { transitionProperty: 'transform', playState: 'running',
      finished: new Promise((resolve) => { finishSlide = resolve; }) };
    let animations = [slide];
    dock.getAnimations = () => animations;
    await React.act(async () => {
      panel.removeAttribute('data-sidebar-right-open');
      frame.removeAttribute('data-rightbar-fullscreen');
    });
    assert.equal(document.querySelector('[data-worktree-popover]'), null, 'the outgoing fullscreen dock still covers Summary');
    assert.equal(placement.isPopoverCovered(button()), true);
    assert.equal(reads, beforeExitReads);
    assert.equal(watches.size, 0);
    assert.equal(timers.size, 0);
    await React.act(async () => { animations = [replacement]; cancelSlide(new Error('slide replaced')); });
    assert.equal(document.querySelector('[data-worktree-popover]'), null, 'a replacement slide still covers Summary');
    await React.act(async () => { animations = []; finishSlide(); });
    const restored = document.querySelector('[data-worktree-popover][data-state="open"]');
    assert.ok(restored, 'exiting fullscreen restores open Summary');
    assert.equal(button().getAttribute('aria-expanded'), 'true');
    assert.equal(restored.style.left, '492px', 'restored Summary measures current header edge');
    assert.equal(document.activeElement, rightbarControl, 'restoring via fullscreen exit must not steal focus');
    assert.equal(timers.size, 1, 'restoring recreates one polling interval');
    assert.equal(watches.size, 1, 'restoring starts one Git watch');

    // Reduced motion creates no native dock transition to wait for.
    await React.act(async () => { panel.setAttribute('data-sidebar-right-open', 'true'); });
    assert.equal(document.querySelector('[data-worktree-popover]'), null);
    await React.act(async () => { panel.removeAttribute('data-sidebar-right-open'); });
    assert.ok(document.querySelector('[data-worktree-popover][data-state="open"]'));

    // An open mobile drawer owns focus and must not be covered by the panel.
    await React.act(async () => {
      frame.setAttribute('data-sidebar-drawer', 'true');
      assert.equal(placement.isPopoverCovered(button()), true);
    });
    assert.equal(document.querySelector('[data-worktree-popover]'), null);
    assert.deepEqual(closedMarks(), []);
    assert.equal(watches.size, 0);
    await React.act(async () => { frame.setAttribute('data-sidebar-collapsed', 'true'); });
    assert.ok(document.querySelector('[data-worktree-popover][data-state="open"]'));
    assert.deepEqual(closedMarks(), []);
    await React.act(async () => {
      frame.removeAttribute('data-sidebar-drawer');
      frame.removeAttribute('data-sidebar-collapsed');
    });

    // Manual close during exit animation: fullscreen cancels retention and stays closed on exit.
    await React.act(async () => button().click());
    assert.ok(document.querySelector('[data-state="closing"]'));
    assert.equal(exits.size, 1);
    assert.deepEqual(closedMarks(), ['s']);
    await React.act(async () => { frame.setAttribute('data-rightbar-fullscreen', 'true'); });
    assert.equal(document.querySelector('[data-worktree-popover]'), null);
    assert.equal(exits.size, 0, 'fullscreen cancels pending exit animation timer');
    await React.act(async () => { frame.removeAttribute('data-rightbar-fullscreen'); });
    assert.equal(document.querySelector('[data-worktree-popover]'), null, 'manually closed panel stays closed after fullscreen');
    assert.equal(button().getAttribute('aria-expanded'), 'false');
    assert.deepEqual(closedMarks(), ['s']);

    // Repeat fullscreen toggle when already closed: remains closed.
    await React.act(async () => { frame.setAttribute('data-rightbar-fullscreen', 'true'); });
    await React.act(async () => { frame.removeAttribute('data-rightbar-fullscreen'); });
    assert.equal(document.querySelector('[data-worktree-popover]'), null);
    assert.equal(button().getAttribute('aria-expanded'), 'false');

    // Reopen manually (takes focus), then combine with Dashboard and fullscreen.
    await React.act(async () => button().click());
    assert.ok(document.querySelector('[data-worktree-popover][data-state="open"]'));
    assert.equal(document.activeElement, document.querySelector('[data-worktree-popover]'));
    assert.deepEqual(closedMarks(), []);

    rightbarControl.focus();
    await React.act(async () => { dashboard = {}; dashboardListener(); });
    assert.equal(document.querySelector('[data-worktree-popover]'), null);
    await React.act(async () => { frame.setAttribute('data-rightbar-fullscreen', 'true'); });
    await React.act(async () => { frame.removeAttribute('data-rightbar-fullscreen'); });
    assert.equal(document.querySelector('[data-worktree-popover]'), null, 'Dashboard still suppresses Summary after fullscreen exit');
    await React.act(async () => { dashboard = undefined; dashboardListener(); });
    assert.ok(document.querySelector('[data-worktree-popover][data-state="open"]'));
    assert.equal(document.activeElement, rightbarControl, 'restoring after Dashboard + fullscreen does not steal focus');

    // Switching/mounting a new Session while already in fullscreen stays hidden without starting reads.
    await React.act(async () => { frame.setAttribute('data-rightbar-fullscreen', 'true'); });
    const readsWhileFullscreen = reads;
    await React.act(async () => root.unmount());
    const container = document.createElement('div');
    frame.replaceWith(container);
    const remounted = createRoot(container);
    try {
      context = { ...context, sessionId: 'other' };
      props.sessionId = 'other';
      // No owning frame exists at render time. React commits it together with the Summary.
      await React.act(async () => remounted.render(React.createElement('div', { 'data-rightbar-fullscreen': 'true' },
        React.createElement('header', null,
          React.createElement('div', { 'data-conversation-header-leading': '' }),
          React.createElement(WorktreePopover, props)),
        React.createElement('div', { 'data-shell-overlay': '' }),
        React.createElement('button', { id: 'new-rightbar-control' }))));
      assert.equal(document.querySelector('[data-worktree-popover]'), null, 'mounting during fullscreen stays hidden');
      assert.equal(reads, readsWhileFullscreen, 'mounting during fullscreen does not start reads');
      assert.equal(timers.size, 0);
      assert.equal(watches.size, 0);
      const newControl = document.getElementById('new-rightbar-control');
      newControl.focus();
      await React.act(async () => { container.firstElementChild.removeAttribute('data-rightbar-fullscreen'); });
      assert.ok(document.querySelector('[data-worktree-popover][data-state="open"]'));
      assert.equal(document.activeElement, newControl, 'exiting fullscreen after mount does not steal focus');
    } finally {
      await React.act(async () => remounted.unmount());
    }
  } finally {
    await React.act(async () => root.unmount());
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key];
    }
    dom.window.close();
  }
});


test('Git overview retains same-baseline metrics and rejects late results after baseline replacement', async () => {
  const dom = new JSDOM('<div id="root"></div>');
  const originals = new Map();
  for (const [key, value] of Object.entries({ window: dom.window, document: dom.window.document,
    IS_REACT_ACT_ENVIRONMENT: true })) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  const facts = await import('../lib/client/dashboard/git/git-facts.js');
  const { useWorktreeGitOverview } = await load('git/WorktreeGitOverview.tsx', {
    react: React, 'react/jsx-runtime': jsx,
    '../../../contract/index.js': { WORKTREE_GIT_WORKING_TREE: 'working-tree' },
    './git-facts.js': facts, './GitLineStats.js': {}, './GitCommitStats.js': {},
    '../dashboard.css': { default: {} },
  });
  const requests = [];
  const fileRequests = [];
  const manager = {
    listWorktreeCommits: (input) => new Promise((resolve) => requests.push({ input, resolve })),
    listWorktreeCommitFiles: async (input) => { fileRequests.push(input); return { files: [] }; },
  };
  let state;
  let baseline = 'main';
  let refreshKey = 0;
  let local = false;
  function Probe() {
    state = useWorktreeGitOverview({ manager, workspaceId: 'w', worktreeId: local ? 'main' : 'tree',
      defaultBaselineBranch: local ? undefined : baseline, refreshKey, workingTreeOnly: local });
    return null;
  }
  const root = createRoot(dom.window.document.getElementById('root'));
  const render = () => React.act(async () => root.render(React.createElement(Probe)));
  try {
    await render();
    assert.equal(state.status, 'loading');
    await React.act(async () => requests[0].resolve({ commits: [], behind: 3, ahead: 1 }));
    assert.equal(state.history.behind, 3);
    refreshKey++;
    await render();
    assert.equal(state.status, 'ready');
    assert.equal(state.refreshing, true);
    assert.equal(state.history.behind, 3);
    baseline = 'release';
    await render();
    assert.equal(state.status, 'loading', 'old baseline evidence cannot enable sync');
    await React.act(async () => requests[2].resolve({ commits: [], behind: 0, ahead: 4 }));
    assert.equal(state.history.behind, 0);
    await React.act(async () => requests[1].resolve({ commits: [], behind: 99, ahead: 0 }));
    assert.equal(state.history.behind, 0, 'late old baseline response must be ignored');
    assert.equal(state.refreshing, undefined);
    const historyReads = requests.length;
    local = true;
    await render();
    assert.equal(state.status, 'ready');
    assert.deepEqual(state.workingTreeFiles, []);
    assert.equal(requests.length, historyReads, 'Local does not request comparison history');
    assert.deepEqual(fileRequests.at(-1), { workspaceId: 'w', worktreeId: 'main', commit: 'working-tree' });
  } finally {
    await React.act(async () => root.unmount());
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key];
    }
    dom.window.close();
  }
});

test('auto-open preference turns Session markers into overrides of the default', async () => {
  const dom = new JSDOM('<header><div data-conversation-header-leading></div><div id="root"></div></header>', { url: 'https://dsh.test' });
  dom.window.ResizeObserver = class { observe() {} disconnect() {} };
  dom.window.document.querySelector('header').getBoundingClientRect = () =>
    ({ left: 200, right: 1000, bottom: 100, height: 80 });
  const { document } = dom.window;
  const originals = new Map();
  for (const [key, value] of Object.entries({ window: dom.window, document: dom.window.document,
    Node: dom.window.Node, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true })) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  const { WorktreePopover } = await load('WorktreePopover.tsx', {
    react: React, 'react/jsx-runtime': jsx, 'react-dom': { createPortal },
    '@deepseek-ai/dsh-client-ui-primitives': {
      Tooltip: ({ children }) => children,
      MenuSurface: React.forwardRef((props, ref) => React.createElement('div', { ...props, ref })),
    },
    '../dsh-icons.js': {
      IconBranchOutline16: () => null,
      IconLoadingOutline16: () => null,
      IconRefreshOutline16: () => null,
    },
    './popover-target.js': selection,
    './popover-placement.js': placement,
    './popover-preference.js': preference,
    './worktree-popover.css': { default: {} },
    '../PluginAttribution.js': { PluginAttribution: () => null },
    './WorktreeDashboard.js': {
      WorktreeBaselineEditor: () => null,
      useWorktreeBaselineSync: () => ({ setSyncOpen() {}, syncPending: false, syncDialog: null }),
    },
    './git/WorktreeGitOverview.js': {
      useWorktreeGitOverview: () => ({ status: 'ready', history: {} }),
      WorktreeGitOverviewValue: ({ metric }) => React.createElement('span', null, metric),
    },
  });
  const { WorktreeSettings } = await load('../settings/WorktreeSettings.tsx', {
    react: React, 'react/jsx-runtime': jsx,
    '@deepseek-ai/dsh-client-ui-primitives': {
      Button: () => null, Tag: () => null, SegmentedTabs: () => null,
      Switch: ({ checked, onChange }) => React.createElement('button', {
        role: 'switch', 'aria-checked': checked, onClick: () => onChange(!checked),
      }),
    },
    '../view/worktree-error-copy.js': {},
    './diagnostics.js': { worktreeDiagnostics: {
      subscribe: () => () => {}, getSnapshot: () => emptyEntries,
      canClearHistory: () => false, hasPendingToast: () => false,
    } },
    './settings.css': { default: {} }, './ToolSettings.js': { ToolSettings: () => null },
    '../PluginAttribution.js': { PluginAttribution: () => null },
    '../dashboard/popover-preference.js': preference,
  });
  const emptyEntries = [];
  let reads = 0;
  let subscriptions = 0;
  let releases = 0;
  let starts = 0;
  let stops = 0;
  const props = {
    sessionId: 's',
    useWorktreeContext: (select) => select({ status: 'ready', workspaceId: 'w', sessionId: 's',
      workspaceTitle: 'Repo', value: { kind: 'main', workspaceId: 'w' } }),
    t: (key) => key,
    dashboardStore: { getSnapshot: () => undefined, subscribe: () => () => {} },
    manager: {
      startGitWatch: async () => String(++starts),
      watchGitChanges: (_id, _revision, signal) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      }),
      stopGitWatch: async () => { stops++; },
    },
    viewReader: { invalidate() {}, read: async () => { reads++; return { ...view, bindings: [] }; } },
    subscribeChanges: () => { subscriptions++; return () => { releases++; }; },
    refreshContext: async () => {},
    openSession() {},
    expand() {},
  };
  const root = createRoot(document.getElementById('root'));
  const render = () => React.act(async () => root.render(React.createElement(React.Fragment, null,
    React.createElement(WorktreePopover, props), React.createElement(WorktreeSettings, { t: props.t }))));
  const button = () => document.querySelector('[aria-haspopup="dialog"]');
  const marks = () => storedSessionMarkers(dom);
  const storageListeners = new Set();
  const addListener = dom.window.addEventListener.bind(dom.window);
  const removeListener = dom.window.removeEventListener.bind(dom.window);
  dom.window.addEventListener = (name, listener, ...options) => {
    if (name === 'storage') storageListeners.add(listener);
    addListener(name, listener, ...options);
  };
  dom.window.removeEventListener = (name, listener, ...options) => {
    if (name === 'storage') storageListeners.delete(listener);
    removeListener(name, listener, ...options);
  };
  try {
    await render();
    assert.ok(storageListeners.size > 0, 'mounted surfaces observe external preferences');
    assert.equal(button().getAttribute('aria-expanded'), 'true', 'the shipped default still opens every Session');
    assert.deepEqual(marks(), []);
    await React.act(async () => button().click());
    assert.deepEqual(marks(), ['s']);
    const closedCounts = [reads, subscriptions, releases, starts, stops];
    await React.act(async () => preference.setPopoverAutoOpen(false));
    assert.equal(button().getAttribute('aria-expanded'), 'false', 'turning auto-open off collapses the panel');
    assert.deepEqual([reads, subscriptions, releases, starts, stops], closedCounts,
      'a closed Session stays closed without starting reads or subscriptions');
    await React.act(async () => button().click());
    assert.equal(button().getAttribute('aria-expanded'), 'true', 'the header button still opens the panel');
    assert.deepEqual(marks(), ['s'], 'a manual open is stored as an override of the collapsed default');
    const openCounts = [reads, subscriptions, releases, starts, stops];
    await React.act(async () => preference.setPopoverAutoOpen(true));
    assert.deepEqual([reads, subscriptions, releases, starts, stops], openCounts,
      'an open Session stays open without restarting its read/watch lifetime');
    await React.act(async () => preference.setPopoverAutoOpen(false));
    await React.act(async () => button().click());
    await React.act(async () => root.render(null));
    await render();
    assert.equal(button().getAttribute('aria-expanded'), 'true', 'the override survives a remount');
    await React.act(async () => button().click());
    assert.deepEqual(marks(), [], 'closing returns the Session to the default');
    await React.act(async () => root.render(null));
    await render();
    assert.equal(button().getAttribute('aria-expanded'), 'false', 'unmarked Sessions follow the preference');
    await React.act(async () => preference.setPopoverAutoOpen(true));
    assert.equal(button().getAttribute('aria-expanded'), 'true', 'restoring the default reopens the panel');
    const external = async (key, value) => React.act(async () => {
      if (key === null) dom.window.localStorage.clear();
      else {
        const current = preference.readPopoverPreference();
        const next = key === preference.POPOVER_AUTO_OPEN_KEY
          ? { autoOpen: value !== 'false', markers: [] }
          : { autoOpen: current.autoOpen, markers: JSON.parse(value) };
        dom.window.localStorage.setItem(preference.POPOVER_PREFERENCE_KEY, JSON.stringify(next));
      }
      dom.window.dispatchEvent(new dom.window.StorageEvent('storage', {
        key: key === null ? null : preference.POPOVER_PREFERENCE_KEY,
      }));
    });
    await external(preference.POPOVER_AUTO_OPEN_KEY, 'false');
    assert.equal(button().getAttribute('aria-expanded'), 'false', 'another window updates the panel');
    assert.equal(document.querySelector('[role="switch"]').getAttribute('aria-checked'), 'false');
    await external(preference.POPOVER_SESSION_MARKERS_KEY, '["s"]');
    assert.equal(button().getAttribute('aria-expanded'), 'true', 'another window can open this Session');
    const beforeDefaultChange = [reads, subscriptions, releases, starts, stops];
    await external(preference.POPOVER_AUTO_OPEN_KEY, 'true');
    assert.equal(button().getAttribute('aria-expanded'), 'true', 'old markers cannot invert the new default');
    assert.deepEqual([reads, subscriptions, releases, starts, stops], beforeDefaultChange);
    assert.equal(document.querySelector('[role="switch"]').getAttribute('aria-checked'), 'true');
    await external(preference.POPOVER_SESSION_MARKERS_KEY, '["other"]');
    await external(preference.POPOVER_SESSION_MARKERS_KEY, '["s"]');
    assert.equal(button().getAttribute('aria-expanded'), 'false');
    await external(null);
    assert.equal(button().getAttribute('aria-expanded'), 'true', 'storage.clear restores the shipped defaults');
    assert.equal(document.querySelector('[role="switch"]').getAttribute('aria-checked'), 'true');
    const remoteWindow = await load('popover-preference.ts');
    // Establish the single-record format before pausing this real header action.
    await React.act(async () => preference.setPopoverAutoOpen(true));
    const getItem = dom.window.Storage.prototype.getItem;
    let interleaved = false;
    const beforeClose = [reads, starts];
    dom.window.Storage.prototype.getItem = function (key) {
      const result = getItem.call(this, key);
      if (!interleaved && key === preference.POPOVER_PREFERENCE_KEY) {
        interleaved = true;
        remoteWindow.setPopoverAutoOpen(false);
      }
      return result;
    };
    await React.act(async () => button().click());
    dom.window.Storage.prototype.getItem = getItem;
    assert.equal(interleaved, true);
    assert.equal(button().getAttribute('aria-expanded'), 'false',
      'a remote default change during the header close cannot turn it into an open');
    assert.deepEqual([reads, starts], beforeClose, 'closing starts no new reads or Git watches');
    dom.window.Storage.prototype.setItem = () => { throw new Error('quota exceeded'); };
    await React.act(async () => document.querySelector('[role="switch"]').click());
    assert.equal(document.querySelector('[role="switch"]').getAttribute('aria-checked'), 'false',
      'the actual Settings switch remains usable when storage writes fail');
    assert.equal(button().getAttribute('aria-expanded'), 'false');
    await React.act(async () => button().click());
    assert.equal(button().getAttribute('aria-expanded'), 'true', 'manual opening still works in memory');
    assert.deepEqual(preference.readSessionMarkers(), ['s']);
    await React.act(async () => root.unmount());
    assert.equal(storageListeners.size, 0, 'unmount releases every storage subscription');
    assert.equal(subscriptions, releases, 'all change subscriptions are released');
    assert.equal(starts, stops, 'all Git watches are released');
  } finally {
    await React.act(async () => root.unmount());
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key];
    }
    dom.window.close();
  }
});

for (const failure of ['getter', 'getItem', 'setItem', 'removeItem']) {
  test(`popover preferences retain a consistent page-local snapshot after ${failure} failure`, async () => {
    const dom = new JSDOM('', { url: 'https://dsh.test' });
    const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
    Object.defineProperty(globalThis, 'window', { value: dom.window, configurable: true });
    const store = await load('popover-preference.ts');
    const fail = () => { throw new Error('storage unavailable'); };
    try {
      store.setPopoverSessionOpened('s', false);
      if (failure === 'getter') Object.defineProperty(dom.window, 'localStorage', { get: fail });
      else dom.window.Storage.prototype[failure] = fail;
      assert.deepEqual(store.readSessionMarkers(['s']), ['s']);
      store.setPopoverAutoOpen(false);
      assert.equal(store.readPopoverAutoOpen(), false, 'the switch must not bounce back');
      assert.deepEqual(store.readSessionMarkers(['old']), [], 'the old default markers are cleared');
      if (failure === 'setItem') {
        const otherWindow = await load('popover-preference.ts');
        assert.deepEqual(otherWindow.readPopoverPreference(), { autoOpen: true, markers: ['s'] },
          'a failed publication leaves the complete persisted pair intact for other windows');
      }
      store.setPopoverSessionOpened('opened', true);
      assert.deepEqual(store.readSessionMarkers(), ['opened']);
      store.setPopoverAutoOpen(true);
      assert.equal(store.readPopoverAutoOpen(), true);
      assert.deepEqual(store.readSessionMarkers(), []);
    } finally {
      if (original) Object.defineProperty(globalThis, 'window', original); else delete globalThis.window;
      dom.window.close();
    }
  });
}

test('unreadable storage uses the caller marker fallback on the first read', async () => {
  const dom = new JSDOM('', { url: 'https://dsh.test' });
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { value: dom.window, configurable: true });
  try {
    const store = await load('popover-preference.ts');
    Object.defineProperty(dom.window, 'localStorage', { get() { throw new Error('denied'); } });
    assert.deepEqual(store.readSessionMarkers(['s']), ['s']);
    store.setPopoverAutoOpen(false);
    assert.deepEqual(store.readSessionMarkers(['s']), [], 'new defaults do not reuse old fallback markers');
  } finally {
    if (original) Object.defineProperty(globalThis, 'window', original); else delete globalThis.window;
    dom.window.close();
  }
});

test('cross-window default and subsequent manual override survive queued storage events', async () => {
  const dom = new JSDOM('', { url: 'https://dsh.test' });
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { value: dom.window, configurable: true });
  try {
    const reader = await load('popover-preference.ts');
    const writer = await load('popover-preference.ts');
    assert.equal(reader.readPopoverAutoOpen(), true);
    writer.setPopoverAutoOpen(false);
    writer.setPopoverSessionOpened('s', true);
    assert.equal(reader.isPanelOpened(reader.readPopoverAutoOpen(), reader.readSessionMarkers(), 's'), true,
      'a new-default marker is valid even if the reader has not observed the default change yet');
    // Cold reads must reach the same result as already-mounted windows.
    const cold = await load('popover-preference.ts');
    assert.deepEqual(cold.readSessionMarkers(), ['s']);
  } finally {
    if (original) Object.defineProperty(globalThis, 'window', original); else delete globalThis.window;
    dom.window.close();
  }
});

test('malformed marker JSON preserves the saved default and permits subsequent storage repairs', async () => {
  const dom = new JSDOM('', { url: 'https://dsh.test' });
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { value: dom.window, configurable: true });
  try {
    const store = await load('popover-preference.ts');
    dom.window.localStorage.setItem(store.POPOVER_AUTO_OPEN_KEY, 'false');
    dom.window.localStorage.setItem(store.POPOVER_SESSION_MARKERS_KEY, '{broken');
    assert.equal(store.readPopoverAutoOpen(), false, 'bad markers cannot replace a valid saved default');
    assert.deepEqual(store.readSessionMarkers(), []);
    dom.window.localStorage.setItem(store.POPOVER_SESSION_MARKERS_KEY, JSON.stringify({ autoOpen: false, markers: ['s'] }));
    assert.deepEqual(store.readSessionMarkers(), ['s'], 'bad JSON does not enter permanent I/O degradation');
    dom.window.localStorage.setItem(store.POPOVER_AUTO_OPEN_KEY, 'true');
    assert.equal(store.readPopoverAutoOpen(), true);
    assert.deepEqual(store.readSessionMarkers(), [], 'old-default tagged markers are ignored');
  } finally {
    if (original) Object.defineProperty(globalThis, 'window', original); else delete globalThis.window;
    dom.window.close();
  }
});

for (const autoOpen of [true, false]) {
  test(`preference publication is atomic across every storage operation with default ${autoOpen}`, async () => {
    const dom = new JSDOM('', { url: 'https://dsh.test' });
    const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
    Object.defineProperty(globalThis, 'window', { value: dom.window, configurable: true });
    try {
      const writer = await load('popover-preference.ts');
      const reader = await load('popover-preference.ts');
      writer.setPopoverAutoOpen(autoOpen);
      writer.setPopoverSessionOpened('s', !autoOpen);
      const before = reader.readPopoverPreference();
      const next = { autoOpen: !autoOpen, markers: [] };
      const observed = [];
      const storage = dom.window.Storage.prototype;
      for (const name of ['setItem', 'removeItem']) {
        const operation = storage[name];
        storage[name] = function (...args) {
          observed.push(reader.readPopoverPreference());
          const result = operation.apply(this, args);
          observed.push(reader.readPopoverPreference());
          return result;
        };
      }
      writer.setPopoverAutoOpen(!autoOpen);
      assert.deepEqual(reader.readPopoverPreference(), next);
      assert.ok(observed.length > 0);
      for (const state of observed) {
        assert.ok(JSON.stringify(state) === JSON.stringify(before) || JSON.stringify(state) === JSON.stringify(next),
          'a reader sees only a complete old or complete new pair: ' + JSON.stringify(state));
        assert.equal(reader.isPanelOpened(state.autoOpen, state.markers, 's'), !autoOpen,
          'unchanged visibility never flips between individual Storage operations');
      }
    } finally {
      if (original) Object.defineProperty(globalThis, 'window', original); else delete globalThis.window;
      dom.window.close();
    }
  });
}

for (const pauseAt of ['auto', 'markers']) {
  test(`legacy migration rereads the atomic record after a publication during ${pauseAt} read`, async () => {
    const dom = new JSDOM('', { url: 'https://dsh.test' });
    const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
    Object.defineProperty(globalThis, 'window', { value: dom.window, configurable: true });
    try {
      const writer = await load('popover-preference.ts');
      const reader = await load('popover-preference.ts');
      dom.window.localStorage.setItem(writer.POPOVER_AUTO_OPEN_KEY, 'true');
      dom.window.localStorage.setItem(writer.POPOVER_SESSION_MARKERS_KEY, '["s"]');
      const storage = dom.window.Storage.prototype;
      const getItem = storage.getItem;
      const pauseKey = pauseAt === 'auto' ? writer.POPOVER_AUTO_OPEN_KEY : writer.POPOVER_SESSION_MARKERS_KEY;
      let published = false;
      storage.getItem = function (key) {
        const result = getItem.call(this, key);
        if (!published && key === pauseKey) {
          published = true;
          writer.setPopoverAutoOpen(false);
        }
        return result;
      };
      assert.deepEqual(reader.readPopoverPreference(), { autoOpen: false, markers: [] },
        'a committed pair replaces the whole interrupted legacy read');
      assert.equal(published, true);
      assert.deepEqual(storedSessionMarkers(dom), []);
      assert.equal(dom.window.localStorage.getItem(writer.POPOVER_SESSION_MARKERS_KEY), '["s"]',
        'migration does not mutate or delete the legacy keys');
    } finally {
      if (original) Object.defineProperty(globalThis, 'window', original); else delete globalThis.window;
      dom.window.close();
    }
  });
}

for (const opened of [false, true]) {
  test(`Session visibility intent ${opened} uses the latest default after a stale caller snapshot`, async () => {
    const dom = new JSDOM('', { url: 'https://dsh.test' });
    const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
    Object.defineProperty(globalThis, 'window', { value: dom.window, configurable: true });
    try {
      const writer = await load('popover-preference.ts');
      const reader = await load('popover-preference.ts');
      writer.setPopoverAutoOpen(!opened);
      assert.equal(reader.readPopoverPreference().autoOpen, !opened, 'the caller initially observed the old default');
      writer.setPopoverAutoOpen(opened);
      reader.setPopoverSessionOpened('s', opened);
      assert.deepEqual(reader.readPopoverPreference(), { autoOpen: opened, markers: [] },
        'saving an absolute visibility retains the already-published remote default');
    } finally {
      if (original) Object.defineProperty(globalThis, 'window', original); else delete globalThis.window;
      dom.window.close();
    }
  });
}

test('a concurrent default change cannot reinterpret a Session close operation', async () => {
  const dom = new JSDOM('', { url: 'https://dsh.test' });
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { value: dom.window, configurable: true });
  try {
    const writer = await load('popover-preference.ts');
    const reader = await load('popover-preference.ts');
    writer.setPopoverAutoOpen(true);
    const getItem = dom.window.Storage.prototype.getItem;
    let interrupted = false;
    dom.window.Storage.prototype.getItem = function (key) {
      const result = getItem.call(this, key);
      if (!interrupted && key === writer.POPOVER_PREFERENCE_KEY) {
        interrupted = true;
        writer.setPopoverAutoOpen(false);
      }
      return result;
    };
    reader.setPopoverSessionOpened('s', false);
    const state = reader.readPopoverPreference();
    assert.equal(interrupted, true);
    assert.equal(reader.isPanelOpened(state.autoOpen, state.markers, 's'), false,
      'the final whole-record publication preserves the close intent');
  } finally {
    if (original) Object.defineProperty(globalThis, 'window', original); else delete globalThis.window;
    dom.window.close();
  }
});

test('legacy arrays and storage events remain readable until the first atomic publication', async () => {
  const dom = new JSDOM('', { url: 'https://dsh.test' });
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { value: dom.window, configurable: true });
  let unsubscribe;
  try {
    const store = await load('popover-preference.ts');
    const observed = [];
    unsubscribe = store.subscribePopoverAutoOpen(() => observed.push(store.readPopoverPreference()));
    dom.window.localStorage.setItem(store.POPOVER_AUTO_OPEN_KEY, 'false');
    dom.window.localStorage.setItem(store.POPOVER_SESSION_MARKERS_KEY, '["s"]');
    dom.window.dispatchEvent(new dom.window.StorageEvent('storage', { key: store.POPOVER_AUTO_OPEN_KEY }));
    assert.deepEqual(observed.at(-1), { autoOpen: false, markers: ['s'] });
    dom.window.localStorage.setItem(store.POPOVER_SESSION_MARKERS_KEY, '["other"]');
    dom.window.dispatchEvent(new dom.window.StorageEvent('storage', { key: store.POPOVER_SESSION_MARKERS_KEY }));
    assert.deepEqual(observed.at(-1), { autoOpen: false, markers: ['other'] });
    store.setPopoverSessionOpened('s', true);
    const committed = { autoOpen: false, markers: ['other', 's'] };
    assert.deepEqual(JSON.parse(dom.window.localStorage.getItem(store.POPOVER_PREFERENCE_KEY)), committed);
    // After migration the old keys cannot override the authoritative complete record.
    dom.window.localStorage.setItem(store.POPOVER_AUTO_OPEN_KEY, 'true');
    dom.window.localStorage.setItem(store.POPOVER_SESSION_MARKERS_KEY, '[]');
    assert.deepEqual(store.readPopoverPreference(), committed);
    dom.window.localStorage.clear();
    dom.window.dispatchEvent(new dom.window.StorageEvent('storage', { key: null }));
    assert.deepEqual(observed.at(-1), { autoOpen: true, markers: [] });
  } finally {
    unsubscribe?.();
    if (original) Object.defineProperty(globalThis, 'window', original); else delete globalThis.window;
    dom.window.close();
  }
});
