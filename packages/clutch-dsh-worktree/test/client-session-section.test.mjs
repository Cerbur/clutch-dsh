import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath, URL } from 'node:url';
import test from 'node:test';
import { setTimeout } from 'node:timers';
import * as React from 'react';
import * as jsx from 'react/jsx-runtime';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import ts from 'typescript';
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store';
import { createSessionPanelPreference, SESSION_PANEL_PREFERENCE_KEY } from '../lib/client/dashboard/session-panel-preference.js';
import { createSessionPanelResources } from '../lib/client/dashboard/session-panel-resources.js';
import { observeSessionSection } from '../lib/client/dashboard/session-section-lifecycle.js';
import { selectPopoverTarget } from '../lib/client/dashboard/popover-target.js';
import { resolveWorktreeSessionContext } from '../lib/client/context/worktree-context.js';
import { createWorktreeContextProjection } from '../lib/client/context/worktree-context-store.js';
import { createWorktreeViewReader, workspacePathChangeId } from '../lib/client/view/worktree-view-read.js';
import { toWorktreeViewError } from '../lib/client/view/worktree-view-errors.js';
import * as facts from '../lib/client/dashboard/git/git-facts.js';
import { en } from '../lib/client/locales.js';

const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
async function load(file, dependencies) {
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
function createStore(initial) {
  let value = initial;
  const listeners = new Set();
  return {
    getSnapshot: () => value,
    subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    set(next) { value = next; for (const listener of listeners) listener(); },
    update(mutator) { const draft = value; mutator(draft); value = draft; for (const listener of listeners) listener(); },
  };
}
const record = { workspaceId: 'w', worktreeId: 'tree', branch: 'feature/a', baseBranch: 'main',
  absolutePath: '/repo/tree', source: 'plugin', status: 'active', health: 'ready' };
const view = { workspaceId: 'w', worktrees: [record], branches: [], knownSessionIds: ['s', 'local', 'detached'],
  bindings: [{ workspaceId: 'w', worktreeId: 'tree', sessionId: 's', status: 'active' },
    { workspaceId: 'w', worktreeId: 'tree', sessionId: 'detached', status: 'detached' }],
  checkout: { gitRootPath: '/repo', currentHead: { kind: 'branch', name: 'main', commit: 'a' } },
  readiness: { status: 'ready' }, mainInstructions: '' };
const history = { commits: [], truncated: false, ahead: 2, behind: 1 };

test('section preference defaults on and persists an explicit false independently of native and retired preferences', () => {
  const dom = new JSDOM('', { url: 'https://dsh.test' });
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: dom.window.localStorage });
  try {
    const storage = dom.window.localStorage;
    storage.setItem('dsh.sessionPanel.pinned', 'false');
    storage.setItem('dsh.sessionPanel.sectionOrder', '["environment","clutch-dsh-worktree"]');
    storage.setItem('clutch-dsh-worktree.popover-open', 'false');
    const initial = [...Object.entries(storage)];
    const preference = createSessionPanelPreference(createSnapshotStore);
    assert.equal(preference.getSnapshot(), true);
    preference.setVisible(false);
    assert.equal(storage.getItem(SESSION_PANEL_PREFERENCE_KEY), 'false');
    assert.equal(createSessionPanelPreference(createSnapshotStore).getSnapshot(), false);
    preference.setVisible(true);
    assert.equal(createSessionPanelPreference(createSnapshotStore).getSnapshot(), true);
    storage.setItem(SESSION_PANEL_PREFERENCE_KEY, 'null');
    assert.equal(createSessionPanelPreference(createSnapshotStore).getSnapshot(), true);
    for (const [key, value] of initial) assert.equal(storage.getItem(key), value);
  } finally {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else delete globalThis.localStorage;
    dom.window.close();
  }
});

test('target semantics retain Workspace membership, detached and missing-directory gates', () => {
  assert.equal(selectPopoverTarget(view, 's').kind, 'worktree');
  assert.equal(selectPopoverTarget(view, 'local', true).kind, 'main');
  assert.equal(selectPopoverTarget(view, 'local').kind, 'unbound');
  assert.equal(selectPopoverTarget(view, 'other', true).kind, 'unbound');
  assert.equal(selectPopoverTarget(view, 'detached', true).kind, 'detached');
  assert.equal(selectPopoverTarget({ ...view, readiness: { status: 'workspaceMissing' } }, 's').kind, 'missing');
  assert.equal(selectPopoverTarget({ ...view, bindings: [{ ...view.bindings[0], workspaceId: 'other' }] }, 's').kind, 'failed');
});

test('native hidden, collapse and exit states pause mounted content and observer disposal is complete', async () => {
  const dom = new JSDOM('<aside data-session-panel="docked"><section><div id="body" hidden><div id="content"></div></div></section></aside>');
  const body = dom.window.document.querySelector('#body');
  const states = [];
  const release = observeSessionSection(dom.window.document.querySelector('#content'), active => states.push(active));
  assert.deepEqual(states, [false]);
  body.hidden = false;
  await Promise.resolve();
  assert.deepEqual(states, [false, true]);
  body.parentElement.setAttribute('data-section-collapsed', '');
  body.hidden = true;
  await Promise.resolve();
  assert.deepEqual(states, [false, true, false], 'combined collapse attributes publish one transition');
  body.parentElement.removeAttribute('data-section-collapsed');
  body.hidden = false;
  await Promise.resolve();
  body.closest('aside').setAttribute('data-session-panel-motion', 'exit');
  await Promise.resolve();
  assert.equal(states.at(-1), false);
  const count = states.length;
  release();
  body.closest('aside').removeAttribute('data-session-panel-motion');
  await Promise.resolve();
  assert.equal(states.length, count);
  dom.window.close();
});

test('Chat consumers share equivalent Git reads, watch leases and scoped invalidation until last release', async () => {
  const reads = deferred(), wait = deferred();
  let starts = 0, stops = 0, queries = 0, unsubscribed = 0, change;
  const invalidations = [], notifications = [];
  const resources = createSessionPanelResources({
    listWorktreeCommits: () => { queries++; return reads.promise; },
    listWorktreeCommitFiles: () => reads.promise,
    startGitWatch: async () => { starts++; return 'lease'; },
    watchGitChanges: (_id, _revision, signal) => {
      signal.addEventListener('abort', () => wait.resolve(0), { once: true }); return wait.promise;
    },
    stopGitWatch: async () => { stops++; },
  }, { invalidate: (id) => invalidations.push(id) }, listener => {
    change = listener; return () => { unsubscribed++; };
  });
  const releaseA = resources.observeWorkspace('w', () => notifications.push('a'));
  const releaseB = resources.observeWorkspace('w', () => notifications.push('b'));
  const stopA = resources.observeGit({ workspaceId: 'w', worktreeId: 'tree' });
  const stopB = resources.observeGit({ worktreeId: 'tree', workspaceId: 'w' });
  const a = resources.manager.listWorktreeCommits({ workspaceId: 'w', worktreeId: 'tree' });
  const b = resources.manager.listWorktreeCommits({ worktreeId: 'tree', workspaceId: 'w' });
  assert.strictEqual(a, b);
  assert.equal(queries, 1);
  await Promise.resolve();
  assert.equal(starts, 1);
  change({ workspaceId: 'other' });
  assert.deepEqual(notifications, []);
  change({ workspaceId: 'w' });
  assert.deepEqual(notifications, ['a', 'b']);
  assert.deepEqual(invalidations, ['w'], 'tool monitor already invalidated the shared generation');
  releaseA(); stopA();
  assert.equal(stops, 0);
  assert.equal(unsubscribed, 0);
  resources.refresh('w');
  assert.deepEqual(invalidations, ['w', 'w']);
  assert.deepEqual(notifications, ['a', 'b', 'b']);
  reads.resolve(history); await a;
  assert.notStrictEqual(resources.manager.listWorktreeCommits({ workspaceId: 'w', worktreeId: 'tree' }), a,
    'settled reads are never cached by the resource wrapper');
  releaseB(); stopB();
  assert.equal(stops, 1);
  assert.equal(unsubscribed, 1);
  resources.dispose();
});

