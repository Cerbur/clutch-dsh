import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { URL } from 'node:url';
import * as React from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import ts from 'typescript';

import {
  WORKTREE_EXPAND_STATE_STORAGE_KEY,
  allowsMultipleWorkspaces,
  createWorktreeExpandStateStore,
  isMainExpanded,
  isWorkspaceExpanded,
  isWorktreeExpanded,
  resolveOpenWorkspaceId,
} from '../lib/client/view/worktree-expand-state.js';

const expandStateModule = {
  allowsMultipleWorkspaces,
  isMainExpanded,
  isWorkspaceExpanded,
  isWorktreeExpanded,
  resolveOpenWorkspaceId,
};

async function loadSource(path, dependencies = {}) {
  const source = await readFile(new URL('../src/client/' + path, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
      target: ts.ScriptTarget.ES2022,
    },
  });
  const exports = {};
  new Function('require', 'exports', outputText)((name) => dependencies[name] ?? {}, exports);
  return exports;
}

const selectors = await loadSource('surface/selectors.ts');
const { useSessionExpansion } = await loadSource('surface/state/useSessionExpansion.tsx', {
  react: React,
  '../selectors.js': selectors,
  '../../view/worktree-expand-state.js': expandStateModule,
  '../../session/worktree-session-position.js': {
    scrollCurrentSessionIntoView: () => true,
  },
});

function createMemoryStorage() {
  const values = new Map();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, String(value));
    },
    removeItem: (key) => {
      values.delete(key);
    },
    clear: () => {
      values.clear();
    },
  };
}

function createPersistedSnapshotFactory(storage) {
  return function createSnapshotStore(initial, options) {
    let snapshot = initial;
    const subscribers = new Set();
    const persistName = options?.persist?.name;
    if (persistName !== undefined) {
      try {
        const raw = storage.getItem(persistName);
        if (raw !== null) snapshot = JSON.parse(raw);
      } catch {
        // Optional browser-local persistence.
      }
    }
    const publish = () => {
      for (const listener of subscribers) listener();
    };
    const persist = () => {
      if (persistName === undefined) return;
      try {
        storage.setItem(persistName, JSON.stringify(snapshot));
      } catch {
        // Optional browser-local persistence.
      }
    };
    return {
      getSnapshot: () => snapshot,
      subscribe: (listener) => {
        subscribers.add(listener);
        return () => subscribers.delete(listener);
      },
      set: (next) => {
        snapshot = next;
        persist();
        publish();
      },
      update: (mutator) => {
        const draft = globalThis.structuredClone(snapshot);
        mutator(draft);
        snapshot = draft;
        persist();
        publish();
      },
    };
  };
}

function defaultFixtures() {
  const workspaces = {
    phase: 'ready',
    items: [
      { workspaceId: 'ws-1', sessionIds: ['s1'] },
      { workspaceId: 'ws-2', sessionIds: ['s2'] },
      { workspaceId: 'ws-3', sessionIds: ['s3'] },
    ],
  };
  const views = [
    {
      workspaceId: 'ws-1',
      worktrees: [{ workspaceId: 'ws-1', worktreeId: 'wt-1', status: 'active' }],
      bindings: [],
      knownSessionIds: ['s1'],
    },
    {
      workspaceId: 'ws-2',
      worktrees: [{ workspaceId: 'ws-2', worktreeId: 'wt-2', status: 'active' }],
      bindings: [{ workspaceId: 'ws-2', worktreeId: 'wt-2', sessionId: 's2', status: 'active' }],
      knownSessionIds: ['s2'],
    },
    {
      workspaceId: 'ws-3',
      worktrees: [{ workspaceId: 'ws-3', worktreeId: 'wt-3', status: 'active' }],
      bindings: [],
      knownSessionIds: ['s3'],
    },
  ];
  return { workspaces, views };
}

