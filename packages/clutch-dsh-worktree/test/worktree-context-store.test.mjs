import assert from 'node:assert/strict';
import test from 'node:test';

import { createWorktreeContextProjection } from '../lib/client/context/worktree-context-store.js';
import { createWorktreeViewReader, workspacePathChangeId } from '../lib/client/view/worktree-view-read.js';

function snapshot(initial) {
  let value = initial;
  const listeners = new Set();
  return {
    getSnapshot: () => value,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    set(next) {
      value = next;
      for (const listener of listeners) listener();
    },
  };
}

function createSnapshotStore(initial) {
  let value = initial;
  const listeners = new Set();
  return {
    getSnapshot: () => value,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    update(mutator) {
      const next = globalThis.structuredClone(value);
      mutator(next);
      value = next;
      for (const listener of listeners) listener();
    },
    set(next) {
      value = next;
      for (const listener of listeners) listener();
    },
  };
}

function createProjection(input) {
  const reader = input.viewReader ?? createWorktreeViewReader(input.manager);
  const projectionInput = { ...input };
  delete projectionInput.manager;
  const projection = createWorktreeContextProjection({
    ...projectionInput,
    viewReader: reader,
    storeFactory: createSnapshotStore,
  });
  const dispose = projection.dispose;
  projection.dispose = () => {
    dispose();
    reader.dispose();
  };
  projection.viewReader = reader;
  return projection;
}

function activeWorktree(branch, workspaceId = 'ws1', worktreeId = 'wt1') {
  return {
    worktreeId,
    workspaceId,
    absolutePath: `/tmp/${worktreeId}`,
    branch,
    status: 'active',
  };
}

function currentBranch(name) {
  return { name, isCurrent: true, checkedOut: true };
}

function activeBinding(sessionId, worktreeId = 'wt1', workspaceId = 'ws1') {
  return { workspaceId, worktreeId, sessionId, status: 'active' };
}