test('resources reset restarts backed-off watches immediately and ignores late releases after dispose', async () => {
  let starts = 0, stops = 0, unsubscribed = 0, failFirst = true;
  const invalidations = [], notifications = [];
  const resources = createSessionPanelResources({
    startGitWatch: async () => {
      starts++;
      if (failFirst) { failFirst = false; throw new Error('disconnected'); }
      return 'lease-' + starts;
    },
    watchGitChanges: (_id, _revision, signal) => new Promise(resolve => {
      signal.addEventListener('abort', () => resolve(0), { once: true });
    }),
    stopGitWatch: async () => { stops++; },
  }, { invalidate: id => invalidations.push(id) }, () => () => { unsubscribed++; });
  const releaseWs = resources.observeWorkspace('w', () => notifications.push('ws'));
  const releaseGit = resources.observeGit({ workspaceId: 'w', worktreeId: 'tree' });
  await Promise.resolve(); await Promise.resolve();
  assert.equal(starts, 1);
  resources.reset();
  await Promise.resolve(); await Promise.resolve();
  assert.equal(starts, 2, 'reconnect restarts backed-off watch without waiting 60s');
  assert.deepEqual(notifications, ['ws']);
  assert.deepEqual(invalidations, ['w', 'w']);
  resources.dispose();
  assert.equal(stops, 1);
  assert.equal(unsubscribed, 1);
  releaseWs(); releaseGit();
  assert.equal(stops, 1, 'late React unmount release does not double-stop watch');
  assert.equal(unsubscribed, 1, 'late React unmount release does not double-unsubscribe');
});

test('fallback polling skips busy consumers and clears its timer on the final release', (t) => {
  let tick, cleared = 0, busy = true, reads = 0;
  const invalidations = [];
  t.mock.method(globalThis, 'setInterval', callback => { tick = callback; return 1; });
  t.mock.method(globalThis, 'clearInterval', () => { cleared++; });
  const resources = createSessionPanelResources({}, { invalidate: id => invalidations.push(id) }, () => () => {});
  const release = resources.observeWorkspace('w', () => { reads++; }, () => busy);
  tick();
  assert.equal(reads, 0);
  assert.deepEqual(invalidations, ['w']);
  busy = false; tick();
  assert.equal(reads, 1);
  assert.deepEqual(invalidations, ['w', 'w']);
  release(); assert.equal(cleared, 1); resources.dispose();
});

test('a watch registered after its final consumer retires immediately releases the late lease', async () => {
  const start = deferred();
  const stops = [];
  const resources = createSessionPanelResources({ startGitWatch: () => start.promise,
    watchGitChanges: () => assert.fail('retired registration must never start polling'),
    stopGitWatch: async id => { stops.push(id); },
  }, {}, () => () => {});
  const release = resources.observeGit({ workspaceId: 'w', worktreeId: 'tree' });
  release(); start.resolve('late'); await Promise.resolve(); await Promise.resolve();
  assert.deepEqual(stops, ['late']); resources.dispose();
});

async function mountSection(options = {}) {
  const dom = new JSDOM('<aside data-session-panel="docked"><section data-session-panel-section="clutch-dsh-worktree"><div id="head"></div><div id="body"><div id="root"></div></div></section></aside><div id="dialogs"></div>', { url: 'https://dsh.test' });
  const originals = new Map();
  if (options.hidden) dom.window.document.querySelector('#body').hidden = true;
  for (const [key, value] of Object.entries(options.preferences ?? {})) dom.window.localStorage.setItem(key, value);
  for (const [key, value] of Object.entries({ window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true })) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  const errors = [], expanded = [], dialogs = [], editorProps = [];
  const dashboardStore = createStore(undefined);
  const dialogStore = createStore(undefined);
  let dialogToken = 0;
  let currentBaseBranch = record.baseBranch;
  const hook = await load('git/WorktreeGitOverview.tsx', {
    react: React, 'react/jsx-runtime': jsx, '../../../contract/index.js': { WORKTREE_GIT_WORKING_TREE: 'working-tree' },
    './git-facts.js': facts, './GitLineStats.js': {}, './GitCommitStats.js': {}, '../dashboard.css': { default: {} },
  });
  const { WorktreeSessionSection, WorktreeSectionSource, WorktreeSectionDialogs } = await load('WorktreeSessionSection.tsx', {
    react: React, 'react/jsx-runtime': jsx,
    '@deepseek-ai/dsh-client-ui-primitives': { Tooltip: ({ children }) => children },
    '../PluginAttribution.js': { PluginAttribution: ({ t }) => React.createElement('button', { 'data-attribution': '' }, t('attribution.label')) },
    '../dsh-icons.js': {
      IconBranchOutline16: () => React.createElement('svg', { 'data-icon': 'branch' }),
      IconChevronsUpDownOutline16: () => React.createElement('svg', { 'data-icon': 'aheadBehind' }),
      IconCompareSplitOutline16: () => React.createElement('svg', { 'data-icon': 'committed' }),
      IconEditOutline16: () => React.createElement('svg', { 'data-icon': 'edit' }),
      IconFilesDiffOutline16: () => React.createElement('svg', { 'data-icon': 'workingTree' }),
      IconLoadingOutline16: () => React.createElement('svg', { 'data-icon': 'loading' }),
      IconRefreshOutline16: () => React.createElement('svg', { 'data-icon': 'refresh' }),
    },
    './popover-target.js': { selectPopoverTarget },
    '../context/worktree-context.js': { resolveWorktreeSessionContext },
    '../view/worktree-view-errors.js': { toWorktreeViewError },
    '../surface/notification-center.js': { worktreeNotifications: { reportError: (...args) => errors.push(args) } },
    './session-section-lifecycle.js': { observeSessionSection },
    './worktree-session-section.css': { default: {} },
    './WorktreeDashboard.js': {
      WorktreeBaselineEditor: props => {
        editorProps.push(props);
        return React.createElement('div', { 'data-baseline-dialog': props.value });
      },
      useWorktreeBaselineSync: props => {
        dialogs.push(props);
        return { syncDialog: React.createElement('div', { 'data-sync-dialog': props.record.worktreeId }) };
      },
    },
    './git/WorktreeGitOverview.js': { ...hook, WorktreeGitOverviewValue: ({ state, metric }) =>
      React.createElement('span', {}, metric === 'aheadBehind' ? state.history.ahead : state.committedFiles.length) },
  });
  const counts = { workspace: 0, history: 0, files: 0, starts: 0, stops: 0, subscriptions: 0, dismiss: 0 };
  let change;
  const manager = {
    readWorkspaceNavigation: async (input) => {
      counts.workspace++;
      if (options.navigation) return options.navigation(input);
      return {
        worktrees: [{ ...record, baseBranch: currentBaseBranch }],
        bindings: view.bindings,
        checkout: view.checkout,
        gitState: { ok: true, value: { currentBranch: 'main' } },
      };
    },
    listWorktreeCommits: () => { counts.history++; return options.history ? options.history() : Promise.resolve(history); },
    listWorktreeCommitFiles: async () => { counts.files++; return { files: [] }; },
    startGitWatch: async () => { counts.starts++; return 'watch-' + counts.starts; },
    watchGitChanges: (_id, _revision, signal) => new Promise(resolve => signal.addEventListener('abort', () => resolve(0), { once: true })),
    stopGitWatch: async () => { counts.stops++; },
    listBranches: async () => [],
    updateWorktreeBaseBranch: async input => { currentBaseBranch = input.baseBranch; return input.baseBranch; },
    syncWorktreeBaseline: async () => ({ status: 'dispatched', sessionId: 'task' }),
  };
  const reader = createWorktreeViewReader(manager, () => view.knownSessionIds);
  const resources = createSessionPanelResources(manager, reader, listener => {
    counts.subscriptions++; change = listener;
    return () => { counts.subscriptions--; };
  });
  const props = {
    sessionId: 's', presentation: 'docked', dismissOverlay: () => { counts.dismiss++; },
    useWorkspaces: select => select({ items: [{ workspaceId: 'w', sessionIds: view.knownSessionIds, title: 'Local' }] }),
    t: key => key, manager: resources.manager, resources, viewReader: reader, dashboardStore, dialogStore,
    openBaselineEditor: rec => dialogStore.set({ kind: 'baseline', record: rec, token: ++dialogToken }),
    openBaselineSync: rec => dialogStore.set({ kind: 'sync', record: rec, token: ++dialogToken }),
    refreshContext: async () => {}, openSession() {}, expand: (...args) => { expanded.push(args); return true; },
    ...options.props,
  };
  const headRoot = createRoot(dom.window.document.querySelector('#head'));
  const root = createRoot(dom.window.document.querySelector('#root'));
  const dialogRoot = createRoot(dom.window.document.querySelector('#dialogs'));
  const render = async (extra = {}) => {
    Object.assign(props, extra);
    await React.act(async () => {
      if ((options.views ?? 1) === 1) {
        headRoot.render(React.createElement(WorktreeSectionSource, {
          sessionId: props.sessionId, resources, t: props.t, panelPreference: props.panelPreference,
        }));
        root.render(React.createElement('div', { 'data-chat-view': 0 },
          React.createElement(WorktreeSessionSection, props)));
      } else {
        headRoot.render(null);
        root.render(React.createElement(React.Fragment, {},
          ...Array.from({ length: options.views }, (_, index) => React.createElement('section', {
            key: index, 'data-session-panel-section': 'clutch-dsh-worktree', 'data-view-section': index,
          },
          React.createElement(WorktreeSectionSource, { sessionId: props.sessionId, resources, t: props.t, panelPreference: props.panelPreference }),
          React.createElement('div', { 'data-chat-view': index }, React.createElement(WorktreeSessionSection, props))))));
      }
      dialogRoot.render(React.createElement(WorktreeSectionDialogs, {
        dialogStore, manager: resources.manager, resources,
        refreshContext: props.refreshContext, openSession: props.openSession, t: props.t,
      }));
    });
  };
  const settle = () => React.act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  await render(); await settle();
  return { dom, root, props, render, settle, manager, reader, resources, counts, errors, expanded, dialogs, editorProps,
    dialogStore,
    setDashboard(value) { dashboardStore.set(value); },
    change: () => { reader.invalidate('w'); change?.({ workspaceId: 'w' }); },
    async close() {
      await React.act(async () => { headRoot.unmount(); root.unmount(); dialogRoot.unmount(); });
      resources.dispose(); reader.dispose(); dom.window.close();
      for (const [key, descriptor] of originals) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key];
      }
    },
  };
}