async function mountHarness(t, options = {}) {
  const dom = new JSDOM('<div id="root"></div>', { url: 'https://dsh.test' });
  const originals = new Map();
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    Node: dom.window.Node,
    requestAnimationFrame: (callback) => {
      callback(0);
      return 1;
    },
    cancelAnimationFrame: () => {},
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }

  const storage = options.storage ?? createMemoryStorage();
  const expandState =
    options.expandState ?? createWorktreeExpandStateStore(createPersistedSnapshotFactory(storage));
  const { workspaces: initialWorkspaces, views: initialViews } = defaultFixtures();

  let state = {
    mode: options.mode ?? 'worktree',
    currentSessionId: options.currentSessionId,
    workspaces: options.workspaces ?? initialWorkspaces,
    readStatus: options.readStatus ?? 'ready',
    views: options.views ?? initialViews,
  };
  let latest;
  const openSnapshots = [];

  function Host({ current }) {
    const expandSnapshot = React.useSyncExternalStore(
      expandState.subscribe,
      expandState.getSnapshot,
      expandState.getSnapshot,
    );
    const workspaceIds = React.useMemo(
      () => current.workspaces.items.map((item) => item.workspaceId),
      [current.workspaces.items],
    );
    const viewByWorkspace = React.useMemo(
      () => new Map(current.views.map((view) => [view.workspaceId, view])),
      [current.views],
    );
    const expansion = useSessionExpansion({
      read: {
        readState: { status: current.readStatus, views: current.views },
        viewByWorkspace,
      },
      source: {
        currentSessionId: current.currentSessionId,
        workspaces: current.workspaces,
        mode: current.mode,
        expandSnapshot,
        workspaceIds,
      },
      props: { expandState },
    });
    latest = expansion;
    openSnapshots.push(workspaceIds.filter((id) => expansion.isWorkspaceOpen(id)));
    return null;
  }

  const root = createRoot(dom.window.document.getElementById('root'));
  let disposed = false;
  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    await React.act(async () => {
      root.unmount();
    });
    dom.window.close();
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  };
  const render = async (patch = {}) => {
    state = { ...state, ...patch };
    await React.act(async () => {
      root.render(React.createElement(Host, { current: state }));
    });
  };
  const act = async (fn) => {
    await React.act(async () => {
      fn(latest);
    });
  };

  t.after(dispose);

  await render();

  return {
    storage,
    expandState,
    openSnapshots,
    render,
    act,
    dispose,
    get expansion() {
      return latest;
    },
    openWorkspaceIds: () =>
      state.workspaces.items
        .map((item) => item.workspaceId)
        .filter((id) => latest.isWorkspaceOpen(id)),
  };
}

test('keeps single-Workspace expansion by default when the setting is off', async (t) => {
  const h = await mountHarness(t, { currentSessionId: 's1' });

  assert.equal(allowsMultipleWorkspaces(h.expandState.getSnapshot()), false);
  assert.deepEqual(h.openWorkspaceIds(), ['ws-1']);

  await h.act((expansion) => expansion.toggleWorkspace('ws-2'));
  assert.deepEqual(h.openWorkspaceIds(), ['ws-2']);
  assert.deepEqual(h.expandState.getSnapshot().collapsedWorkspaceIds, {
    'ws-1': true,
    'ws-3': true,
  });

  await h.act((expansion) => expansion.toggleWorkspace('ws-2'));
  assert.deepEqual(h.openWorkspaceIds(), []);

  await h.render({ currentSessionId: 's2' });
  assert.deepEqual(h.openWorkspaceIds(), ['ws-2']);
});

test('allows expanding multiple Workspaces and collapsing each independently when enabled', async (t) => {
  const h = await mountHarness(t, { currentSessionId: 's1' });
  assert.deepEqual(h.openWorkspaceIds(), ['ws-1']);

  // Turning on multi-expand keeps currently collapsed Workspaces collapsed until toggled.
  await h.act(() => h.expandState.actions.setAllowMultipleWorkspaces(true));
  assert.deepEqual(h.openWorkspaceIds(), ['ws-1']);

  // Expanding additional Workspaces preserves already expanded ones.
  await h.act((expansion) => expansion.toggleWorkspace('ws-2'));
  assert.deepEqual(h.openWorkspaceIds(), ['ws-1', 'ws-2']);

  await h.act((expansion) => expansion.toggleWorkspace('ws-3'));
  assert.deepEqual(h.openWorkspaceIds(), ['ws-1', 'ws-2', 'ws-3']);

  // Mark transient 5-row overflow in ws-1 and ws-2; collapsing ws-2 clears only ws-2's groups.
  await h.act((expansion) => {
    expansion.setExpandedSessionGroups({
      'main:ws-1': true,
      'worktree:wt-2': true,
    });
  });
  await h.act((expansion) => expansion.toggleWorkspace('ws-2'));
  assert.deepEqual(h.openWorkspaceIds(), ['ws-1', 'ws-3']);
  assert.deepEqual(h.expansion.expandedSessionGroups, { 'main:ws-1': true });

  // Each remaining Workspace can still be collapsed individually, including the current Session's.
  await h.act((expansion) => expansion.toggleWorkspace('ws-1'));
  assert.deepEqual(h.openWorkspaceIds(), ['ws-3']);

  await h.act((expansion) => expansion.toggleWorkspace('ws-3'));
  assert.deepEqual(h.openWorkspaceIds(), []);
});