function dataFor(sessionId, branchName) {
  return {
    worktrees: [activeWorktree(branchName)],
    branches: [currentBranch('main')],
    bindings: [activeBinding(sessionId)],
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function managerWith({ worktrees, branches, bindings }) {
  const calls = { listWorktrees: 0, listBranches: 0, listBindings: 0 };
  return {
    calls,
    async listWorktrees() {
      calls.listWorktrees += 1;
      return worktrees;
    },
    async listBranches() {
      calls.listBranches += 1;
      return branches;
    },
    async listBindings() {
      calls.listBindings += 1;
      return bindings;
    },
  };
}

function managerWithViewReads(reads) {
  const calls = { listWorktrees: 0, listBranches: 0, listBindings: 0 };
  let readIndex = 0;
  let currentRead;
  return {
    calls,
    listWorktrees() {
      calls.listWorktrees += 1;
      currentRead = reads[readIndex];
      readIndex += 1;
      return currentRead.promise.then((data) => data.worktrees);
    },
    listBranches() {
      calls.listBranches += 1;
      return currentRead.promise.then((data) => data.branches);
    },
    listBindings() {
      calls.listBindings += 1;
      return currentRead.promise.then((data) => data.bindings);
    },
  };
}

function projectionWithSequencedReads({ sessions, reads, workspaces }) {
  return createProjection({
    sessions,
    workspaces: workspaces ?? snapshot({
      items: [{ workspaceId: 'ws1', sessionIds: ['s1', 's2'] }],
    }),
    manager: managerWithViewReads(reads),
  });
}

function projectionWithPendingRead({ sessions, pending }) {
  return projectionWithSequencedReads({ sessions, reads: [pending] });
}

test('refreshes the current Session context from one Workspace read', async () => {
  const manager = managerWith({
    worktrees: [activeWorktree('feature/context')],
    branches: [currentBranch('main')],
    bindings: [activeBinding('s1')],
  });
  const projection = createProjection({
    sessions: snapshot({ current: 's1', byId: { s1: {} } }),
    workspaces: snapshot({ items: [{ workspaceId: 'ws1', sessionIds: ['s1'] }] }),
    manager,
  });

  await projection.refresh();

  assert.deepEqual(projection.store.getSnapshot().value, {
    kind: 'worktree', workspaceId: 'ws1', worktreeId: 'wt1',
    label: 'feature/context', source: 'active-binding',
  });
  assert.equal(manager.calls.listWorktrees, 1);
  assert.equal(manager.calls.listBranches, 1);
  assert.equal(manager.calls.listBindings, 1);
  projection.dispose();
});

test('projects the recent Workspace local branch for a Hero without a Session', async () => {
  const projection = createProjection({
    sessions: snapshot({ current: undefined, byId: {} }),
    workspaces: snapshot({
      items: [{
        workspaceId: 'ws1',
        title: 'CTool',
        sessionIds: [],
        createdAt: '2026-01-02T00:00:00.000Z',
      }],
    }),
    manager: managerWith({
      worktrees: [],
      branches: [currentBranch('main')],
      bindings: [],
    }),
  });

  await projection.refresh();

  assert.deepEqual(projection.store.getSnapshot(), {
    status: 'ready',
    workspaceId: 'ws1',
    workspaceTitle: 'CTool',
    value: {
      kind: 'main',
      workspaceId: 'ws1',
      label: 'main',
      source: 'current-branch',
    },
  });
  projection.dispose();
});

test('uses the provided DSH-compatible SnapshotStore factory', () => {
  let calls = 0;
  let providedStore;
  const manager = managerWith({ worktrees: [], branches: [], bindings: [] });
  const viewReader = createWorktreeViewReader(manager);
  const projection = createWorktreeContextProjection({
    sessions: snapshot({ current: undefined, byId: {} }),
    workspaces: snapshot({ items: [] }),
    viewReader,
    storeFactory(initial) {
      calls += 1;
      providedStore = createSnapshotStore(initial);
      return providedStore;
    },
  });

  assert.equal(calls, 1);
  assert.equal(projection.store, providedStore);
  projection.dispose();
  viewReader.dispose();
});

test('late data for the previous Session cannot overwrite the current Session', async () => {
  const first = deferred();
  const sessions = snapshot({ current: 's1', byId: { s1: {}, s2: {} } });
  const projection = projectionWithSequencedReads({ sessions, reads: [first] });

  const firstRefresh = projection.refresh();
  sessions.set({ current: 's2', byId: { s1: {}, s2: {} } });
  assert.deepEqual(projection.store.getSnapshot().value, { kind: 'none', reason: 'not-ready' });
  const secondRefresh = projection.refresh();
  first.resolve(dataFor('s2', 'feature/two'));
  await secondRefresh;
  await firstRefresh;

  assert.equal(projection.store.getSnapshot().sessionId, 's2');
  assert.equal(projection.store.getSnapshot().value.label, 'feature/two');
  projection.dispose();
});

test('late data for the previous Workspace cannot overwrite the current Workspace', async () => {
  const first = deferred();
  const second = deferred();
  const sessions = snapshot({ current: 's1', byId: { s1: {} } });
  const workspaces = snapshot({ items: [{ workspaceId: 'ws1', sessionIds: ['s1'] }] });
  const projection = projectionWithSequencedReads({
    sessions,
    workspaces,
    reads: [first, second],
  });

  const firstRefresh = projection.refresh();
  workspaces.set({ items: [{ workspaceId: 'ws2', sessionIds: ['s1'] }] });
  const secondRefresh = projection.refresh();
  second.resolve({
    worktrees: [activeWorktree('feature/two', 'ws2')],
    branches: [currentBranch('main')],
    bindings: [activeBinding('s1', 'wt1', 'ws2')],
  });
  await secondRefresh;
  first.resolve(dataFor('s1', 'feature/one'));
  await firstRefresh;

  assert.deepEqual(projection.store.getSnapshot().value, {
    kind: 'worktree', workspaceId: 'ws2', worktreeId: 'wt1',
    label: 'feature/two', source: 'active-binding',
  });
  projection.dispose();
});

test('deduplicates same-tick Session and Workspace refresh schedules', async () => {
  const pending = deferred();
  const sessions = snapshot({ current: 's1', byId: { s1: {}, s2: {} } });
  const workspaces = snapshot({ items: [{ workspaceId: 'ws1', sessionIds: ['s1'] }] });
  const manager = managerWithViewReads([pending]);
  const projection = createProjection({ sessions, workspaces, manager });

  sessions.set({ current: 's2', byId: { s1: {}, s2: {} } });
  workspaces.set({ items: [{ workspaceId: 'ws1', sessionIds: ['s2'] }] });
  await new Promise(globalThis.queueMicrotask);

  assert.deepEqual(manager.calls, { listWorktrees: 1, listBranches: 1, listBindings: 1 });
  pending.resolve(dataFor('s2', 'feature/two'));
  await new Promise((resolve) => globalThis.setImmediate(resolve));
  assert.equal(projection.store.getSnapshot().value.label, 'feature/two');
  projection.dispose();
});

test('keeps the current context when a same-identity Session snapshot updates', async () => {
  const manager = managerWith({
    worktrees: [],
    branches: [currentBranch('main')],
    bindings: [],
  });
  const sessions = snapshot({ current: 's1', byId: { s1: {} } });
  const projection = createProjection({
    sessions,
    workspaces: snapshot({ items: [{ workspaceId: 'ws1', sessionIds: ['s1'] }] }),
    manager,
  });

  await projection.refresh();
  sessions.set({ current: 's1', byId: { s1: { displayTitle: 'updated' } } });

  assert.equal(projection.store.getSnapshot().value.label, 'main');
  assert.equal(projection.store.getSnapshot().status, 'ready');
  assert.deepEqual(manager.calls, {
    listWorktrees: 1,
    listBranches: 1,
    listBindings: 1,
  });
  projection.dispose();
});

test('preserves ready context facts across native Workspace and Session updates', async () => {
  const initialRead = deferred();
  const replacementRead = deferred();
  const sessions = snapshot({ current: 's1', byId: { s1: {} } });
  const workspaces = snapshot({
    items: [{ workspaceId: 'ws1', title: 'One', sessionIds: ['s1'] }],
  });
  const manager = managerWithViewReads([initialRead, replacementRead]);
  const projection = createProjection({ sessions, workspaces, manager });

  const initialRefresh = projection.refresh();
  initialRead.resolve({
    worktrees: [activeWorktree('feature/one', 'ws1', 'wt1')],
    branches: [currentBranch('main')],
    bindings: [activeBinding('s1', 'wt1', 'ws1')],
  });
  await initialRefresh;
  const initialState = projection.store.getSnapshot();
  const observed = [];
  const unsubscribe = projection.store.subscribe(() => {
    observed.push(projection.store.getSnapshot());
  });

  sessions.set({ current: 's1', byId: { s1: { displayTitle: 'updated' } } });
  assert.equal(projection.store.getSnapshot().status, 'ready');
  assert.deepEqual(projection.store.getSnapshot().value, initialState.value);

  workspaces.set({
    items: [{ workspaceId: 'ws2', title: 'Two', sessionIds: ['s1'] }],
  });
  assert.equal(projection.store.getSnapshot().status, 'ready');
  assert.deepEqual(projection.store.getSnapshot().value, initialState.value);
  assert.equal(projection.store.getSnapshot().workspaceId, initialState.workspaceId);

  await new Promise((resolve) => globalThis.queueMicrotask(resolve));
  replacementRead.resolve({
    worktrees: [activeWorktree('feature/two', 'ws2', 'wt2')],
    branches: [currentBranch('main')],
    bindings: [activeBinding('s1', 'wt2', 'ws2')],
  });
  await new Promise((resolve) => globalThis.setImmediate(resolve));

  assert.deepEqual(projection.store.getSnapshot(), {
    status: 'ready',
    sessionId: 's1',
    workspaceId: 'ws2',
    workspaceTitle: 'Two',
    value: {
      kind: 'worktree',
      workspaceId: 'ws2',
      worktreeId: 'wt2',
      label: 'feature/two',
      source: 'active-binding',
    },
  });
  assert.equal(observed.some((state) => state.status === 'loading'), false);
  assert.equal(observed.some((state) => state.value.kind === 'none' && state.value.reason === 'not-ready'), false);
  unsubscribe();
  projection.dispose();
});

test('resolves a changed Session immediately from cached Workspace facts', async () => {
  const first = deferred();
  const sessions = snapshot({ current: 's1', byId: { s1: {}, s2: {} } });
  const workspaces = snapshot({ items: [{ workspaceId: 'ws1', sessionIds: ['s1', 's2'] }] });
  const manager = managerWithViewReads([first]);
  const projection = createProjection({ sessions, workspaces, manager });

  const initial = projection.refresh();
  first.resolve({
    worktrees: [
      activeWorktree('feature/one', 'ws1', 'wt1'),
      activeWorktree('feature/two', 'ws1', 'wt2'),
    ],
    branches: [currentBranch('main')],
    bindings: [activeBinding('s1', 'wt1'), activeBinding('s2', 'wt2', 'ws1')],
  });
  await initial;

  sessions.set({ current: 's2', byId: { s1: {}, s2: {} } });
  assert.equal(projection.store.getSnapshot().value.label, 'feature/one');
  assert.equal(projection.store.getSnapshot().sessionId, 's2');

  await new Promise((resolve) => globalThis.setImmediate(resolve));
  assert.equal(projection.store.getSnapshot().value.label, 'feature/two');
  assert.deepEqual(manager.calls, {
    listWorktrees: 1,
    listBranches: 1,
    listBindings: 1,
  });
  projection.dispose();
});

test('coalesces repeated synchronous Workspace notifications without republishing pending state', async () => {
  const pending = deferred();
  const sessions = snapshot({ current: 's1', byId: { s1: {} } });
  const workspaces = snapshot({ items: [{ workspaceId: 'ws1', sessionIds: ['s1'] }] });
  const projection = createProjection({
    sessions,
    workspaces,
    manager: managerWithViewReads([pending]),
  });
  const states = [];
  const unsubscribe = projection.store.subscribe(() => {
    states.push(projection.store.getSnapshot());
  });

  workspaces.set({ items: [{ workspaceId: 'ws1', sessionIds: ['s1'] }] });
  workspaces.set({ items: [{ workspaceId: 'ws1', sessionIds: ['s1'] }] });

  assert.equal(states.filter((state) => state.status === 'loading').length, 1);

  await new Promise(globalThis.queueMicrotask);
  pending.resolve(dataFor('s1', 'feature/one'));
  await new Promise(globalThis.queueMicrotask);
  await new Promise(globalThis.queueMicrotask);
  unsubscribe();
  projection.dispose();
});

test('dispose aborts/ignores in-flight reads and clears visible context', async () => {
  const pending = deferred();
  const sessions = snapshot({ current: 's1', byId: { s1: {} } });
  const projection = projectionWithPendingRead({ sessions, pending });
  const refresh = projection.refresh();
  projection.dispose();
  pending.resolve(dataFor('s1', 'feature/one'));
  await refresh;

  assert.equal(projection.store.getSnapshot().value.kind, 'none');
  assert.equal(projection.store.getSnapshot().status, 'idle');
});

test('invalidates the matching Workspace and waits for the refreshed data', async () => {
  const first = deferred();
  const second = deferred();
  const sessions = snapshot({ current: 's1', byId: { s1: {} } });
  const manager = managerWithViewReads([first, second]);
  const projection = createProjection({
    sessions,
    workspaces: snapshot({ items: [{ workspaceId: 'ws1', sessionIds: ['s1'] }] }),
    manager,
  });

  const initial = projection.refresh();
  first.resolve(dataFor('s1', 'feature/one'));
  await initial;
  const invalidated = projection.invalidate('ws1');
  assert.deepEqual(projection.store.getSnapshot().value, {
    kind: 'worktree',
    workspaceId: 'ws1',
    worktreeId: 'wt1',
    label: 'feature/one',
    source: 'active-binding',
  });
  second.resolve(dataFor('s1', 'feature/two'));
  await invalidated;

  assert.equal(projection.store.getSnapshot().value.label, 'feature/two');
  projection.dispose();
});

test('shares a targeted read between the surface and Context invalidation', async () => {
  const first = deferred();
  const second = deferred();
  const sessions = snapshot({ current: 's1', byId: { s1: {} } });
  const manager = managerWithViewReads([first, second]);
  const projection = createProjection({
    sessions,
    workspaces: snapshot({ items: [{ workspaceId: 'ws1', sessionIds: ['s1'] }] }),
    manager,
  });

  const initial = projection.refresh();
  first.resolve(dataFor('s1', 'feature/one'));
  await initial;

  const contextRefresh = projection.invalidate('ws1');
  const surfaceRead = projection.viewReader.read('ws1');

  assert.deepEqual(manager.calls, {
    listWorktrees: 2,
    listBranches: 2,
    listBindings: 2,
  });
  assert.equal(projection.store.getSnapshot().value.label, 'feature/one');
  second.resolve(dataFor('s1', 'feature/two'));
  const [view] = await Promise.all([surfaceRead, contextRefresh]);

  assert.equal(view.workspaceId, 'ws1');
  assert.equal(projection.store.getSnapshot().value.label, 'feature/two');
  projection.dispose();
});

test('invalidation waits for a newer matching Session refresh', async () => {
  const first = deferred();
  const invalidatedRead = deferred();
  const sessions = snapshot({ current: 's1', byId: { s1: {}, s2: {} } });
  const projection = projectionWithSequencedReads({
    sessions,
    reads: [first, invalidatedRead],
  });

  const initial = projection.refresh();
  first.resolve(dataFor('s1', 'feature/one'));
  await initial;
  let settled = false;
  const invalidation = projection.invalidate('ws1').then(() => {
    settled = true;
  });
  sessions.set({ current: 's2', byId: { s1: {}, s2: {} } });
  await new Promise(globalThis.queueMicrotask);
  await new Promise(globalThis.queueMicrotask);
  await new Promise(globalThis.queueMicrotask);

  assert.equal(settled, false);
  invalidatedRead.resolve(dataFor('s2', 'feature/three'));
  await invalidation;
  assert.equal(projection.store.getSnapshot().value.label, 'feature/three');
  projection.dispose();
});

test('does not refresh when invalidating a different Workspace', async () => {
  const manager = managerWith({
    worktrees: [],
    branches: [currentBranch('main')],
    bindings: [],
  });
  const projection = createProjection({
    sessions: snapshot({ current: 's1', byId: { s1: {} } }),
    workspaces: snapshot({ items: [{ workspaceId: 'ws1', sessionIds: ['s1'] }] }),
    manager,
  });

  await projection.refresh();
  await projection.invalidate('ws2');

  assert.equal(manager.calls.listWorktrees, 1);
  assert.equal(projection.store.getSnapshot().value.label, 'main');
  projection.dispose();
});

test('does not read the Manager when there is no current Session', async () => {
  const manager = managerWith({
    worktrees: [],
    branches: [currentBranch('main')],
    bindings: [],
  });
  const projection = createProjection({
    sessions: snapshot({ current: undefined, byId: {} }),
    workspaces: snapshot({ items: [{ workspaceId: 'ws1', sessionIds: [] }] }),
    manager,
  });

  await projection.refresh();

  assert.deepEqual(projection.store.getSnapshot(), {
    status: 'ready',
    value: { kind: 'none', reason: 'no-session' },
  });
  assert.deepEqual(manager.calls, { listWorktrees: 0, listBranches: 0, listBindings: 0 });
  projection.dispose();
});

test('refreshes the current branch while retaining the previous label', async () => {
  const first = deferred();
  const second = deferred();
  const sessions = snapshot({ current: 's1', byId: { s1: {} } });
  const projection = projectionWithSequencedReads({ sessions, reads: [first, second] });

  const initial = projection.refresh();
  first.resolve({ worktrees: [], branches: [currentBranch('main')], bindings: [] });
  await initial;
  projection.viewReader.invalidate('ws1');
  const refreshed = projection.refresh();
  assert.deepEqual(projection.store.getSnapshot().value, {
    kind: 'main',
    workspaceId: 'ws1',
    label: 'main',
    source: 'current-branch',
  });
  assert.equal(projection.store.getSnapshot().status, 'ready');
  second.resolve({ worktrees: [], branches: [currentBranch('release')], bindings: [] });
  await refreshed;

  assert.deepEqual(projection.store.getSnapshot().value, {
    kind: 'main', workspaceId: 'ws1', label: 'release', source: 'current-branch',
  });
  projection.dispose();
});

test('turns binding and Manager failures into retryable context errors', async () => {
  const bindingFailure = new Error('bindings unavailable');
  const managerFailure = { code: 'CONNECTION_CALL_FAILED', message: 'connection lost', retryable: true };
  const failures = [bindingFailure, managerFailure];
  const manager = {
    async listWorktrees() {
      const failure = failures[0];
      if (failure === managerFailure) throw failure;
      return [];
    },
    async listBranches() {
      return [currentBranch('main')];
    },
    async listBindings() {
      const failure = failures.shift();
      throw failure;
    },
  };
  const projection = createProjection({
    sessions: snapshot({ current: 's1', byId: { s1: {} } }),
    workspaces: snapshot({ items: [{ workspaceId: 'ws1', sessionIds: ['s1'] }] }),
    manager,
  });

  await projection.refresh();
  assert.equal(projection.store.getSnapshot().value.kind, 'none');
  assert.equal(projection.store.getSnapshot().error.retryable, true);
  await projection.refresh();
  assert.equal(projection.store.getSnapshot().value.kind, 'none');
  assert.equal(projection.store.getSnapshot().error.code, 'CONNECTION_CALL_FAILED');
  projection.dispose();
});

test('preserves a normalized readiness error as retryable context state', async () => {
  const projection = createProjection({
    sessions: snapshot({ current: 's1', byId: { s1: {} } }),
    workspaces: snapshot({ items: [{ workspaceId: 'ws1', sessionIds: ['s1'] }] }),
    manager: {
      async listWorktrees() {
        return [];
      },
      async listBranches() {
        throw {
          code: 'WORKSPACE_NOT_GIT_REPOSITORY',
          message: 'Workspace is not a Git repository.',
          retryable: true,
          details: {},
        };
      },
      async listBindings() {
        return [];
      },
    },
  });

  await projection.refresh();

  assert.equal(projection.store.getSnapshot().status, 'error');
  assert.equal(projection.store.getSnapshot().value.kind, 'none');
  assert.equal(projection.store.getSnapshot().error.retryable, true);
  assert.equal(projection.store.getSnapshot().error.code, 'WORKSPACE_NOT_GIT_REPOSITORY');
  projection.dispose();
});

test('changing current Workspace path invalidates viewReader and refreshes context without disrupting title renames or pending replays', async () => {
  let branch = 'main';
  const calls = { listBranches: 0, invalidated: [] };
  const baseManager = {
    async listWorktrees() {
      return [];
    },
    async listBranches() {
      calls.listBranches += 1;
      return [currentBranch(branch)];
    },
    async listBindings() {
      return [];
    },
  };
  const baseReader = createWorktreeViewReader(baseManager);
  const viewReader = {
    ...baseReader,
    invalidate(workspaceId, options) {
      calls.invalidated.push(workspaceId);
      return baseReader.invalidate(workspaceId, options);
    },
  };
  const sessions = snapshot({ current: 's1', byId: { s1: {} } });
  const workspaces = snapshot({
    phase: 'ready',
    items: [{ workspaceId: 'ws1', title: 'One', path: '/env-a', sessionIds: ['s1'] }],
  });
  const projection = createWorktreeContextProjection({
    sessions,
    workspaces,
    viewReader,
    storeFactory: createSnapshotStore,
  });

  // Initial load must not invalidate.
  await projection.refresh();
  assert.deepEqual(calls.invalidated, []);
  assert.equal(calls.listBranches, 1);
  assert.equal(projection.store.getSnapshot().value.label, 'main');

  // Title-only rename must not invalidate or refresh.
  workspaces.set({
    phase: 'ready',
    items: [{ workspaceId: 'ws1', title: 'Renamed', path: '/env-a', sessionIds: ['s1'] }],
  });
  await new Promise((resolve) => globalThis.setTimeout(resolve, 0));
  assert.deepEqual(calls.invalidated, []);
  assert.equal(calls.listBranches, 1);
  assert.equal(projection.store.getSnapshot().workspaceTitle, 'Renamed');

  // Pending replay with a changed or missing path must not invalidate or refresh.
  branch = 'stale-pending';
  workspaces.set({
    phase: 'pending',
    items: [{ workspaceId: 'ws1', title: 'Renamed', path: '/env-pending', sessionIds: ['s1'] }],
  });
  workspaces.set({
    phase: 'pending',
    items: [{ workspaceId: 'ws1', title: 'Renamed', sessionIds: ['s1'] }],
  });
  await new Promise((resolve) => globalThis.setTimeout(resolve, 0));
  assert.deepEqual(calls.invalidated, []);
  assert.equal(calls.listBranches, 1);

  // Ready update with a changed environment path invalidates ws1 and refreshes context.
  branch = 'env-b-branch';
  workspaces.set({
    phase: 'ready',
    items: [{ workspaceId: 'ws1', title: 'Renamed', path: '/env-b', sessionIds: ['s1'] }],
  });
  await new Promise((resolve) => globalThis.setTimeout(resolve, 0));
  await new Promise((resolve) => globalThis.setTimeout(resolve, 0));
  assert.deepEqual(calls.invalidated, ['ws1']);
  assert.equal(calls.listBranches, 2);
  assert.equal(projection.store.getSnapshot().value.label, 'env-b-branch');

  // Non-'pending' loading phase and session switch while pending must never invalidate.
  calls.invalidated.length = 0;
  branch = 'stale-loading';
  workspaces.set({
    phase: 'loading',
    items: [{ workspaceId: 'ws1', title: 'Renamed', path: '/env-loading', sessionIds: ['s1', 's2'] }],
  });
  sessions.set({ current: 's2', byId: { s1: {}, s2: {} } });
  await new Promise((resolve) => globalThis.setTimeout(resolve, 0));
  assert.deepEqual(calls.invalidated, []);

  // Ready undefined <-> string transitions invalidate and refresh context.
  branch = 'env-undef-branch';
  workspaces.set({
    phase: 'ready',
    items: [{ workspaceId: 'ws1', title: 'Renamed', sessionIds: ['s1', 's2'] }],
  });
  await new Promise((resolve) => globalThis.setTimeout(resolve, 0));
  await new Promise((resolve) => globalThis.setTimeout(resolve, 0));
  assert.deepEqual(calls.invalidated, ['ws1']);
  assert.equal(projection.store.getSnapshot().value.label, 'env-undef-branch');

  calls.invalidated.length = 0;
  branch = 'env-c-branch';
  workspaces.set({
    phase: 'ready',
    items: [{ workspaceId: 'ws1', title: 'Renamed', path: '/env-c', sessionIds: ['s1', 's2'] }],
  });
  await new Promise((resolve) => globalThis.setTimeout(resolve, 0));
  await new Promise((resolve) => globalThis.setTimeout(resolve, 0));
  assert.deepEqual(calls.invalidated, ['ws1']);
  assert.equal(projection.store.getSnapshot().value.label, 'env-c-branch');
  projection.dispose();
  baseReader.dispose();
});

test('keeps confirmed Workspace path baseline untouched across pending snapshots and session switches', async () => {
  const flush = async () => {
    await new Promise((resolve) => globalThis.setTimeout(resolve, 0));
    await new Promise((resolve) => globalThis.setTimeout(resolve, 0));
  };
  const createHarness = (initialItems, initialSession = 's1') => {
    const branchByWorkspace = new Map(initialItems.map((item) => [item.workspaceId, `branch-${item.workspaceId}-a`]));
    const calls = { listBranches: [], invalidated: [] };
    const baseManager = {
      async listWorktrees() {
        return [];
      },
      async listBranches({ workspaceId }) {
        calls.listBranches.push(workspaceId);
        return [currentBranch(branchByWorkspace.get(workspaceId) ?? 'main')];
      },
      async listBindings() {
        return [];
      },
    };
    const baseReader = createWorktreeViewReader(baseManager);
    const viewReader = {
      ...baseReader,
      invalidate(workspaceId, options) {
        calls.invalidated.push([workspaceId, options?.changeId]);
        return baseReader.invalidate(workspaceId, options);
      },
    };
    const sessions = snapshot({ current: initialSession, byId: { s1: {}, s2: {} } });
    const workspaces = snapshot({ phase: 'ready', items: initialItems });
    const projection = createWorktreeContextProjection({
      sessions,
      workspaces,
      viewReader,
      storeFactory: createSnapshotStore,
    });
    return {
      branchByWorkspace,
      calls,
      sessions,
      workspaces,
      projection,
      dispose() {
        projection.dispose();
        baseReader.dispose();
      },
    };
  };

  // Case 1: ready('/a') -> loading('/b') + s1->s2 -> ready('/b') invalidates once on ready.
  {
    const h = createHarness([{ workspaceId: 'ws1', path: '/a', sessionIds: ['s1', 's2'] }]);
    await h.projection.refresh();
    h.calls.listBranches.length = 0;
    h.calls.invalidated.length = 0;

    h.branchByWorkspace.set('ws1', 'branch-ws1-b');
    h.workspaces.set({ phase: 'loading', items: [{ workspaceId: 'ws1', path: '/b', sessionIds: ['s1', 's2'] }] });
    h.sessions.set({ current: 's2', byId: { s1: {}, s2: {} } });
    await flush();
    assert.deepEqual(h.calls.invalidated, []);
    assert.deepEqual(h.calls.listBranches, []);
    assert.equal(h.projection.store.getSnapshot().value.label, 'branch-ws1-a');

    h.workspaces.set({ phase: 'ready', items: [{ workspaceId: 'ws1', path: '/b', sessionIds: ['s1', 's2'] }] });
    await flush();
    assert.equal(h.calls.invalidated.length, 1);
    assert.equal(h.calls.invalidated[0][0], 'ws1');
    assert.equal(typeof h.calls.invalidated[0][1], 'string');
    assert.deepEqual(h.calls.listBranches, ['ws1']);
    assert.equal(h.projection.store.getSnapshot().sessionId, 's2');
    assert.equal(h.projection.store.getSnapshot().value.label, 'branch-ws1-b');
    h.dispose();
  }

  // Case 2: ready('/a') -> loading('/tmp') + s1->s2 -> ready('/a') causes zero spurious invalidation/RPC.
  {
    const h = createHarness([{ workspaceId: 'ws1', path: '/a', sessionIds: ['s1', 's2'] }]);
    await h.projection.refresh();
    h.calls.listBranches.length = 0;
    h.calls.invalidated.length = 0;

    h.branchByWorkspace.set('ws1', 'branch-ws1-tmp');
    h.workspaces.set({ phase: 'loading', items: [{ workspaceId: 'ws1', path: '/tmp', sessionIds: ['s1', 's2'] }] });
    h.sessions.set({ current: 's2', byId: { s1: {}, s2: {} } });
    await flush();
    assert.deepEqual(h.calls.invalidated, []);
    assert.deepEqual(h.calls.listBranches, []);

    h.workspaces.set({ phase: 'ready', items: [{ workspaceId: 'ws1', path: '/a', sessionIds: ['s1', 's2'] }] });
    await flush();
    assert.deepEqual(h.calls.invalidated, []);
    assert.deepEqual(h.calls.listBranches, []);
    assert.equal(h.projection.store.getSnapshot().sessionId, 's2');
    assert.equal(h.projection.store.getSnapshot().value.label, 'branch-ws1-a');
    h.dispose();
  }

  // Case 3: ready('/a') -> loading('/b') + external refresh() -> ready('/b') still invalidates on ready.
  {
    const h = createHarness([{ workspaceId: 'ws1', path: '/a', sessionIds: ['s1', 's2'] }]);
    await h.projection.refresh();
    h.calls.listBranches.length = 0;
    h.calls.invalidated.length = 0;

    h.branchByWorkspace.set('ws1', 'branch-ws1-b');
    h.workspaces.set({ phase: 'loading', items: [{ workspaceId: 'ws1', path: '/b', sessionIds: ['s1', 's2'] }] });
    await h.projection.refresh();
    assert.deepEqual(h.calls.invalidated, []);
    assert.deepEqual(h.calls.listBranches, []);
    assert.equal(h.projection.store.getSnapshot().value.label, 'branch-ws1-a');

    h.workspaces.set({ phase: 'ready', items: [{ workspaceId: 'ws1', path: '/b', sessionIds: ['s1', 's2'] }] });
    await flush();
    assert.equal(h.calls.invalidated.length, 1);
    assert.equal(h.calls.invalidated[0][0], 'ws1');
    assert.deepEqual(h.calls.listBranches, ['ws1']);
    assert.equal(h.projection.store.getSnapshot().value.label, 'branch-ws1-b');
    h.dispose();
  }

  // Case 4: ready(ws1, '/a') -> loading(ws2, '/x') -> ready(ws2, '/x') establishes baseline so ready(ws2, '/y') invalidates.
  {
    const h = createHarness([
      { workspaceId: 'ws1', path: '/a', sessionIds: ['s1'] },
      { workspaceId: 'ws2', path: '/x', sessionIds: ['s2'] },
    ]);
    await h.projection.refresh();
    h.calls.listBranches.length = 0;
    h.calls.invalidated.length = 0;

    h.branchByWorkspace.set('ws2', 'branch-ws2-x');
    h.workspaces.set({
      phase: 'loading',
      items: [
        { workspaceId: 'ws1', path: '/a', sessionIds: ['s1'] },
        { workspaceId: 'ws2', path: '/x', sessionIds: ['s2'] },
      ],
    });
    h.sessions.set({ current: 's2', byId: { s1: {}, s2: {} } });
    await flush();
    assert.deepEqual(h.calls.invalidated, []);
    assert.deepEqual(h.calls.listBranches, ['ws2']);
    assert.equal(h.projection.store.getSnapshot().value.label, 'branch-ws2-x');

    h.calls.listBranches.length = 0;
    h.workspaces.set({
      phase: 'ready',
      items: [
        { workspaceId: 'ws1', path: '/a', sessionIds: ['s1'] },
        { workspaceId: 'ws2', path: '/x', sessionIds: ['s2'] },
      ],
    });
    await flush();
    assert.deepEqual(h.calls.invalidated, []);
    assert.deepEqual(h.calls.listBranches, []);

    h.branchByWorkspace.set('ws2', 'branch-ws2-y');
    h.workspaces.set({
      phase: 'ready',
      items: [
        { workspaceId: 'ws1', path: '/a', sessionIds: ['s1'] },
        { workspaceId: 'ws2', path: '/y', sessionIds: ['s2'] },
      ],
    });
    await flush();
    assert.equal(h.calls.invalidated.length, 1);
    assert.equal(h.calls.invalidated[0][0], 'ws2');
    assert.deepEqual(h.calls.listBranches, ['ws2']);
    assert.equal(h.projection.store.getSnapshot().value.label, 'branch-ws2-y');

    // Clearing current workspace when ready clears the confirmed baseline.
    h.calls.invalidated.length = 0;
    h.calls.listBranches.length = 0;
    h.sessions.set({ current: undefined, byId: {} });
    h.workspaces.set({ phase: 'ready', items: [] });
    await flush();
    assert.deepEqual(h.calls.invalidated, []);

    h.branchByWorkspace.set('ws2', 'branch-ws2-z');
    h.sessions.set({ current: 's2', byId: { s2: {} } });
    h.workspaces.set({ phase: 'ready', items: [{ workspaceId: 'ws2', path: '/z', sessionIds: ['s2'] }] });
    await flush();
    assert.deepEqual(h.calls.invalidated, []);
    assert.deepEqual(h.calls.listBranches, []);
    assert.equal(h.projection.store.getSnapshot().value.label, 'branch-ws2-y');
    h.dispose();
  }

  // Case 5: ready([ws1('/a'), ws2('/x')]) -> loading([ws1('/a'), ws2('/y')]) + switch to ws2 -> ready([ws1('/a'), ws2('/y')]).
  {
    const h = createHarness([
      { workspaceId: 'ws1', path: '/a', sessionIds: ['s1'] },
      { workspaceId: 'ws2', path: '/x', sessionIds: ['s2'] },
    ]);
    await h.projection.refresh();
    h.calls.listBranches.length = 0;
    h.calls.invalidated.length = 0;

    h.branchByWorkspace.set('ws2', 'branch-ws2-stale-loading');
    h.workspaces.set({
      phase: 'loading',
      items: [
        { workspaceId: 'ws1', path: '/a', sessionIds: ['s1'] },
        { workspaceId: 'ws2', path: '/y', sessionIds: ['s2'] },
      ],
    });
    h.sessions.set({ current: 's2', byId: { s1: {}, s2: {} } });
    await flush();
    assert.deepEqual(h.calls.invalidated, []);
    assert.deepEqual(h.calls.listBranches, ['ws2']);
    assert.equal(h.projection.store.getSnapshot().value.label, 'branch-ws2-stale-loading');

    h.calls.listBranches.length = 0;
    h.branchByWorkspace.set('ws2', 'branch-ws2-y');
    const readyWs2 = { workspaceId: 'ws2', path: '/y', sessionIds: ['s2'] };
    h.workspaces.set({
      phase: 'ready',
      items: [
        { workspaceId: 'ws1', path: '/a', sessionIds: ['s1'] },
        readyWs2,
      ],
    });
    await flush();
    assert.deepEqual(h.calls.invalidated, [['ws2', workspacePathChangeId(readyWs2, 'ws2')]]);
    assert.deepEqual(h.calls.listBranches, ['ws2']);
    assert.equal(h.projection.store.getSnapshot().sessionId, 's2');
    assert.equal(h.projection.store.getSnapshot().value.label, 'branch-ws2-y');
    h.dispose();
  }

  // Case 6: pending([]) -> pending([ws1('/a')]) -> ready([ws1('/b')]) invalidates once; ready([ws1('/a')]) does not.
  {
    const h = createHarness([]);
    h.workspaces.set({ phase: 'pending', items: [] });
    await h.projection.refresh();
    h.calls.listBranches.length = 0;
    h.calls.invalidated.length = 0;

    h.branchByWorkspace.set('ws1', 'branch-ws1-a');
    h.workspaces.set({
      phase: 'pending',
      items: [{ workspaceId: 'ws1', path: '/a', sessionIds: ['s1'] }],
    });
    await flush();
    assert.deepEqual(h.calls.invalidated, []);
    assert.deepEqual(h.calls.listBranches, ['ws1']);
    assert.equal(h.projection.store.getSnapshot().value.label, 'branch-ws1-a');

    h.calls.listBranches.length = 0;
    h.branchByWorkspace.set('ws1', 'branch-ws1-b');
    const readyWs1 = { workspaceId: 'ws1', path: '/b', sessionIds: ['s1'] };
    h.workspaces.set({ phase: 'ready', items: [readyWs1] });
    await flush();
    assert.deepEqual(h.calls.invalidated, [['ws1', workspacePathChangeId(readyWs1, 'ws1')]]);
    assert.deepEqual(h.calls.listBranches, ['ws1']);
    assert.equal(h.projection.store.getSnapshot().value.label, 'branch-ws1-b');
    h.dispose();
  }
  {
    const h = createHarness([]);
    h.workspaces.set({ phase: 'pending', items: [] });
    await h.projection.refresh();
    h.calls.listBranches.length = 0;
    h.calls.invalidated.length = 0;

    h.branchByWorkspace.set('ws1', 'branch-ws1-a');
    h.workspaces.set({
      phase: 'pending',
      items: [{ workspaceId: 'ws1', path: '/a', sessionIds: ['s1'] }],
    });
    await flush();
    assert.deepEqual(h.calls.invalidated, []);
    assert.deepEqual(h.calls.listBranches, ['ws1']);

    h.calls.listBranches.length = 0;
    h.branchByWorkspace.set('ws1', 'should-not-read');
    h.workspaces.set({
      phase: 'ready',
      items: [{ workspaceId: 'ws1', path: '/a', sessionIds: ['s1'] }],
    });
    await flush();
    assert.deepEqual(h.calls.invalidated, []);
    assert.deepEqual(h.calls.listBranches, []);
    assert.equal(h.projection.store.getSnapshot().value.label, 'branch-ws1-a');
    h.dispose();
  }

  // Case 7: non-current Workspace path change marks it stale without refreshing Context or issuing RPC until selected.
  {
    const h = createHarness([
      { workspaceId: 'ws1', path: '/a', sessionIds: ['s1'] },
      { workspaceId: 'ws2', path: '/x', sessionIds: ['s2'] },
    ]);
    await h.projection.refresh();
    h.calls.listBranches.length = 0;
    h.calls.invalidated.length = 0;

    h.branchByWorkspace.set('ws2', 'branch-ws2-y');
    const changedWs2 = { workspaceId: 'ws2', path: '/y', sessionIds: ['s2'] };
    h.workspaces.set({
      phase: 'ready',
      items: [
        { workspaceId: 'ws1', path: '/a', sessionIds: ['s1'] },
        changedWs2,
      ],
    });
    await flush();
    assert.deepEqual(h.calls.invalidated, [['ws2', workspacePathChangeId(changedWs2, 'ws2')]]);
    assert.deepEqual(h.calls.listBranches, []);
    assert.equal(h.projection.store.getSnapshot().workspaceId, 'ws1');
    assert.equal(h.projection.store.getSnapshot().value.label, 'branch-ws1-a');

    h.calls.invalidated.length = 0;
    h.sessions.set({ current: 's2', byId: { s1: {}, s2: {} } });
    await flush();
    assert.deepEqual(h.calls.invalidated, []);
    assert.deepEqual(h.calls.listBranches, ['ws2']);
    assert.equal(h.projection.store.getSnapshot().workspaceId, 'ws2');
    assert.equal(h.projection.store.getSnapshot().value.label, 'branch-ws2-y');
    h.dispose();
  }
});

test('forwards settled Workspace path changes via onWorkspacePathChange with matching changeId', async () => {
  const flush = async () => {
    await new Promise((resolve) => globalThis.setTimeout(resolve, 0));
    await new Promise((resolve) => globalThis.setTimeout(resolve, 0));
  };
  const forwarded = [];
  const reads = [];
  const sessions = snapshot({ current: 's1', byId: { s1: {}, s2: {} } });
  const workspaces = snapshot({
    phase: 'ready',
    items: [
      { workspaceId: 'ws1', path: '/a', sessionIds: ['s1'] },
      { workspaceId: 'ws2', path: '/x', sessionIds: ['s2'] },
    ],
  });
  const baseReader = createWorktreeViewReader({
    async listWorktrees() { return []; },
    async listBranches({ workspaceId }) {
      reads.push(workspaceId);
      return [currentBranch(`branch-${workspaceId}`)];
    },
    async listBindings() { return []; },
  });
  const projection = createWorktreeContextProjection({
    sessions,
    workspaces,
    viewReader: baseReader,
    storeFactory: createSnapshotStore,
    onWorkspacePathChange: (workspaceId, changeId) => {
      forwarded.push([workspaceId, changeId]);
    },
  });

  await projection.refresh();
  reads.length = 0;

  workspaces.set({
    phase: 'pending',
    items: [
      { workspaceId: 'ws1', path: '/pending', sessionIds: ['s1'] },
      { workspaceId: 'ws2', path: '/ws2-pending', sessionIds: ['s2'] },
    ],
  });
  await flush();
  assert.deepEqual(forwarded, []);
  assert.deepEqual(reads, []);

  const readyWs1 = { workspaceId: 'ws1', path: '/b', sessionIds: ['s1'] };
  const readyWs2 = { workspaceId: 'ws2', path: '/y', sessionIds: ['s2'] };
  workspaces.set({ phase: 'ready', items: [readyWs1, readyWs2] });
  await flush();
  assert.deepEqual(forwarded, [
    ['ws1', workspacePathChangeId(readyWs1, 'ws1')],
    ['ws2', workspacePathChangeId(readyWs2, 'ws2')],
  ]);
  assert.deepEqual(reads, ['ws1'], 'header context only reads the current Workspace');
  projection.dispose();
  baseReader.dispose();
});