test('visibility preference empties all section outlets, releases shared consumers and revalidates only on reenable', async () => {
  const preference = createSessionPanelPreference(createSnapshotStore);
  preference.setVisible(false);
  const f = await mountSection({ views: 2, props: { panelPreference: preference } });
  try {
    const document = f.dom.window.document;
    assert.equal(document.querySelector('[data-worktree-session-section]'), null);
    assert.equal(document.querySelector('[data-attribution]'), null);
    assert.equal(f.counts.workspace, 0);
    assert.equal(f.counts.starts, 0);
    await React.act(async () => preference.setVisible(true));
    await f.settle();
    assert.equal(document.querySelectorAll('[data-worktree-session-section]').length, 2);
    assert.equal(document.querySelectorAll('[data-attribution]').length, 2);
    assert.equal(f.counts.workspace, 1);
    assert.equal(f.counts.starts, 1);
    await React.act(async () => preference.setVisible(false));
    await f.settle();
    assert.equal(document.querySelector('[data-worktree-session-section]'), null);
    assert.equal(document.querySelector('[data-popover-refresh]'), null);
    assert.equal(document.querySelector('[data-attribution]'), null);
    assert.equal(f.counts.stops, 1);
    assert.equal(f.counts.subscriptions, 0);
    const counts = { ...f.counts };
    f.resources.reset();
    f.resources.refresh('w');
    await f.settle();
    assert.deepEqual(f.counts, counts, 'disabled consumers cannot poll or react to changes/reconnect');
    await React.act(async () => preference.setVisible(true));
    await f.settle();
    assert.equal(f.counts.workspace, counts.workspace + 1);
    assert.equal(f.counts.starts, 2);
  } finally { await f.close(); }
});

test('disabling the section during history read prevents late Git-file fanout', async () => {
  const pending = deferred();
  const preference = createSessionPanelPreference(createSnapshotStore);
  const f = await mountSection({ history: () => pending.promise, props: { panelPreference: preference } });
  try {
    assert.equal(f.counts.history, 1);
    await React.act(async () => preference.setVisible(false));
    const files = f.counts.files;
    await React.act(async () => pending.resolve(history));
    await f.settle();
    assert.equal(f.counts.files, files);
    assert.equal(f.counts.stops, 1);
    assert.equal(f.errors.length, 0);
  } finally { await f.close(); }
});

test('reenabling while the official section is collapsed waits for native expansion before reading', async () => {
  const preference = createSessionPanelPreference(createSnapshotStore);
  preference.setVisible(false);
  const f = await mountSection({ hidden: true, props: { panelPreference: preference } });
  try {
    await React.act(async () => preference.setVisible(true));
    await f.settle();
    assert.equal(f.counts.workspace, 0);
    assert.equal(f.counts.starts, 0);
    await React.act(async () => { f.dom.window.document.querySelector('#body').hidden = false; });
    await f.settle();
    assert.equal(f.counts.workspace, 1);
    assert.equal(f.counts.starts, 1);
  } finally { await f.close(); }
});

test('section omits redundant worktree-name row, renders comparison + 3 iconed metric rows with visible edit button, and opens uncommitted/branch native Diff', async () => {
  let pending;
  let nextHistory = history;
  let diff = 'opened';
  const nativeCalls = [];
  const f = await mountSection({ history: () => pending?.promise ?? Promise.resolve(nextHistory),
    props: { openNativeChanges: async (rec, sid, _isCurrent, scope) => { nativeCalls.push({ rec, sid, scope }); return diff; } } });
  const document = f.dom.window.document;
  try {
    const metrics = [...document.querySelectorAll('[data-popover-metric]')].map(el => el.getAttribute('data-popover-metric'));
    assert.deepEqual(metrics, ['aheadBehind', 'committed', 'workingTree']);
    assert.equal(document.querySelectorAll('[data-session-panel-row]').length, 4, 'no redundant worktree-name row');
    assert.deepEqual([...document.querySelectorAll('[data-row-part="icon"] svg')].map(el => el.getAttribute('data-icon')),
      ['branch', 'aheadBehind', 'committed', 'workingTree'], 'every row carries a distinct official icon');
    const editButton = document.querySelector('[data-dashboard-baseline-edit]');
    assert.ok(editButton.closest('[data-row-part="trailing"]'), 'edit button lives in always-visible trailing actions, not hover-hidden menu');
    const refreshButton = document.querySelector('[data-popover-refresh]');
    assert.ok(refreshButton.closest('#head'), 'refresh button lives in the Worktree section header beside the title');
    assert.equal(document.querySelector('[data-session-panel-row] [data-popover-refresh]'), null, 'refresh button is not duplicated inside rows');
    assert.equal(document.querySelectorAll('[data-worktree-popover]').length, 0);
    assert.equal(document.querySelectorAll('[role="dialog"]').length, 0);
    const comparisonButton = document.querySelector('[data-worktree-open-dashboard]');
    assert.equal(comparisonButton.getAttribute('aria-label'), 'feature/a → main · dashboard.open');
    assert.equal(comparisonButton.querySelector('[tabindex]'), null, 'button must not nest a focusable element');
    await React.act(async () => document.querySelector('[data-popover-metric="aheadBehind"]').click());
    assert.equal(f.dialogs.at(-1).record.worktreeId, 'tree');
    assert.equal(f.dialogs.at(-1).initialOpen, true);
    assert.equal((await f.dialogs.at(-1).onSyncBaseline('rebase', 'main', 'request')).status, 'dispatched');
    await React.act(async () => editButton.click());
    assert.equal(f.editorProps.at(-1).value, 'main');
    assert.equal(f.editorProps.at(-1).dialogOnly, true);
    pending = deferred();
    await React.act(async () => document.querySelector('[data-popover-refresh]').click());
    await f.settle();
    assert.equal(document.querySelector('[data-popover-refresh]').disabled, true);
    assert.equal(document.querySelector('[data-popover-metric="aheadBehind"]').disabled, true);
    assert.equal(document.querySelectorAll('[data-popover-placeholder]').length, 0, 'same-target ready content survives refresh');
    pending.resolve({ ...history, ahead: 4 }); await f.settle(); pending = undefined;
    assert.match(document.querySelector('[data-popover-metric="aheadBehind"]').parentElement.textContent, /4/);
    await React.act(async () => { await f.editorProps.at(-1).onSave('next', 'main'); });
    await f.settle();
    assert.match(document.querySelector('[data-worktree-summary]').textContent, /next/);
    nextHistory = { commits: [], truncated: false, unavailableReason: 'baseline-missing' };
    await React.act(async () => document.querySelector('[data-popover-refresh]').click());
    await f.settle();
    assert.match(document.body.textContent, /popover.noComparison/);
    assert.equal(document.querySelector('[data-popover-metric="aheadBehind"]').disabled, true);
    nextHistory = history;
    await React.act(async () => document.querySelector('[data-popover-refresh]').click());
    await f.settle();
    await React.act(async () => comparisonButton.click());
    assert.deepEqual(f.expanded.at(-1), ['s', 'overview', 'w', 'tree']);
    const before = f.expanded.length;
    await React.act(async () => document.querySelector('[data-popover-metric="committed"]').click());
    assert.equal(f.expanded.length, before);
    assert.equal(nativeCalls.at(-1).scope, 'branch');
    await React.act(async () => document.querySelector('[data-popover-metric="workingTree"]').click());
    assert.equal(f.expanded.length, before);
    assert.equal(nativeCalls.at(-1).scope, 'uncommitted');
    diff = 'unavailable';
    await React.act(async () => document.querySelector('[data-popover-metric="committed"]').click());
    assert.equal(f.expanded.length, before + 1);
    await React.act(async () => document.querySelector('[data-popover-metric="workingTree"]').click());
    assert.equal(f.expanded.length, before + 2);
    assert.ok(f.counts.dismiss >= 6);
    diff = 'opened';
    await f.render({ sessionId: 'local' }); await f.settle();
    assert.equal(document.querySelectorAll('[data-popover-metric]').length, 1);
    assert.equal(document.querySelectorAll('[data-session-panel-row]').length, 1);
    assert.equal(document.querySelector('[data-worktree-summary]'), null);
    assert.equal(document.querySelector('[role="status"]'), null, 'healthy Local checkout does not show a redundant status banner');
    await React.act(async () => document.querySelector('[data-popover-metric="workingTree"]').click());
    assert.equal(nativeCalls.at(-1).rec.worktreeId, 'main');
    assert.equal(nativeCalls.at(-1).rec.absolutePath, '/repo');
    assert.equal(nativeCalls.at(-1).scope, 'uncommitted');
    await f.render({ sessionId: 'detached' }); await f.settle();
    assert.match(document.body.textContent, /popover.detached/);
  } finally { await f.close(); }
});