test('persists multi-expand preference and expanded Workspaces across reload and pending replays', async (t) => {
  const storage = createMemoryStorage();
  const first = await mountHarness(t, { storage, currentSessionId: 's1' });

  await first.act(() => first.expandState.actions.setAllowMultipleWorkspaces(true));
  await first.act((expansion) => expansion.toggleWorkspace('ws-2'));
  assert.deepEqual(first.openWorkspaceIds(), ['ws-1', 'ws-2']);
  assert.deepEqual(JSON.parse(storage.getItem(WORKTREE_EXPAND_STATE_STORAGE_KEY)), {
    collapsedWorkspaceIds: { 'ws-3': true },
    collapsedMainWorkspaceIds: {},
    collapsedWorktreeIds: {},
    allowMultipleWorkspaces: true,
  });
  await first.dispose();

  // Simulate a page reload starting in pending list phase before ready projections arrive.
  const reloaded = await mountHarness(t, {
    storage,
    currentSessionId: 's1',
    readStatus: 'loading',
    workspaces: { phase: 'pending', items: [] },
    views: [],
  });
  assert.equal(allowsMultipleWorkspaces(reloaded.expandState.getSnapshot()), true);
  assert.deepEqual(reloaded.expandState.getSnapshot().collapsedWorkspaceIds, { 'ws-3': true });

  const { workspaces, views } = defaultFixtures();
  await reloaded.render({ readStatus: 'ready', workspaces, views });
  assert.deepEqual(reloaded.openWorkspaceIds(), ['ws-1', 'ws-2']);
  assert.equal(allowsMultipleWorkspaces(reloaded.expandState.getSnapshot()), true);
});