test('collapsed and exiting native containers stop reads, listeners and late history fan-out without AbortError noise; reopening revalidates', async () => {
  const pending = deferred();
  const f = await mountSection({ history: () => pending.promise });
  try {
    assert.equal(f.counts.history, 1);
    const body = f.dom.window.document.querySelector('#body');
    await React.act(async () => { body.hidden = true; await Promise.resolve(); });
    assert.equal(f.counts.stops, 1);
    assert.equal(f.counts.subscriptions, 0);
    pending.resolve(history); await f.settle();
    assert.equal(f.counts.files, 0, 'retired history cannot start file requests');
    const workspace = f.counts.workspace;
    await React.act(async () => { f.change(); });
    assert.equal(f.counts.workspace, workspace);
    await React.act(async () => { body.hidden = false; await Promise.resolve(); }); await f.settle();
    assert.equal(f.counts.subscriptions, 1);
    assert.equal(f.counts.starts, 2);
    assert.ok(f.counts.workspace > workspace);
    await React.act(async () => { body.closest('aside').setAttribute('data-session-panel-motion', 'exit'); await Promise.resolve(); });
    assert.equal(f.counts.stops, 2);
    assert.equal(f.counts.subscriptions, 0);
    assert.equal(f.errors.length, 0);
  } finally { await f.close(); }
});

test('Session replacement rejects old data and reports late Git failures once under their retired identity', async () => {
  const pending = deferred();
  const f = await mountSection({ history: () => pending.promise });
  try {
    await f.render({ sessionId: 'local' }); await f.settle();
    pending.reject({ code: 'GIT_COMMAND_FAILED', message: 'old checkout failed' }); await f.settle();
    assert.equal(f.errors.length, 1);
    assert.equal(f.errors[0][0].code, 'GIT_COMMAND_FAILED');
    assert.equal(f.errors[0][1].origin, 'retired');
    assert.equal(f.errors[0][1].context, 'w');
    assert.equal(f.dom.window.document.querySelectorAll('[data-popover-metric]').length, 1);
    assert.doesNotMatch(f.dom.window.document.body.textContent, /feature\/a/);
  } finally { await f.close(); }
});

test('real Workspace read failure arriving after Session replacement reports once as retired', async () => {
  const pending = deferred();
  const f = await mountSection({
    navigation: ({ workspaceId }) => workspaceId === 'w' ? pending.promise : Promise.resolve({
      worktrees: [], bindings: [], checkout: { gitRootPath: '/new', currentHead: { kind: 'branch', name: 'main', commit: 'b' } },
      gitState: { ok: true, value: { currentBranch: 'main' } },
    }),
  });
  try {
    await f.render({ sessionId: 'local', useWorkspaces: select => select({ phase: 'ready', items: [{ workspaceId: 'w2', title: 'New local', sessionIds: ['local'] }] }) });
    await f.settle();
    pending.reject({ code: 'WORKTREE_NOT_FOUND', message: 'old workspace read failed' });
    await f.settle();
    assert.equal(f.errors.length, 1);
    assert.equal(f.errors[0][0].code, 'WORKTREE_NOT_FOUND');
    assert.equal(f.errors[0][1].origin, 'retired');
    assert.equal(f.errors[0][1].context, 'w');
  } finally { await f.close(); }
});

test('initially collapsed content starts nothing and leaves legacy and official preferences untouched', async () => {
  const preferences = {
    'clutch-dsh-worktree.popover-preference': '{"autoOpen":false,"markers":["s"]}',
    'clutch-dsh-worktree.popover-auto-open': 'true',
    'clutch-dsh-worktree.popover-closed-sessions': '["s"]',
    'dsh.sessionPanel.pinned': 'false',
    'dsh.sessionPanel.sectionOrder': '["environment","clutch-dsh-worktree"]',
  };
  const f = await mountSection({ hidden: true, preferences });
  try {
    assert.equal(f.counts.workspace, 0);
    assert.equal(f.counts.history, 0);
    assert.equal(f.counts.starts, 0);
    await React.act(async () => { f.dom.window.document.querySelector('#body').hidden = false; await Promise.resolve(); });
    await f.settle();
    assert.equal(f.counts.workspace, 1, 'official visibility alone starts the section despite old closed preference');
    for (const [key, value] of Object.entries(preferences)) assert.equal(f.dom.window.localStorage.getItem(key), value);
  } finally { await f.close(); }
});

test('initially pending Workspace list preserves loading placeholders instead of flashing unbound', async () => {
  const f = await mountSection({
    props: { useWorkspaces: select => select({ phase: 'pending', items: [] }) },
  });
  try {
    const document = f.dom.window.document;
    assert.equal(f.counts.workspace, 0);
    assert.ok(document.querySelectorAll('[data-popover-placeholder]').length > 0);
    assert.doesNotMatch(document.body.textContent, /popover.unbound/);
    await f.render({ useWorkspaces: select => select({ phase: 'ready', items: [] }) });
    await f.settle();
    assert.match(document.body.textContent, /popover.unbound/);
    assert.equal(document.querySelector('[data-popover-refresh]'), null);
  } finally { await f.close(); }
});

test('two mounted Chat views of one Session share reads and keep a live watch when just one folds', async () => {
  const f = await mountSection({ views: 2 });
  try {
    assert.equal(f.counts.workspace, 1);
    assert.equal(f.counts.history, 1);
    assert.equal(f.counts.starts, 1);
    assert.equal(f.dom.window.document.querySelectorAll('[data-worktree-summary="tree"]').length, 2);
    assert.equal(f.dom.window.document.querySelectorAll('[data-popover-refresh]').length, 2);
    await React.act(async () => { f.dom.window.document.querySelector('[data-chat-view="0"]').hidden = true; await Promise.resolve(); });
    assert.equal(f.counts.stops, 0);
    assert.equal(f.counts.subscriptions, 1);
    assert.equal(f.dom.window.document.querySelector('[data-view-section="0"] [data-popover-refresh]'), null,
      'collapsed view hides its own header refresh button without affecting the other view');
    assert.ok(f.dom.window.document.querySelector('[data-view-section="1"] [data-popover-refresh]'));
    await React.act(async () => { f.dom.window.document.querySelector('[data-chat-view="1"]').hidden = true; await Promise.resolve(); });
    assert.equal(f.counts.stops, 1);
    assert.equal(f.counts.subscriptions, 0);
    assert.equal(f.dom.window.document.querySelectorAll('[data-popover-refresh]').length, 0);
  } finally { await f.close(); }
});

test('Workspace replacement cannot publish or continue an older Session read and logs no local AbortError', async () => {
  const pending = deferred();
  const f = await mountSection({ navigation: ({ workspaceId }) => workspaceId === 'w' ? pending.promise : Promise.resolve({
    worktrees: [], bindings: [], checkout: { gitRootPath: '/new', currentHead: { kind: 'branch', name: 'new-main', commit: 'b' } },
    gitState: { ok: true, value: { currentBranch: 'new-main' } },
  }) });
  try {
    await f.render({ sessionId: 'local', useWorkspaces: select => select({ phase: 'ready', items: [{ workspaceId: 'w2', title: 'New local', sessionIds: ['local'] }] }) });
    await f.settle();
    assert.equal(f.dom.window.document.querySelectorAll('[data-popover-metric]').length, 1);
    pending.resolve({ worktrees: view.worktrees, bindings: view.bindings, checkout: view.checkout,
      gitState: { ok: true, value: { currentBranch: 'main' } } });
    await f.settle();
    assert.doesNotMatch(f.dom.window.document.body.textContent, /feature\/a/);
    assert.equal(f.counts.history, 0);
    assert.equal(f.dom.window.document.querySelectorAll('[data-popover-metric]').length, 1);
    assert.equal(f.errors.length, 0, 'locally aborted follow-up must not report an AbortError');
  } finally { await f.close(); }
});

test('changes during a pending Workspace refresh merge into its current read without duplicate Git refreshes', async () => {
  let pending;
  const navigation = { worktrees: view.worktrees, bindings: view.bindings, checkout: view.checkout,
    gitState: { ok: true, value: { currentBranch: 'main' } } };
  const f = await mountSection({ navigation: () => pending?.promise ?? Promise.resolve(navigation) });
  try {
    pending = deferred();
    await React.act(async () => f.dom.window.document.querySelector('[data-popover-refresh]').click());
    assert.equal(f.counts.workspace, 2);
    await React.act(async () => { f.change(); f.change(); });
    assert.equal(f.counts.workspace, 2);
    const previous = pending; pending = undefined;
    previous.resolve(navigation); await f.settle(); await f.settle();
    assert.equal(f.counts.workspace, 3, 'only the current generation follows the invalidated request');
    assert.equal(f.counts.history, 2, 'coalesced event does not replay the already-covered Git refresh');
    assert.equal(f.dom.window.document.querySelectorAll('[data-popover-placeholder]').length, 0);
  } finally { await f.close(); }
});

test('native pending Workspace replay preserves ready content and its watch; a ready removal shows unbound', async () => {
  const f = await mountSection();
  try {
    const summary = f.dom.window.document.querySelector('[data-worktree-summary="tree"]');
    const reads = f.counts.workspace;
    await f.render({ useWorkspaces: select => select({ phase: 'pending', items: [] }) });
    assert.strictEqual(f.dom.window.document.querySelector('[data-worktree-summary="tree"]'), summary);
    assert.equal(f.counts.workspace, reads);
    assert.equal(f.counts.stops, 0);
    await f.render({ useWorkspaces: select => select({ phase: 'ready', items: [] }) });
    assert.match(f.dom.window.document.body.textContent, /popover.unbound/);
    assert.equal(f.counts.stops, 1);
  } finally { await f.close(); }
});

test('Dashboard suspends section reads without changing native visibility or preferences', async () => {
  const f = await mountSection();
  try {
    const document = f.dom.window.document;
    const section = document.querySelector('[data-worktree-session-section]');
    await React.act(async () => f.setDashboard({ workspaceId: 'w', worktreeId: 'tree' }));
    assert.strictEqual(document.querySelector('[data-worktree-session-section]'), section);
    assert.equal(f.counts.stops, 1);
    assert.equal(f.counts.subscriptions, 0);
    assert.equal(document.querySelector('aside').getAttribute('data-session-panel'), 'docked');
    await React.act(async () => f.setDashboard(undefined)); await f.settle();
    assert.equal(f.counts.starts, 2);
    assert.equal(f.counts.subscriptions, 1);
  } finally { await f.close(); }
});

test('pausing during a Git refresh followed by a Workspace error never deadlocks the Refresh retry button', async () => {
  let pendingHistory;
  let failWorkspace = false;
  const navigation = { worktrees: view.worktrees, bindings: view.bindings, checkout: view.checkout,
    gitState: { ok: true, value: { currentBranch: 'main' } } };
  const f = await mountSection({
    navigation: async () => { if (failWorkspace) throw { code: 'WORKTREE_NOT_FOUND', message: 'offline' }; return navigation; },
    history: () => pendingHistory?.promise ?? Promise.resolve(history),
  });
  try {
    const document = f.dom.window.document;
    pendingHistory = deferred();
    await React.act(async () => document.querySelector('[data-popover-refresh]').click());
    await f.settle();
    assert.equal(document.querySelector('[data-popover-refresh]').disabled, true);
    await React.act(async () => f.setDashboard({ workspaceId: 'w', worktreeId: 'tree' }));
    failWorkspace = true;
    await React.act(async () => f.setDashboard(undefined));
    await f.settle();
    assert.equal(document.querySelector('[data-popover-refresh]').disabled, false, 'Refresh button stays retryable after Workspace failure');
    assert.ok(document.querySelector('[data-worktree-summary="tree"]'), 'ready summary stays visible');
    pendingHistory.resolve(history);
  } finally { await f.close(); }
});

test('manual refresh errors report once with active origin (including Git retry after error) and preserve ready content', async () => {
  let workspaceFailure;
  let gitFailure;
  const navigation = { worktrees: view.worktrees, bindings: view.bindings, checkout: view.checkout,
    gitState: { ok: true, value: { currentBranch: 'main' } } };
  const f = await mountSection({
    navigation: async () => { if (workspaceFailure) throw workspaceFailure; return navigation; },
    history: () => gitFailure ? Promise.reject(gitFailure) : Promise.resolve(history),
  });
  try {
    const document = f.dom.window.document;
    workspaceFailure = { code: 'WORKTREE_NOT_FOUND', message: 'checkout gone', details: { causeCode: 'ENOENT' } };
    await React.act(async () => document.querySelector('[data-popover-refresh]').click());
    await f.settle();
    assert.equal(f.errors.length, 1);
    assert.equal(f.errors[0][1].origin, undefined, 'active retry remains eligible for the central toast policy');
    assert.equal(f.errors[0][1].context, 'w');
    assert.equal(f.errors[0][0].details.causeCode, 'ENOENT');
    assert.ok(document.querySelector('[data-worktree-summary="tree"]'));
    assert.match(document.body.textContent, /popover.failed/);

    workspaceFailure = undefined;
    gitFailure = { code: 'GIT_COMMAND_FAILED', message: 'first git error' };
    await React.act(async () => f.change());
    await f.settle();
    assert.equal(f.errors.length, 2);
    assert.equal(f.errors[1][1].origin, 'cached-refresh');

    gitFailure = { code: 'GIT_COMMAND_FAILED', message: 'manual retry git error' };
    await React.act(async () => document.querySelector('[data-popover-refresh]').click());
    await f.settle();
    assert.equal(f.errors.length, 3);
    assert.equal(f.errors[2][1].origin, undefined, 'manual retry after Git error keeps active toast origin');
  } finally { await f.close(); }
});