test('converges deterministically when switching from multi-expand back to single-expand', async (t) => {
  // Case A: current Session is in ws-2 (visited previously in single mode too); keep ws-2 and clear collapsed ws-1 groups.
  const a = await mountHarness(t, { currentSessionId: 's2' });
  assert.deepEqual(a.openWorkspaceIds(), ['ws-2']);
  await a.act(() => a.expandState.actions.setAllowMultipleWorkspaces(true));
  await a.act((expansion) => expansion.toggleWorkspace('ws-1'));
  await a.act((expansion) => {
    expansion.setExpandedSessionGroups({ 'main:ws-1': true, 'worktree:wt-2': true });
  });
  assert.deepEqual(a.openWorkspaceIds(), ['ws-1', 'ws-2']);

  await a.act(() => a.expandState.actions.setAllowMultipleWorkspaces(false));
  assert.deepEqual(a.openWorkspaceIds(), ['ws-2']);
  assert.deepEqual(a.expandState.getSnapshot().collapsedWorkspaceIds, {
    'ws-1': true,
    'ws-3': true,
  });
  assert.deepEqual(a.expansion.expandedSessionGroups, { 'worktree:wt-2': true });

  // Collapsing ws-2 after convergence collapses all (does not revive ws-1).
  await a.act((expansion) => expansion.toggleWorkspace('ws-2'));
  assert.deepEqual(a.openWorkspaceIds(), []);
  await a.dispose();

  // Case B: current Session's Workspace (ws-2) was manually collapsed; keep first expanded Workspace (ws-1).
  const b = await mountHarness(t, { currentSessionId: 's2' });
  await b.act(() => b.expandState.actions.setAllowMultipleWorkspaces(true));
  await b.act((expansion) => expansion.toggleWorkspace('ws-1'));
  await b.act((expansion) => expansion.toggleWorkspace('ws-3'));
  await b.act((expansion) => expansion.toggleWorkspace('ws-2'));
  assert.deepEqual(b.openWorkspaceIds(), ['ws-1', 'ws-3']);

  await b.act(() => b.expandState.actions.setAllowMultipleWorkspaces(false));
  assert.deepEqual(b.openWorkspaceIds(), ['ws-1']);
  assert.deepEqual(b.expandState.getSnapshot().collapsedWorkspaceIds, {
    'ws-2': true,
    'ws-3': true,
  });
  await b.dispose();

  // Case C: manually re-expanding previously suppressed current Session's Workspace (ws-2) restores it as kept target.
  const c = await mountHarness(t, { currentSessionId: 's2' });
  await c.act(() => c.expandState.actions.setAllowMultipleWorkspaces(true));
  await c.act((expansion) => expansion.toggleWorkspace('ws-1'));
  await c.act((expansion) => expansion.toggleWorkspace('ws-2')); // collapse & suppress ws-2
  await c.act((expansion) => expansion.toggleWorkspace('ws-2')); // re-expand & unsuppress ws-2
  assert.deepEqual(c.openWorkspaceIds(), ['ws-1', 'ws-2']);

  await c.act(() => c.expandState.actions.setAllowMultipleWorkspaces(false));
  assert.deepEqual(c.openWorkspaceIds(), ['ws-2']);
  await c.dispose();

  // Case D: no current Session; keep first currently expanded Workspace in list order (ws-2).
  const d = await mountHarness(t, { currentSessionId: undefined });
  await d.act(() => d.expandState.actions.setAllowMultipleWorkspaces(true));
  await d.act((expansion) => expansion.toggleWorkspace('ws-2'));
  await d.act((expansion) => expansion.toggleWorkspace('ws-3'));
  await d.act((expansion) => expansion.toggleWorkspace('ws-1'));
  assert.deepEqual(d.openWorkspaceIds(), ['ws-2', 'ws-3']);

  await d.act(() => d.expandState.actions.setAllowMultipleWorkspaces(false));
  assert.deepEqual(d.openWorkspaceIds(), ['ws-2']);
  await d.dispose();

  // Case E: all Workspaces collapsed; turning multi-expand off keeps all collapsed.
  const e = await mountHarness(t, { currentSessionId: undefined });
  await e.act(() => e.expandState.actions.setAllowMultipleWorkspaces(true));
  await e.act((expansion) => expansion.toggleWorkspace('ws-1'));
  assert.deepEqual(e.openWorkspaceIds(), []);

  await e.act(() => e.expandState.actions.setAllowMultipleWorkspaces(false));
  assert.deepEqual(e.openWorkspaceIds(), []);
  await e.dispose();

  // Case F: switched off while outside Worktree mode; entering Worktree mode paints only one open Workspace.
  const storageF = createMemoryStorage();
  storageF.setItem(
    WORKTREE_EXPAND_STATE_STORAGE_KEY,
    JSON.stringify({
      collapsedWorkspaceIds: { 'ws-3': true },
      collapsedMainWorkspaceIds: {},
      collapsedWorktreeIds: {},
      allowMultipleWorkspaces: true,
    }),
  );
  const f = await mountHarness(t, {
    storage: storageF,
    mode: 'workspace-session',
    currentSessionId: 's2',
  });
  await f.act(() => f.expandState.actions.setAllowMultipleWorkspaces(false));
  f.openSnapshots.length = 0;
  await f.render({ mode: 'worktree' });
  assert.ok(f.openSnapshots.every((ids) => ids.length <= 1));
  assert.deepEqual(f.openWorkspaceIds(), ['ws-2']);
});

test('leaving a temporary Workspace resets only its overflow when it closes', async (t) => {
  const h = await mountHarness(t, { currentSessionId: 's1' });
  await h.act(() => h.expandState.actions.setAllowMultipleWorkspaces(true));
  await h.act((expansion) => expansion.toggleSessionGroup('worktree:wt-1', false));
  await h.render({ currentSessionId: 's3' });
  assert.deepEqual(h.openWorkspaceIds(), ['ws-1', 'ws-3']);
  await h.act((expansion) => expansion.toggleSessionGroup('worktree:wt-3', false));
  assert.equal(h.expansion.expandedSessionGroups['worktree:wt-3'], true);

  await h.render({ currentSessionId: 's1' });
  assert.deepEqual(h.openWorkspaceIds(), ['ws-1']);
  await h.act((expansion) => expansion.toggleWorkspace('ws-3'));
  assert.deepEqual(h.openWorkspaceIds(), ['ws-1', 'ws-3']);
  assert.deepEqual(h.expansion.expandedSessionGroups, { 'worktree:wt-1': true });
});