test('real official SessionPanel integration: resolves localized title, pauses on collapse, and keeps overlay modals open on pointerdown', async () => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'https://dsh.test' });
  const originals = new Map();
  for (const [key, value] of Object.entries({ window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true })) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  const panelBundlePath = fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-client-ui-session-panel/client'));
  const panelBundle = await readFile(panelBundlePath, 'utf8');
  const handoffs = [];
  new Function('window', panelBundle)({ __ModuleLoader__: { load(handoff) { handoffs.push(handoff); } } });
  const noopIcon = () => null;
  const panelModule = handoffs[0].factory((specifier) => {
    if (specifier === 'react') return React;
    if (specifier === 'react/jsx-runtime') return jsx;
    if (specifier === '@deepseek-ai/dsh-client-store') return { createSnapshotStore: createStore };
    if (specifier === '@deepseek-ai/dsh-client-ui-slots/client') return {
      resolveSlotLabel: label => typeof label === 'function' ? label() : label,
    };
    if (specifier === '@deepseek-ai/dsh-client-ui-primitives/client') return {
      Button: 'button', HoverCard: ({ anchor }) => anchor, HoverCardGroup: ({ children }) => children,
      IconChevronDownOutlineRegular: noopIcon, IconChevronRightOutlineRegular: noopIcon,
      IconChevronUpOutlineRegular: noopIcon, IconClockOutlineRegular: noopIcon,
      IconDatabaseOutlineRegular: noopIcon, IconDragHandleOutlineRegular: noopIcon,
      IconFolderCloseRegular: noopIcon, IconPanelRightOutlineRegular: noopIcon,
      IconRightUpOutlineRegular: noopIcon, IconStopFillRegular: noopIcon,
      StateDot: noopIcon, Tooltip: ({ children }) => children,
      isBehindModal: () => false,
      observeComposition: () => ({ guards: () => false, dispose: () => {} }),
      relativeTime: () => ({ unit: 'now', n: 0 }),
      useRowDragPreview: () => ({ start: () => {}, clear: () => false }),
    };
    throw new Error('unexpected official session-panel import: ' + specifier);
  });

  const registered = new Map();
  const slotEntries = new Map();
  const slotListeners = new Set();
  const fakePanelCtx = {
    effect: fn => fn(),
    inject: () => () => {},
    on: () => () => {},
    remote: { $host: { home: '/home/user' } },
    locale: {
      register: () => () => {},
      bind: () => key => key,
      getSnapshot: () => ({ revision: 1 }),
      subscribe: () => () => {},
    },
    reflect: { provide: () => () => {} },
    slots: {
      registerFactory: () => () => {},
      inject: (_name, cb) => cb(),
      register: (options, component) => {
        registered.set(options.name, { options, component });
        const list = slotEntries.get(options.name) ?? [];
        list.push({ options, component });
        slotEntries.set(options.name, list);
        return () => {};
      },
      entriesOfSlot: name => slotEntries.get(name) ?? [],
      getVersion: () => 1,
      subscribe: (_name, listener) => { slotListeners.add(listener); return () => slotListeners.delete(listener); },
    },
  };
  panelModule.apply(fakePanelCtx);

  const labelThunk = () => en['section.title'];
  slotEntries.get('conversation.session.panel.section').push({
    options: { id: 'clutch-dsh-worktree', order: 150, label: labelThunk },
    component: null,
  });

  const panelEntry = registered.get('conversation.chat.aside');
  const toggleEntry = registered.get('conversation.session.header.utilities');
  const panelInjected = panelEntry.options.inject();
  const toggleInjected = toggleEntry.options.inject();
  const hook = await load('git/WorktreeGitOverview.tsx', {
    react: React, 'react/jsx-runtime': jsx, '../../../contract/index.js': { WORKTREE_GIT_WORKING_TREE: 'working-tree' },
    './git-facts.js': facts, './GitLineStats.js': {}, './GitCommitStats.js': {}, '../dashboard.css': { default: {} },
  });
  const savedBases = [];
  const { WorktreeSessionSection, WorktreeSectionSource, WorktreeSectionDialogs } = await load('WorktreeSessionSection.tsx', {
    react: React, 'react/jsx-runtime': jsx,
    '@deepseek-ai/dsh-client-ui-primitives': { Tooltip: ({ children }) => children },
    '../PluginAttribution.js': {
      PluginAttribution: ({ t }) => React.createElement('button', { type: 'button', 'data-attribution': '' },
        t('attribution.label', { plugin: '@cerbur/clutch-dsh-worktree' })),
    },
    '../dsh-icons.js': {
      IconBranchOutline16: noopIcon, IconChevronsUpDownOutline16: noopIcon,
      IconCompareSplitOutline16: noopIcon, IconEditOutline16: noopIcon,
      IconFilesDiffOutline16: noopIcon, IconLoadingOutline16: noopIcon, IconRefreshOutline16: noopIcon,
    },
    './popover-target.js': { selectPopoverTarget },
    '../context/worktree-context.js': { resolveWorktreeSessionContext },
    '../view/worktree-view-errors.js': { toWorktreeViewError },
    '../surface/notification-center.js': { worktreeNotifications: { reportError: () => {} } },
    './session-section-lifecycle.js': { observeSessionSection },
    './worktree-session-section.css': { default: { sectionAttribution: 'section-attribution' } },
    './WorktreeDashboard.js': {
      WorktreeBaselineEditor: ({ value, onSave, onDismiss }) => React.createElement('div', { role: 'dialog', 'aria-modal': 'true', 'data-baseline-modal': value },
        React.createElement('button', { type: 'button', 'data-save-base': '', onClick: () => void onSave('release/next', value).then(onDismiss) }, 'Save')),
      useWorktreeBaselineSync: ({ record: rec, onDismiss }) => ({
        syncDialog: React.createElement('div', { role: 'dialog', 'aria-modal': 'true', 'data-sync-modal': rec.worktreeId },
          React.createElement('button', { type: 'button', 'data-close-sync': '', onClick: onDismiss }, 'Close')),
      }),
    },
    './git/WorktreeGitOverview.js': { ...hook, WorktreeGitOverviewValue: ({ state, metric }) =>
      React.createElement('span', {}, metric === 'aheadBehind' ? state.history.ahead : state.committedFiles.length) },
  });

  const dashboardStore = createStore(undefined);
  const dialogStore = createStore(undefined);
  let dialogToken = 0;
  const counts = { workspace: 0, starts: 0, stops: 0 };
  const manager = {
    readWorkspaceNavigation: async () => {
      counts.workspace++;
      return { worktrees: view.worktrees, bindings: view.bindings, checkout: view.checkout,
        gitState: { ok: true, value: { currentBranch: 'main' } } };
    },
    listWorktreeCommits: async () => history,
    listWorktreeCommitFiles: async () => ({ files: [] }),
    startGitWatch: async () => { counts.starts++; return 'watch-' + counts.starts; },
    watchGitChanges: (_id, _revision, signal) => new Promise(resolve => signal.addEventListener('abort', () => resolve(0), { once: true })),
    stopGitWatch: async () => { counts.stops++; },
    listBranches: async () => [],
    updateWorktreeBaseBranch: async input => { savedBases.push(input); return input.baseBranch; },
    syncWorktreeBaseline: async () => ({ status: 'dispatched', sessionId: 'task' }),
  };
  const reader = createWorktreeViewReader(manager, () => view.knownSessionIds);
  const resources = createSessionPanelResources(manager, reader, () => () => {});
  const useSnapshot = store => selector => React.useSyncExternalStore(store.subscribe, () => selector(store.getSnapshot()));

  const panelProps = {
    sessionId: 's',
    useVisibility: useSnapshot(panelInjected.hooks.visibility),
    useSections: useSnapshot(panelInjected.hooks.sections),
    useProbes: useSnapshot(panelInjected.hooks.probes),
    useActivityItems: useSnapshot(panelInjected.hooks.activityItems),
    watchActivityItems: panelInjected.watchActivityItems,
    createProbeRef: panelInjected.createProbeRef,
    closeOverlay: panelInjected.closeOverlay,
    moveSection: panelInjected.moveSection,
    useContextMenu: () => ({ getTriggerProps: () => ({}) }),
    useMediaQuery: query => query === '(prefers-reduced-motion: reduce)',
    t: key => key,
    renderSlot: (name, owner, options) => {
      if (name === 'conversation.session.panel.section.actions' && options?.entryKey === 'clutch-dsh-worktree') {
        return React.createElement(WorktreeSectionSource, {
          sessionId: 's',
          resources,
          t: (key, params = {}) => (en[key] ?? key).replace('{plugin}', params.plugin ?? ''),
        });
      }
      if (name === 'conversation.session.panel.section' && options?.only === 'clutch-dsh-worktree') {
        return React.createElement(WorktreeSessionSection, {
          ...owner, sessionId: 's',
          useWorkspaces: select => select({ phase: 'ready', items: [{ workspaceId: 'w', sessionIds: view.knownSessionIds, title: 'Local' }] }),
          t: key => en[key] ?? key,
          manager: resources.manager, resources, viewReader: reader, dashboardStore, dialogStore,
          openBaselineEditor: rec => dialogStore.set({ kind: 'baseline', record: rec, token: ++dialogToken }),
          openBaselineSync: rec => dialogStore.set({ kind: 'sync', record: rec, token: ++dialogToken }),
          refreshContext: async () => {}, openSession() {}, expand: () => true,
        });
      }
      return null;
    },
  };

  const root = createRoot(dom.window.document.querySelector('#app'));
  const settle = () => React.act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  try {
    await React.act(async () => root.render(React.createElement(React.Fragment, {},
      React.createElement(panelEntry.component, panelProps),
      React.createElement(WorktreeSectionDialogs, {
        dialogStore, manager: resources.manager, resources,
        refreshContext: async () => {}, openSession() {}, t: key => en[key] ?? key,
      }),
    )));
    // Without ResizeObserver, the official panel has no room to dock and opens as an overlay via toggle().
    await React.act(async () => toggleInjected.toggle('s'));
    await settle();
    const document = dom.window.document;
    const aside = document.querySelector('aside[data-session-panel="overlay"]');
    assert.ok(aside, 'official SessionPanel renders in overlay mode');
    const section = aside.querySelector('[data-session-panel-section="clutch-dsh-worktree"]');
    assert.ok(section);
    assert.equal(section.querySelector('[data-section-collapse]').textContent, 'Worktree', 'section heading uses resolved localized label');
    assert.equal(section.querySelector('.section-attribution').textContent, 'from @cerbur/clutch-dsh-worktree');
    const headerRefresh = section.querySelector('[data-popover-refresh]');
    assert.ok(headerRefresh, 'Refresh button renders inside the official section header');
    assert.equal(section.querySelector('[data-session-panel-row] [data-popover-refresh]'), null);
    await React.act(async () => headerRefresh.click());
    await settle();
    assert.equal(section.hasAttribute('data-section-collapsed'), false, 'clicking header Refresh must not collapse the section');
    assert.equal(counts.starts, 1);

    // Collapsing via the official section toggle keeps content mounted under hidden and pauses watches.
    await React.act(async () => section.querySelector('[data-section-collapse]').click());
    await settle();
    assert.equal(section.hasAttribute('data-section-collapsed'), true);
    assert.equal(section.querySelector('[data-popover-refresh]'), null, 'header Refresh hides while collapsed');
    assert.equal(counts.stops, 1);
    await React.act(async () => section.querySelector('[data-section-collapse]').click());
    await settle();
    assert.equal(section.hasAttribute('data-section-collapsed'), false);
    assert.ok(section.querySelector('[data-popover-refresh]'));
    assert.equal(counts.starts, 2);

    // Opening Edit Baseline from overlay dismisses the overlay and keeps the root-hosted modal alive across pointerdown.
    await React.act(async () => section.querySelector('[data-dashboard-baseline-edit]').click());
    await settle();
    assert.equal(document.querySelector('aside[data-session-panel]'), null, 'overlay dismisses cleanly when opening modal');
    const modal = document.querySelector('[data-baseline-modal="main"]');
    assert.ok(modal, 'root-hosted baseline modal stays open after overlay dismissal');
    await React.act(async () => {
      modal.dispatchEvent(new dom.window.MouseEvent('pointerdown', { bubbles: true }));
      modal.querySelector('[data-save-base]').click();
    });
    await settle();
    assert.equal(savedBases.length, 1);
    assert.equal(savedBases[0].baseBranch, 'release/next');
    assert.equal(document.querySelector('[data-baseline-modal]'), null);

    // Reopen overlay and verify Sync modal also survives overlay dismissal.
    await React.act(async () => toggleInjected.toggle('s'));
    await settle();
    await React.act(async () => document.querySelector('[data-popover-metric="aheadBehind"]').click());
    await settle();
    assert.equal(document.querySelector('aside[data-session-panel]'), null);
    assert.ok(document.querySelector('[data-sync-modal="tree"]'));
    await React.act(async () => document.querySelector('[data-close-sync]').click());
    assert.equal(document.querySelector('[data-sync-modal]'), null);
  } finally {
    await React.act(async () => root.unmount());
    resources.dispose();
    reader.dispose();
    dom.window.close();
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key];
    }
  }
});

test('notifyWorkspacePathChange invalidates with changeId, restarts only that Workspace main watch, notifies with poll=false, and is inert after dispose', async () => {
  const invalidations = [];
  const ws1Polls = [];
  const ws2Polls = [];
  const starts = [];
  const stops = [];
  let seq = 0;
  const idByLease = new Map();
  const resources = createSessionPanelResources({
    startGitWatch: async (input) => {
      const id = `lease-${++seq}`;
      starts.push([input.workspaceId, input.worktreeId]);
      idByLease.set(id, [input.workspaceId, input.worktreeId]);
      return id;
    },
    watchGitChanges: (_id, _revision, signal) => new Promise((resolve) => {
      signal.addEventListener('abort', () => resolve(0), { once: true });
    }),
    stopGitWatch: async (id) => { stops.push(idByLease.get(id)); },
  }, {
    invalidate: (workspaceId, options) => invalidations.push([workspaceId, options]),
  }, () => () => {});

  const releaseWs1 = resources.observeWorkspace('ws1', (poll) => ws1Polls.push(poll));
  const releaseWs2 = resources.observeWorkspace('ws2', (poll) => ws2Polls.push(poll));
  const stopWs1Main = resources.observeGit({ workspaceId: 'ws1', worktreeId: 'main' });
  const stopWs1Tree = resources.observeGit({ workspaceId: 'ws1', worktreeId: 'tree-1' });
  const stopWs2Main = resources.observeGit({ workspaceId: 'ws2', worktreeId: 'main' });
  await Promise.resolve();
  await Promise.resolve();

  invalidations.length = 0;
  starts.length = 0;
  stops.length = 0;

  resources.notifyWorkspacePathChange('ws1', 'ws-path-change-1');
  await Promise.resolve();
  await Promise.resolve();

  assert.deepEqual(invalidations, [['ws1', { changeId: 'ws-path-change-1' }]]);
  assert.deepEqual(stops, [['ws1', 'main']], 'only ws1 main watch stops for restart');
  assert.deepEqual(starts, [['ws1', 'main']], 'only ws1 main watch restarts; ws1 worktree and ws2 main stay untouched');
  assert.deepEqual(ws1Polls, [false], 'active listener receives poll=false');
  assert.deepEqual(ws2Polls, [], 'unrelated Workspace listener is not notified');

  resources.dispose();
  invalidations.length = 0;
  starts.length = 0;
  stops.length = 0;
  ws1Polls.length = 0;

  resources.notifyWorkspacePathChange('ws1', 'ws-path-change-2');
  await Promise.resolve();
  assert.deepEqual(invalidations, []);
  assert.deepEqual(starts, []);
  assert.deepEqual(stops, []);
  assert.deepEqual(ws1Polls, []);
  releaseWs1(); releaseWs2(); stopWs1Main(); stopWs1Tree(); stopWs2Main();
});