test('tracks temporary overflow while an unrelated Workspace view is missing', async (t) => {
  const h = await mountHarness(t, { currentSessionId: 's1' });
  const { views } = defaultFixtures();
  await h.act(() => h.expandState.actions.setAllowMultipleWorkspaces(true));
  await h.render({
    currentSessionId: 's3',
    views: views.filter((view) => view.workspaceId !== 'ws-2'),
  });
  assert.deepEqual(h.openWorkspaceIds(), ['ws-1', 'ws-3']);
  await h.act((expansion) => expansion.toggleSessionGroup('worktree:wt-3', false));
  assert.equal(h.expansion.expandedSessionGroups['worktree:wt-3'], true);

  await h.render({ currentSessionId: 's1' });
  await h.render({ views });
  await h.act((expansion) => expansion.toggleWorkspace('ws-3'));
  assert.deepEqual(h.openWorkspaceIds(), ['ws-1', 'ws-3']);
  assert.deepEqual(h.expansion.expandedSessionGroups, {});
});

test('temporary overflow survives pending replay and navigation within the same Workspace', async (t) => {
  const { workspaces, views } = defaultFixtures();
  workspaces.items[2].sessionIds.push('s3-next');
  views[2].knownSessionIds.push('s3-next');
  const h = await mountHarness(t, { currentSessionId: 's1', workspaces, views });
  await h.act(() => h.expandState.actions.setAllowMultipleWorkspaces(true));
  await h.render({ currentSessionId: 's3' });
  await h.act((expansion) => expansion.toggleSessionGroup('worktree:wt-3', false));

  await h.render({ workspaces: { phase: 'pending', items: [] }, views: [] });
  await h.render({ workspaces, views: views.slice(0, 2) });
  assert.equal(h.expansion.expandedSessionGroups['worktree:wt-3'], true);
  await h.render({ workspaces, views, currentSessionId: 's3-next' });
  assert.deepEqual(h.openWorkspaceIds(), ['ws-1', 'ws-3']);
  assert.deepEqual(h.expansion.expandedSessionGroups, { 'worktree:wt-3': true });

  await h.render({ readStatus: 'loading', currentSessionId: 's1' });
  assert.equal(h.expansion.expandedSessionGroups['worktree:wt-3'], true);
  await h.render({ readStatus: 'ready' });
  assert.deepEqual(h.expansion.expandedSessionGroups, {});
});

test('navigating from a temporary Workspace to a Session whose Workspace view is missing resets its overflow', async (t) => {
  const h = await mountHarness(t, { currentSessionId: 's1' });
  const { views } = defaultFixtures();
  await h.act(() => h.expandState.actions.setAllowMultipleWorkspaces(true));
  await h.act((expansion) => expansion.toggleSessionGroup('worktree:wt-1', false));
  await h.render({ currentSessionId: 's3' });
  assert.deepEqual(h.openWorkspaceIds(), ['ws-1', 'ws-3']);
  await h.act((expansion) => expansion.toggleSessionGroup('worktree:wt-3', false));
  assert.deepEqual(h.expansion.expandedSessionGroups, {
    'worktree:wt-1': true,
    'worktree:wt-3': true,
  });

  // Switch to s2 while ws-2's view is missing/errored; ws-3 closes immediately.
  await h.render({
    currentSessionId: 's2',
    views: views.filter((view) => view.workspaceId !== 'ws-2'),
  });
  assert.deepEqual(h.openWorkspaceIds(), ['ws-1']);

  await h.act((expansion) => expansion.toggleWorkspace('ws-3'));
  assert.deepEqual(h.openWorkspaceIds(), ['ws-1', 'ws-3']);
  assert.deepEqual(h.expansion.expandedSessionGroups, { 'worktree:wt-1': true });
});