test('settled Workspace path change shares one Host read between context projection and active WorktreeSessionSection and restarts the main Git watch', async () => {
  const dom = new JSDOM('<aside data-session-panel="docked"><section data-session-panel-section="clutch-dsh-worktree"><div id="head"></div><div id="body"><div id="root"></div></div></section></aside>', { url: 'https://dsh.test' });
  const originals = new Map();
  for (const [key, value] of Object.entries({ window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true })) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  const hook = await load('git/WorktreeGitOverview.tsx', {
    react: React, 'react/jsx-runtime': jsx, '../../../contract/index.js': { WORKTREE_GIT_WORKING_TREE: 'working-tree' },
    './git-facts.js': facts, './GitLineStats.js': {}, './GitCommitStats.js': {}, '../dashboard.css': { default: {} },
  });
  const { WorktreeSessionSection } = await load('WorktreeSessionSection.tsx', {
    react: React, 'react/jsx-runtime': jsx,
    '@deepseek-ai/dsh-client-ui-primitives': { Tooltip: ({ children }) => children },
    '../PluginAttribution.js': { PluginAttribution: () => null },
    '../dsh-icons.js': {
      IconBranchOutline16: () => null, IconChevronsUpDownOutline16: () => null,
      IconCompareSplitOutline16: () => null, IconEditOutline16: () => null,
      IconFilesDiffOutline16: () => null, IconLoadingOutline16: () => null, IconRefreshOutline16: () => null,
    },
    './popover-target.js': { selectPopoverTarget },
    '../context/worktree-context.js': { resolveWorktreeSessionContext },
    '../view/worktree-view-errors.js': { toWorktreeViewError },
    '../surface/notification-center.js': { worktreeNotifications: { reportError: () => {} } },
    './session-section-lifecycle.js': { observeSessionSection },
    './worktree-session-section.css': { default: {} },
    './WorktreeDashboard.js': {
      WorktreeBaselineEditor: () => null,
      useWorktreeBaselineSync: () => ({ syncDialog: null }),
    },
    './git/WorktreeGitOverview.js': { ...hook, WorktreeGitOverviewValue: ({ state, metric }) =>
      React.createElement('span', { 'data-metric-value': metric },
        metric === 'workingTree' ? state.workingTreeFiles.length : state.history.ahead) },
  });

  const envState = {
    ws1: { path: '/env-a', branch: 'env-a-branch', files: [] },
    ws2: { path: '/ws2-a', branch: 'ws2-a-branch', files: [] },
  };
  const counts = { reads: [], starts: [], stops: [], invalidations: [], pathChanges: [] };
  const nativeCalls = [];
  const sessions = createStore({ current: 'local', byId: { local: {}, s2: {} } });
  const workspaces = createStore({
    phase: 'ready',
    items: [
      { workspaceId: 'ws1', title: 'One', path: '/env-a', sessionIds: ['local'] },
      { workspaceId: 'ws2', title: 'Two', path: '/ws2-a', sessionIds: ['s2'] },
    ],
  });
  let leaseSeq = 0;
  const leaseOwners = new Map();
  const manager = {
    readWorkspaceNavigation: async ({ workspaceId }) => {
      counts.reads.push(workspaceId);
      const current = envState[workspaceId];
      return {
        worktrees: [],
        bindings: [],
        checkout: {
          workspacePath: current.path,
          gitRootPath: current.path,
          currentHead: { kind: 'branch', name: current.branch, commit: `commit-${current.branch}` },
        },
        gitState: { ok: true, value: { currentBranch: current.branch } },
        mainInstructions: '',
      };
    },
    listWorktreeCommits: async () => ({ commits: [], truncated: false }),
    listWorktreeCommitFiles: async ({ workspaceId }) => ({ files: envState[workspaceId].files }),
    startGitWatch: async (input) => {
      const id = `lease-${++leaseSeq}`;
      counts.starts.push([input.workspaceId, input.worktreeId]);
      leaseOwners.set(id, [input.workspaceId, input.worktreeId]);
      return id;
    },
    watchGitChanges: (_id, _revision, signal) => new Promise((resolve) => {
      signal.addEventListener('abort', () => resolve(0), { once: true });
    }),
    stopGitWatch: async (id) => { counts.stops.push(leaseOwners.get(id)); },
  };
  const baseReader = createWorktreeViewReader(manager, (workspaceId) => {
    const snap = workspaces.getSnapshot();
    return {
      sessionIds: snap.items.find((item) => item.workspaceId === workspaceId)?.sessionIds ?? [],
      pending: snap.phase !== undefined && snap.phase !== 'ready',
    };
  });
  const reader = {
    ...baseReader,
    invalidate(workspaceId, options) {
      counts.invalidations.push([workspaceId, options?.changeId]);
      return baseReader.invalidate(workspaceId, options);
    },
  };
  const resources = createSessionPanelResources(manager, reader, () => () => {});
  const projection = createWorktreeContextProjection({
    sessions,
    workspaces,
    viewReader: reader,
    storeFactory: createSnapshotStore,
    onWorkspacePathChange: (workspaceId, changeId) => {
      counts.pathChanges.push([workspaceId, changeId]);
      resources.notifyWorkspacePathChange(workspaceId, changeId);
    },
  });
  const dashboardStore = createStore(undefined);
  const useWorkspaces = (select) => React.useSyncExternalStore(
    workspaces.subscribe,
    () => select(workspaces.getSnapshot()),
  );
  const root = createRoot(dom.window.document.querySelector('#root'));
  const settle = () => React.act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  try {
    await projection.refresh();
    await React.act(async () => {
      root.render(React.createElement(WorktreeSessionSection, {
        sessionId: 'local', presentation: 'docked', dismissOverlay: () => {},
        useWorkspaces, t: (key) => key, manager: resources.manager, resources, viewReader: reader,
        dashboardStore, openBaselineEditor: () => {}, openBaselineSync: () => {},
        openNativeChanges: async (rec, sid, _isCurrent, scope) => { nativeCalls.push({ rec, sid, scope }); return 'opened'; },
        refreshContext: async () => {}, openSession: () => {}, expand: () => true,
      }));
    });
    await settle();
    assert.equal(projection.store.getSnapshot().value.label, 'env-a-branch');
    assert.equal(dom.window.document.querySelector('[data-metric-value="workingTree"]').textContent, '0');
    assert.deepEqual(counts.starts, [['ws1', 'main']]);
    assert.deepEqual(counts.reads, ['ws1', 'ws1'], 'initial panel mount revalidates after the already-completed context read');

    counts.reads.length = 0;
    counts.starts.length = 0;
    counts.stops.length = 0;
    counts.invalidations.length = 0;
    counts.pathChanges.length = 0;

    // Pending and loading replays must not refresh or restart the watch.
    envState.ws1 = { path: '/env-pending', branch: 'stale-pending', files: [{ path: 'a.ts' }] };
    await React.act(async () => {
      workspaces.set({
        phase: 'pending',
        items: [
          { workspaceId: 'ws1', title: 'One', path: '/env-pending', sessionIds: ['local'] },
          { workspaceId: 'ws2', title: 'Two', path: '/ws2-a', sessionIds: ['s2'] },
        ],
      });
      workspaces.set({
        phase: 'loading',
        items: [
          { workspaceId: 'ws1', title: 'One', path: '/env-loading', sessionIds: ['local'] },
          { workspaceId: 'ws2', title: 'Two', path: '/ws2-a', sessionIds: ['s2'] },
        ],
      });
    });
    await settle();
    assert.deepEqual(counts.reads, []);
    assert.deepEqual(counts.starts, []);
    assert.deepEqual(counts.stops, []);
    assert.deepEqual(counts.pathChanges, []);
    assert.equal(projection.store.getSnapshot().value.label, 'env-a-branch');
    assert.equal(dom.window.document.querySelector('[data-metric-value="workingTree"]').textContent, '0');

    // Settled ready update for ws1 refreshes header context + active panel with ONE shared read and restarts main watch.
    envState.ws1 = { path: '/env-b', branch: 'env-b-branch', files: [{ path: 'a.ts' }, { path: 'b.ts' }] };
    const readyWs1 = { workspaceId: 'ws1', title: 'One', path: '/env-b', sessionIds: ['local'] };
    await React.act(async () => {
      workspaces.set({
        phase: 'ready',
        items: [
          readyWs1,
          { workspaceId: 'ws2', title: 'Two', path: '/ws2-a', sessionIds: ['s2'] },
        ],
      });
    });
    await settle();
    const expectedChangeId = workspacePathChangeId(readyWs1, 'ws1');
    assert.deepEqual(counts.pathChanges, [['ws1', expectedChangeId]]);
    assert.deepEqual(counts.invalidations, [
      ['ws1', expectedChangeId],
      ['ws1', expectedChangeId],
    ], 'context projection and session panel share the same workspacePathChangeId');
    assert.deepEqual(counts.reads, ['ws1'], 'shared invalidation triggers exactly one Host read');
    assert.deepEqual(counts.stops, [['ws1', 'main']]);
    assert.deepEqual(counts.starts, [['ws1', 'main']]);
    assert.equal(projection.store.getSnapshot().value.label, 'env-b-branch');
    assert.equal(dom.window.document.querySelector('[data-metric-value="workingTree"]').textContent, '2');

    await React.act(async () => dom.window.document.querySelector('[data-popover-metric="workingTree"]').click());
    assert.equal(nativeCalls.at(-1).rec.absolutePath, '/env-b', 'panel mainCheckoutPath updates to the new directory');

    // Non-current Workspace path change notifies onWorkspacePathChange without refreshing active ws1 header context or issuing RPCs.
    counts.reads.length = 0;
    counts.starts.length = 0;
    counts.stops.length = 0;
    counts.invalidations.length = 0;
    counts.pathChanges.length = 0;
    envState.ws2 = { path: '/ws2-b', branch: 'ws2-b-branch', files: [] };
    const readyWs2 = { workspaceId: 'ws2', title: 'Two', path: '/ws2-b', sessionIds: ['s2'] };
    await React.act(async () => {
      workspaces.set({
        phase: 'ready',
        items: [readyWs1, readyWs2],
      });
    });
    await settle();
    const expectedWs2ChangeId = workspacePathChangeId(readyWs2, 'ws2');
    assert.deepEqual(counts.pathChanges, [['ws2', expectedWs2ChangeId]]);
    assert.deepEqual(counts.reads, []);
    assert.deepEqual(counts.starts, []);
    assert.deepEqual(counts.stops, []);
    assert.equal(projection.store.getSnapshot().workspaceId, 'ws1');
    assert.equal(projection.store.getSnapshot().value.label, 'env-b-branch');
  } finally {
    await React.act(async () => { root.unmount(); });
    projection.dispose();
    resources.dispose();
    baseReader.dispose();
    dom.window.close();
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key];
    }
  }
});