test('navigating from a temporary Workspace to an unattached Session resets its overflow', async (t) => {
  const h = await mountHarness(t, { currentSessionId: 's1' });
  await h.act(() => h.expandState.actions.setAllowMultipleWorkspaces(true));
  await h.act((expansion) => expansion.toggleSessionGroup('worktree:wt-1', false));
  await h.render({ currentSessionId: 's3' });
  assert.deepEqual(h.openWorkspaceIds(), ['ws-1', 'ws-3']);
  await h.act((expansion) => expansion.toggleSessionGroup('worktree:wt-3', false));
  assert.deepEqual(h.expansion.expandedSessionGroups, {
    'worktree:wt-1': true,
    'worktree:wt-3': true,
  });

  // Switch to an unknown/unattached Session; ws-3 closes immediately.
  await h.render({ currentSessionId: 's-unknown' });
  assert.deepEqual(h.openWorkspaceIds(), ['ws-1']);

  await h.act((expansion) => expansion.toggleWorkspace('ws-3'));
  assert.deepEqual(h.openWorkspaceIds(), ['ws-1', 'ws-3']);
  assert.deepEqual(h.expansion.expandedSessionGroups, { 'worktree:wt-1': true });
});

test('Session navigation and list refreshes preserve other expanded Workspaces in multi-expand mode', async (t) => {
  const h = await mountHarness(t, { currentSessionId: 's1' });
  await h.act(() => h.expandState.actions.setAllowMultipleWorkspaces(true));
  await h.act((expansion) => expansion.toggleWorkspace('ws-2'));
  assert.deepEqual(h.openWorkspaceIds(), ['ws-1', 'ws-2']);

  // Switching current Session to another already-expanded Workspace keeps both open.
  await h.render({ currentSessionId: 's2' });
  assert.deepEqual(h.openWorkspaceIds(), ['ws-1', 'ws-2']);

  // Navigating to a Session inside a collapsed Workspace temporarily reveals it without
  // collapsing ws-1/ws-2 or mutating persisted collapse records.
  await h.render({ currentSessionId: 's3' });
  assert.deepEqual(h.openWorkspaceIds(), ['ws-1', 'ws-2', 'ws-3']);
  assert.deepEqual(h.expandState.getSnapshot().collapsedWorkspaceIds, { 'ws-3': true });

  // Manually collapsing the temporarily revealed Workspace suppresses reveal without mutating storage.
  await h.act((expansion) => expansion.toggleWorkspace('ws-3'));
  assert.deepEqual(h.openWorkspaceIds(), ['ws-1', 'ws-2']);
  assert.deepEqual(h.expandState.getSnapshot().collapsedWorkspaceIds, { 'ws-3': true });

  // Navigating back to s1 preserves ws-1 and ws-2 expanded and leaves ws-3 collapsed.
  await h.render({ currentSessionId: 's1' });
  assert.deepEqual(h.openWorkspaceIds(), ['ws-1', 'ws-2']);

  // Targeted view refreshes and adding a new Session do not collapse expanded Workspaces.
  const { workspaces, views } = defaultFixtures();
  await h.render({
    workspaces: {
      phase: 'ready',
      items: workspaces.items.map((item) =>
        item.workspaceId === 'ws-2' ? { ...item, sessionIds: ['s2', 's2-new'] } : item,
      ),
    },
    views: views.map((view) =>
      view.workspaceId === 'ws-2'
        ? { ...view, knownSessionIds: ['s2', 's2-new'] }
        : { ...view },
    ),
  });
  assert.deepEqual(h.openWorkspaceIds(), ['ws-1', 'ws-2']);
  assert.equal(allowsMultipleWorkspaces(h.expandState.getSnapshot()), true);

  // Collapse All collapses unrelated Workspaces while keeping the current Session's Workspace open
  // and preserving multi-expand mode for subsequent toggles.
  await h.act(() => h.expandState.actions.collapseAll(['ws-2', 'ws-3'], ['wt-2', 'wt-3'], ['ws-1', 'ws-2', 'ws-3']));
  assert.deepEqual(h.openWorkspaceIds(), ['ws-1']);
  assert.equal(allowsMultipleWorkspaces(h.expandState.getSnapshot()), true);
  await h.act((expansion) => expansion.toggleWorkspace('ws-3'));
  assert.deepEqual(h.openWorkspaceIds(), ['ws-1', 'ws-3']);
});
