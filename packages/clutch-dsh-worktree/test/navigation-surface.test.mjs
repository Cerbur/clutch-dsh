import * as notifications from '../lib/client/surface/notification-center.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { URL } from 'node:url';
import { JSDOM } from 'jsdom';
import * as React from 'react';
import * as ReactDOM from 'react-dom';
import { createRoot } from 'react-dom/client';
import ts from 'typescript';
import * as readerModule from '../lib/client/view/worktree-view-read.js';
import * as errors from '../lib/client/view/worktree-view-errors.js';
import * as selectors from '../lib/client/surface/selectors.js';
import * as session from '../lib/client/session/worktree-session.js';
import { createWorktreeContextProjection } from '../lib/client/context/worktree-context-store.js';
import { createVirtualWorkspaceMembership } from '../lib/client/session/virtual-workspace-membership.js';

const compiled = ts.transpileModule(await readFile(new URL(
  '../src/client/surface/state/useSurfaceRefresh.tsx', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const modules = {
  react: React, 'react-dom': ReactDOM,
  '../../session/worktree-session.js': session,
  '../../view/worktree-view.js': { ...readerModule, ...errors },
  '../notification-center.js': notifications,
  '../selectors.js': selectors,
  '../shared.js': { EMPTY_READ_STATE: { status: 'idle', views: [] } },
};
const exports = {};
new Function('require', 'exports', compiled)((name) => {
  assert.ok(modules[name], name);
  return modules[name];
}, exports);
const { useSurfaceRefresh } = exports;
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function snapshot(branch = 'main') {
  return { worktrees: [], bindings: [], mainInstructions: '',
    gitState: { ok: true, value: { currentBranch: branch } },
    checkout: { currentHead: { kind: 'branch', name: branch, commit: 'a'.repeat(40) } } };
}
const tick = () => new Promise((resolve) => globalThis.setTimeout(resolve, 0));

test('pending native list replay retains visible Workspace rows and scoped sync preserves other bindings', () => {
  const ready = { phase: 'ready', items: [
    { workspaceId: 'a', sessionIds: ['native-a'] }, { workspaceId: 'b', sessionIds: ['native-b'] },
  ] };
  const pending = selectors.retainPendingWorkspaces(ready, { phase: 'pending',
    items: [{ workspaceId: 'a', sessionIds: [] }] });
  assert.deepEqual(pending.items.map((item) => item.workspaceId), ['a', 'b']);
  assert.deepEqual(pending.items[0].sessionIds, ['native-a']);
  assert.equal(pending.phase, 'pending');
  const confirmed = { phase: 'ready', items: [ready.items[0]] };
  assert.equal(selectors.retainPendingWorkspaces(pending, confirmed), confirmed);
  const list = { getSnapshot: () => ready, subscribe: () => () => {} };
  const membership = createVirtualWorkspaceMembership(list);
  membership.ensure({ workspaceId: 'b', sessionId: 'newly-bound-b' });
  membership.syncWorkspace('a', [{ workspaceId: 'a', sessionId: 'bound-a' }]);
  assert.ok(list.getSnapshot().items[1].sessionIds.includes('newly-bound-b'));
  membership.syncWorkspace('a', []);
  assert.ok(list.getSnapshot().items[1].sessionIds.includes('newly-bound-b'));
  assert.ok(!list.getSnapshot().items[0].sessionIds.includes('bound-a'));
  membership.dispose();
});

test('Surface cannot expand the coverage of an older Context prefetch', async (t) => {
  const dom = new JSDOM('<div id="root"></div>');
  const before = { window: globalThis.window, document: globalThis.document, act: globalThis.IS_REACT_ACT_ENVIRONMENT };
  globalThis.window = dom.window; globalThis.document = dom.window.document;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(dom.window.document.getElementById('root'));
  let nativeIds = ['old'];
  const pending = [];
  const manager = { readWorkspaceNavigation: () => new Promise((resolve, reject) => pending.push({ resolve, reject })) };
  const reader = readerModule.createWorktreeViewReader(manager, () => nativeIds);
  const prefetch = reader.read('ws');
  nativeIds = ['old', 'new'];
  const source = { mode: 'worktree', workspaceIds: ['ws'], workspaceIdsRef: { current: ['ws'] },
    workspaces: { phase: 'ready', items: [{ workspaceId: 'ws', sessionIds: nativeIds }] },
    expandSnapshot: { collapsedWorkspaceIds: {} }, forkRecoverySnapshot: { revision: 0 }, sessionPresentations: {} };
  const props = { manager, viewReader: reader };
  const registrationState = { modalReadViewRef: { current: undefined }, setModalReadError() {},
    setModalReadLoading() {}, setWorktreeModalWorkspaceId() {}, modalReadLoader: { current: { invalidate() {} } } };
  let state;
  function Surface() { state = useSurfaceRefresh({ source, props, registrationState }); return null; }
  t.after(async () => {
    await React.act(async () => root.unmount()); reader.dispose(); dom.window.close();
    globalThis.window = before.window; globalThis.document = before.document; globalThis.IS_REACT_ACT_ENVIRONMENT = before.act;
  });
  await React.act(async () => { root.render(React.createElement(Surface)); await tick(); });
  assert.equal(pending.length, 1, 'entry still shares Context prefetch');
  await React.act(async () => { pending[0].resolve(snapshot()); await prefetch; await tick(); });
  assert.equal(selectors.resolveCurrentSessionLocation('new', source.workspaces.items, state.readState.views), undefined);
  assert.equal(pending.length, 2, 'an uncovered member requires a post-arrival read');
  await React.act(async () => { pending[1].reject(new Error('offline')); await tick(); await tick(); });
  assert.equal(pending.length, 2, 'a failed corrective read must not start an automatic retry loop');
  assert.ok(state.readState.targetErrors.ws);
  let retry;
  await React.act(async () => { retry = state.refresh({ scope: { kind: 'workspace', workspaceId: 'ws' } }); await tick(); });
  assert.equal(pending.length, 3);
  await React.act(async () => {
    pending[2].resolve({ ...snapshot(), worktrees: [{ workspaceId: 'ws', worktreeId: 'wt', status: 'active' }],
      bindings: [{ workspaceId: 'ws', sessionId: 'new', worktreeId: 'wt', status: 'active' }] });
    await retry; await tick();
  });
  assert.equal(selectors.resolveCurrentSessionLocation('new', source.workspaces.items, state.readState.views).worktreeId, 'wt');
});

test('a new native Session is not classified as Main by retained bindings', () => {
  const view = { workspaceId: 'ws', ...snapshot(), bindings: [], worktrees: [], knownSessionIds: ['old'] };
  assert.equal(selectors.resolveCurrentSessionLocation('new',
    [{ workspaceId: 'ws', sessionIds: ['old', 'new'] }], [view]), undefined);
});

test('pending replay refresh preserves verified Main coverage without admitting later members', async () => {
  let native = { phase: 'ready', items: [{ workspaceId: 'ws', sessionIds: ['old'] }] };
  let retained = native;
  let gate;
  const reader = readerModule.createWorktreeViewReader({ readWorkspaceNavigation: () => {
    gate = deferred();
    return gate.promise;
  } }, (id) => ({ sessionIds: native.items.find((item) => item.workspaceId === id)?.sessionIds ?? [],
    pending: selectors.isPendingListPhase(native.phase) }));
  const read = reader.read('ws');
  gate.resolve(snapshot());
  await read;
  for (const items of [[], [{ workspaceId: 'ws', sessionIds: [] }]]) {
    native = { phase: 'pending', items };
    retained = selectors.retainPendingWorkspaces(retained, native);
    reader.invalidate('ws');
    const refresh = reader.read('ws');
    native = { phase: 'pending', items: [{ workspaceId: 'ws', sessionIds: ['new'] }] };
    retained = selectors.retainPendingWorkspaces(retained, native);
    gate.resolve(snapshot());
    const view = await refresh;
    assert.deepEqual(view.knownSessionIds, ['old']);
    assert.equal(selectors.resolveCurrentSessionLocation('old', retained.items, [view]).kind, 'main');
    assert.equal(selectors.resolveCurrentSessionLocation('new', retained.items, [view]), undefined);
  }
  native = { phase: 'ready', items: [{ workspaceId: 'ws', sessionIds: ['new'] }] };
  reader.invalidate('ws');
  const confirmed = reader.read('ws');
  gate.resolve(snapshot());
  assert.deepEqual((await confirmed).knownSessionIds, ['new'], 'complete evidence prunes old coverage');
  reader.dispose();
});

for (const scoped of [true, false]) test(`opening synchronizes all authoritative memberships (${scoped ? 'scoped' : 'legacy'})`, async (t) => {
  const dom = new JSDOM('<div id="root"></div>');
  const before = { window: globalThis.window, document: globalThis.document, act: globalThis.IS_REACT_ACT_ENVIRONMENT };
  globalThis.window = dom.window; globalThis.document = dom.window.document;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(dom.window.document.getElementById('root'));
  const binding = (id) => ({ workspaceId: 'ws', worktreeId: 'wt', sessionId: id, status: 'active' });
  let value = { ...snapshot(), worktrees: [{ workspaceId: 'ws', worktreeId: 'wt', status: 'active' }],
    bindings: [binding('removed')] };
  const manager = { readWorkspaceNavigation: async () => value };
  const reader = readerModule.createWorktreeViewReader(manager);
  const syncs = [];
  const props = { manager, viewReader: reader, ...(scoped
    ? { syncWorkspaceSessions: (id, bindings) => { assert.equal(id, 'ws'); syncs.push(bindings); } }
    : { syncSessionWorkspaces: (bindings) => syncs.push(bindings) }) };
  const source = { mode: 'worktree', workspaceIds: ['ws'], workspaceIdsRef: { current: ['ws'] },
    workspaces: { phase: 'ready', items: [{ workspaceId: 'ws', sessionIds: [] }] },
    expandSnapshot: { collapsedWorkspaceIds: {} }, forkRecoverySnapshot: { revision: 0 }, sessionPresentations: {} };
  const registrationState = { modalReadViewRef: {}, setModalReadError() {}, setModalReadLoading() {},
    setWorktreeModalWorkspaceId() {}, modalReadLoader: { current: { invalidate() {} } } };
  let state;
  function Surface() { state = useSurfaceRefresh({ source, props, registrationState }); return null; }
  t.after(async () => {
    await React.act(async () => root.unmount()); reader.dispose(); dom.window.close();
    globalThis.window = before.window; globalThis.document = before.document; globalThis.IS_REACT_ACT_ENVIRONMENT = before.act;
  });
  await React.act(async () => { root.render(React.createElement(Surface)); await tick(); });
  assert.deepEqual(syncs.at(-1).map((item) => item.sessionId), ['removed']);
  value = { ...value, bindings: [binding('new'), binding('other')] };
  await React.act(async () => {
    await state.refresh({ scope: { kind: 'workspace', workspaceId: 'ws' },
      openingSession: { sessionId: 'new', worktreeId: 'wt' } });
    assert.deepEqual(syncs.at(-1).map((item) => item.sessionId), ['new', 'other'],
      'opening must sync added and removed memberships without another render');
  });
});

test('progressive surface, bounded reads, re-entry, additions and mutation race', async (t) => {
  const dom = new JSDOM('<div id="root"></div>');
  const oldWindow = globalThis.window;
  const oldDocument = globalThis.document;
  const oldAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(dom.window.document.getElementById('root'));
  const gates = new Map();
  const calls = [];
  let active = 0;
  let maximum = 0;
  const manager = { readWorkspaceNavigation: async ({ workspaceId }) => {
    calls.push(workspaceId);
    active += 1;
    maximum = Math.max(maximum, active);
    const gate = deferred();
    const list = gates.get(workspaceId) ?? [];
    list.push(gate);
    gates.set(workspaceId, list);
    try { return await gate.promise; } finally { active -= 1; }
  } };
  const reader = readerModule.createWorktreeViewReader(manager);
  let source = { mode: 'native', workspaceIds: ['slow', 'fast', 'failed', 'queued'],
    workspaceIdsRef: { current: [] },
    workspaces: { items: ['slow', 'fast', 'failed', 'queued'].map((workspaceId) =>
      ({ workspaceId, sessionIds: workspaceId === 'fast' ? ['current'] : [] })) },
    currentSessionId: 'current', expandSnapshot: { collapsedWorkspaceIds: { queued: true } },
    forkRecoverySnapshot: { revision: 0 }, sessionPresentations: new Map() };
  const syncs = [];
  const props = { manager, viewReader: reader,
    invalidateWorktreeContext: () => new Promise(() => {}),
    syncSessionWorkspaces: () => assert.fail('scoped synchronization must not use the full snapshot port'),
    syncWorkspaceSessions: (workspaceId, bindings) => syncs.push({ workspaceId, bindings }) };
  const registrationState = { modalReadViewRef: { current: undefined },
    setModalReadError() {}, setModalReadLoading() {}, setWorktreeModalWorkspaceId() {},
    modalReadLoader: { current: { invalidate() {} } } };
  let state;
  function Surface() {
    state = useSurfaceRefresh({ source, props, registrationState });
    return React.createElement('div', null, state.readState.views.map((view) =>
      React.createElement('span', { key: view.workspaceId }, view.workspaceId + ':' + view.currentBranch)));
  }
  async function render() {
    source.workspaceIdsRef.current = source.workspaceIds;
    await React.act(async () => { root.render(React.createElement(Surface)); await tick(); });
  }
  async function finish(id, value = snapshot()) {
    await React.act(async () => { gates.get(id).at(-1).resolve(value); await tick(); });
  }
  t.after(async () => {
    await React.act(async () => root.unmount());
    reader.dispose();
    dom.window.close();
    globalThis.window = oldWindow;
    globalThis.document = oldDocument;
    globalThis.IS_REACT_ACT_ENVIRONMENT = oldAct;
  });
  // Context starts before entry; entry must share this same request.
  const prefetch = reader.read('fast');
  source = { ...source, mode: 'worktree' };
  await render();
  assert.deepEqual(calls, ['fast', 'slow', 'failed']);
  await finish('fast');
  await prefetch;
  assert.match(dom.window.document.body.textContent, /fast:main/);
  assert.equal(active, 3);
  assert.equal(maximum, 3);
  assert.deepEqual(syncs.map((item) => item.workspaceId), ['fast'],
    'publish only the completed Workspace while other memberships are pending');
  assert.equal(selectors.resolveCurrentSessionLocation('current',
    [{ workspaceId: 'slow', sessionIds: ['current'] }], state.readState.views), undefined);
  await React.act(async () => { gates.get('failed')[0].reject(new Error('offline')); await tick(); });
  assert.match(dom.window.document.body.textContent, /fast:main/);
  assert.deepEqual(Object.keys(state.readState.targetErrors), ['failed']);
  await finish('queued');
  await finish('slow');
  assert.deepEqual(state.readState.views.map((view) => view.workspaceId), ['slow', 'fast', 'queued']);
  assert.deepEqual(syncs.map((item) => item.workspaceId), ['fast', 'queued', 'slow']);
  source = { ...source, mode: 'native' };
  await render();
  assert.equal(state.readState.views.length, 3, 'exit preserves ready content');
  source = { ...source, mode: 'worktree', workspaceIds: [...source.workspaceIds, 'new'],
    workspaces: { items: [...source.workspaces.items, { workspaceId: 'new', sessionIds: [] }] } };
  await render();
  assert.match(dom.window.document.body.textContent, /fast:main/, 're-entry paints the cached projection');
  assert.equal(calls.filter((id) => id === 'fast').length, 1,
    'a projection younger than the entry reuse limit is not read again');
  assert.equal(calls.filter((id) => id === 'new').length, 1, 'entry and addition share queued request');
  await finish('new');
  assert.equal(maximum, 3);
  // A retired projection is still revalidated in place; the cached content stays visible.
  reader.invalidate('fast');
  await React.act(async () => {
    void state.refresh({ scope: { kind: 'workspace', workspaceId: 'fast' }, reuseInFlight: true });
    await tick();
  });
  assert.match(dom.window.document.body.textContent, /fast:main/);
  await finish('fast', snapshot('external'));
  assert.match(dom.window.document.body.textContent, /fast:external/);
  let background;
  await React.act(async () => {
    background = state.refresh({ scope: { kind: 'workspace', workspaceId: 'fast' }, reuseInFlight: true });
    await tick();
  });
  const obsolete = gates.get('fast').at(-1);
  let mutation;
  await React.act(async () => {
    mutation = state.refresh({ scope: { kind: 'workspace', workspaceId: 'fast' } });
    await tick();
  });
  await finish('fast', snapshot('post-mutation'));
  await mutation; // A never-finishing Context must not hold navigation refresh open.
  await React.act(async () => { obsolete.resolve(snapshot('stale')); await background; await tick(); });
  assert.match(dom.window.document.body.textContent, /fast:post-mutation/);
  assert.doesNotMatch(dom.window.document.body.textContent, /fast:stale/);

  source = { ...source, mode: 'native' };
  await render();
  source = { ...source, mode: 'worktree', workspaces: { phase: 'ready',
    items: source.workspaces.items.map((item) => item.workspaceId === 'fast'
      ? { ...item, sessionIds: ['current', 'new-bound'] } : item) } };
  await render();
  assert.equal(selectors.resolveCurrentSessionLocation('new-bound', source.workspaces.items,
    state.readState.views), undefined, 'new Session must not enter cached Main on re-entry');
  const boundSnapshot = { ...snapshot('bound'),
    worktrees: [{ workspaceId: 'fast', worktreeId: 'wt', status: 'active' }],
    bindings: [{ workspaceId: 'fast', worktreeId: 'wt', sessionId: 'new-bound', status: 'active' }] };
  await finish('fast', boundSnapshot);
  assert.equal(selectors.resolveCurrentSessionLocation('new-bound', source.workspaces.items,
    state.readState.views).worktreeId, 'wt');
  for (const id of ['slow', 'failed', 'queued', 'new']) await finish(id);
  source = { ...source, workspaces: { phase: 'ready',
    items: source.workspaces.items.map((item) => item.workspaceId === 'fast'
      ? { ...item, sessionIds: [...item.sessionIds, 'new-local'] } : item) } };
  await render();
  assert.equal(selectors.resolveCurrentSessionLocation('new-local', source.workspaces.items,
    state.readState.views), undefined, 'active-mode native addition needs a new binding read too');
  await finish('fast', boundSnapshot);
  assert.equal(selectors.resolveCurrentSessionLocation('new-local', source.workspaces.items,
    state.readState.views).kind, 'main');

  const beforePending = syncs.length;
  source = { ...source, workspaceIds: ['fast'], workspaces: { phase: 'pending',
    items: source.workspaces.items.filter((workspace) => workspace.workspaceId === 'fast') } };
  await render();
  assert.equal(syncs.length, beforePending, 'pending native subset must not clear unseen memberships');
  assert.equal(state.readState.views.length, 5, 'pending native subset must not discard ready Workspaces');

  source = { ...source, workspaceIds: ['slow', 'fast', 'failed', 'queued', 'new'],
    workspaces: { phase: 'ready', items: ['slow', 'fast', 'failed', 'queued', 'new'].map((workspaceId) =>
      ({ workspaceId, sessionIds: workspaceId === 'fast' ? ['current'] : [] })) } };
  await render();
  let failures;
  await React.act(async () => {
    failures = state.refresh({ scope: { kind: 'workspaces', workspaceIds: ['slow', 'failed'] } });
    await tick();
    gates.get('slow').at(-1).reject({ code: 'SIDECAR_CORRUPTED', message: 'A', details: { workspaceId: 'slow' } });
    gates.get('failed').at(-1).reject({ code: 'WORKTREE_RECOVERY_REQUIRED', message: 'B', details: { workspaceId: 'failed' } });
    await failures;
  });
  assert.equal(state.readState.targetErrors.slow.code, 'SIDECAR_CORRUPTED');
  assert.equal(state.readState.targetErrors.failed.code, 'WORKTREE_RECOVERY_REQUIRED');
  assert.equal(state.readState.targetErrors.failed.showingCachedView, true);
  await React.act(async () => {
    const scope = { kind: 'workspace', workspaceId: 'failed' };
    const foreground = state.refresh({ scope, userRequested: true });
    await tick();
    const observer = state.refresh({ scope, reuseInFlight: true });
    await tick();
    gates.get('failed').at(-1).reject({ code: 'WORKTREE_RECOVERY_REQUIRED', message: 'B' });
    await Promise.all([foreground, observer]);
  });
  assert.equal(state.readState.targetErrors.failed.showingCachedView, false);
  await React.act(async () => { void state.refresh({ scope: { kind: 'workspace', workspaceId: 'failed' } }); await tick(); });
  await finish('failed');
  assert.equal(state.readState.targetErrors.slow.code, 'SIDECAR_CORRUPTED');
  assert.equal(state.readState.targetErrors.failed, undefined);

  // An old owner must stay retired even after an identical Workspace ID returns.
  await React.act(async () => { void state.refresh({ scope: { kind: 'workspace', workspaceId: 'fast' } }); await tick(); });
  const removedRead = gates.get('fast').at(-1);
  const complete = source;
  source = { ...source, workspaceIds: source.workspaceIds.filter((id) => id !== 'fast'),
    workspaces: { phase: 'ready', items: source.workspaces.items.filter((item) => item.workspaceId !== 'fast') } };
  await render();
  source = complete;
  await render();
  assert.notEqual(gates.get('fast').at(-1), removedRead, 'returning ID needs a fresh reader generation');
  await finish('fast', snapshot('replacement'));
  await React.act(async () => { removedRead.resolve(snapshot('removed-owner')); await tick(); });
  assert.match(dom.window.document.body.textContent, /fast:replacement/);
  assert.doesNotMatch(dom.window.document.body.textContent, /fast:removed-owner/);
});

test('surface refresh, mutation, and native actions resolve retried failures and retire late failures quietly', async (t) => {
  const { worktreeDiagnostics } = await import('../lib/client/settings/diagnostics.js');
  notifications.worktreeNotifications.dispose();
  const compileHook = async (relativePath, extraModules) => {
    const code = ts.transpileModule(await readFile(new URL(relativePath, import.meta.url), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const out = {};
    new Function('require', 'exports', code)((name) => {
      assert.ok(extraModules[name], name);
      return extraModules[name];
    }, out);
    return out;
  };
  const { useSurfaceMutation } = await compileHook('../src/client/surface/actions/useSurfaceMutation.tsx', {
    react: React, '../../view/worktree-view.js': { ...readerModule, ...errors },
    '../notification-center.js': notifications,
  });
  const { useNativeActions } = await compileHook('../src/client/surface/actions/useNativeActions.tsx', {
    react: React, '../../view/worktree-view.js': { ...readerModule, ...errors },
    '../notification-center.js': notifications,
    '../shared.js': { toNativeWorktreeViewError: (error) => errors.toWorktreeViewError(error) },
  });

  const dom = new JSDOM('<div id="root"></div>');
  const before = { window: globalThis.window, document: globalThis.document, act: globalThis.IS_REACT_ACT_ENVIRONMENT };
  globalThis.window = dom.window; globalThis.document = dom.window.document;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(dom.window.document.getElementById('root'));
  let failRead = false;
  let pendingRead;
  const manager = {
    readWorkspaceNavigation: () => {
      if (pendingRead) return pendingRead.promise;
      if (failRead) return Promise.reject({ code: 'GIT_OPERATION_FAILED', message: 'read failed', retryable: true });
      return Promise.resolve(snapshot());
    },
  };
  const reader = readerModule.createWorktreeViewReader(manager);
  const modalLoader = readerModule.createWorktreeModalViewLoader(reader);
  let mode = 'worktree';
  let renameFail = true;
  let pendingRename;
  let modalError;
  let refreshApi, mutationApi, nativeApi;
  const workspaceIds = ['ws'];
  const workspaceIdsRef = { current: workspaceIds };
  const workspaces = { phase: 'ready', items: [{ workspaceId: 'ws', title: 'Alpha', path: '/alpha', sessionIds: [] }] };
  const expandSnapshot = { collapsedWorkspaceIds: {} };
  const forkRecoverySnapshot = { revision: 0 };
  const sessionPresentations = {};
  const registrationState = {
    modalReadViewRef: { current: undefined },
    setModalReadError: (value) => { modalError = value; },
    setModalReadLoading() {},
    setWorktreeModalWorkspaceId() {},
    modalReadLoader: { current: modalLoader },
  };
  const props = { manager, viewReader: reader };
  const nativeProps = {
    renameWorkspace: () => {
      if (pendingRename) return pendingRename.promise;
      if (renameFail) return Promise.reject(new Error('rename failed'));
      return Promise.resolve();
    },
  };
  function Harness() {
    const source = {
      mode, workspaceIds, workspaceIdsRef, workspaces, expandSnapshot, forkRecoverySnapshot, sessionPresentations,
    };
    refreshApi = useSurfaceRefresh({ source, props, registrationState });
    mutationApi = useSurfaceMutation({ read: refreshApi, source });
    nativeApi = useNativeActions({ source, props: nativeProps, mutation: mutationApi });
    return null;
  }
  t.after(async () => {
    await React.act(async () => root.unmount());
    reader.dispose();
    notifications.worktreeNotifications.dispose();
    dom.window.close();
    globalThis.window = before.window; globalThis.document = before.document;
    globalThis.IS_REACT_ACT_ENVIRONMENT = before.act;
  });

  await React.act(async () => { root.render(React.createElement(Harness)); await tick(); });

  // #11: resolveOnSuccess resolves actionError only on refresh success
  let reportedAction;
  await React.act(async () => {
    reportedAction = mutationApi.reportActionError({ code: 'WORKTREE_STATE_CONFLICT', message: 'stale', retryable: true });
    await tick();
  });
  failRead = true;
  await React.act(async () => {
    await refreshApi.refresh({ scope: { kind: 'workspace', workspaceId: 'ws' }, resolveOnSuccess: reportedAction.reportId });
    await tick();
  });
  assert.equal(worktreeDiagnostics.getSnapshot().find((entry) => entry.reportId === reportedAction.reportId).status, 'reported');
  failRead = false;
  await React.act(async () => {
    await refreshApi.refresh({ scope: { kind: 'workspace', workspaceId: 'ws' }, resolveOnSuccess: reportedAction.reportId });
    await tick();
  });
  assert.equal(worktreeDiagnostics.getSnapshot().find((entry) => entry.reportId === reportedAction.reportId).status, 'resolved');

  // #10: modal read failure resolves on retry, and invalidated modal read reports quietly as retired
  failRead = true;
  await React.act(async () => { refreshApi.loadModalWorktreeView('ws', { revalidate: true }); await tick(); });
  const modalReportId = modalError.reportId;
  assert.ok(modalReportId);
  failRead = false;
  await React.act(async () => { refreshApi.loadModalWorktreeView('ws', { revalidate: true }); await tick(); });
  assert.equal(worktreeDiagnostics.getSnapshot().find((entry) => entry.reportId === modalReportId).status, 'resolved');
  pendingRead = deferred();
  await React.act(async () => { refreshApi.loadModalWorktreeView('ws', { revalidate: true }); await tick(); });
  modalLoader.invalidate();
  await React.act(async () => { pendingRead.reject(new Error('closed modal failure')); await tick(); });
  pendingRead = undefined;
  const retiredModal = worktreeDiagnostics.getSnapshot().find((entry) => entry.error?.message === 'closed modal failure');
  assert.equal(retiredModal.status, 'inactive');

  // #9: native rename failure resolves even after editing draft clears visible error
  await React.act(async () => { nativeApi.openWorkspaceRename({ workspaceId: 'ws', title: 'Alpha', path: '/alpha', sessionIds: [], createdAt: '' }); });
  await React.act(async () => { nativeApi.setWorkspaceRenameDraft('Beta'); });
  await React.act(async () => { await nativeApi.confirmWorkspaceRename(); await tick(); });
  const renameEntry = worktreeDiagnostics.getSnapshot().find((entry) => entry.error?.message === 'rename failed');
  assert.equal(renameEntry.context, 'Alpha');
  assert.equal(renameEntry.describe((key) => key), 'workspace.rename · Alpha');
  await React.act(async () => { nativeApi.setWorkspaceRenameDraft('Gamma'); nativeApi.setWorkspaceRenameError(undefined); });
  renameFail = false;
  await React.act(async () => { await nativeApi.confirmWorkspaceRename(); await tick(); });
  assert.equal(worktreeDiagnostics.getSnapshot().find((entry) => entry.reportId === renameEntry.reportId).status, 'resolved');

  // #9, #10, #11: late failures after leaving Worktree mode report quietly as retired without toast
  notifications.worktreeNotifications.dispose();
  pendingRead = deferred();
  pendingRename = deferred();
  await React.act(async () => { nativeApi.openWorkspaceRename({ workspaceId: 'ws', title: 'Gamma', path: '/alpha', sessionIds: [], createdAt: '' }); });
  await React.act(async () => { nativeApi.setWorkspaceRenameDraft('Delta'); });
  let lateRefresh, lateMutation, lateRename;
  let rejectMutation;
  await React.act(async () => {
    lateRefresh = refreshApi.refresh({ scope: { kind: 'workspace', workspaceId: 'ws' } });
    lateMutation = mutationApi.runMutation(() => new Promise((_, fail) => { rejectMutation = fail; }));
    lateRename = nativeApi.confirmWorkspaceRename();
    await tick();
  });
  mode = 'native';
  await React.act(async () => { root.render(React.createElement(Harness)); await tick(); });
  await React.act(async () => {
    pendingRead.reject(new Error('late refresh fail'));
    rejectMutation(new Error('late mutation fail'));
    pendingRename.reject(new Error('late rename fail'));
    await Promise.all([lateRefresh, lateMutation, lateRename]);
    await tick();
  });
  const retiredMessages = worktreeDiagnostics.getSnapshot().map((entry) => [entry.error?.message, entry.status]);
  assert.deepEqual(retiredMessages.sort(), [
    ['late mutation fail', 'inactive'],
    ['late refresh fail', 'inactive'],
    ['late rename fail', 'inactive'],
  ]);
  assert.equal(notifications.worktreeNotifications.getSnapshot(), undefined);
});

test('overlapping shared reads report once, multi-retry recovery resolves all prior reports, and mode exit bumps modal generation', async (t) => {
  const { worktreeDiagnostics } = await import('../lib/client/settings/diagnostics.js');
  notifications.worktreeNotifications.dispose();
  const compileHook = async (relativePath, extraModules) => {
    const code = ts.transpileModule(await readFile(new URL(relativePath, import.meta.url), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const out = {};
    new Function('require', 'exports', code)((name) => {
      assert.ok(extraModules[name], name);
      return extraModules[name];
    }, out);
    return out;
  };
  const { useSurfaceMutation } = await compileHook('../src/client/surface/actions/useSurfaceMutation.tsx', {
    react: React, '../../view/worktree-view.js': { ...readerModule, ...errors },
    '../notification-center.js': notifications,
  });
  const { useNativeActions } = await compileHook('../src/client/surface/actions/useNativeActions.tsx', {
    react: React, '../../view/worktree-view.js': { ...readerModule, ...errors },
    '../notification-center.js': notifications,
    '../shared.js': { toNativeWorktreeViewError: (error) => errors.toWorktreeViewError(error) },
  });

  const dom = new JSDOM('<div id="root"></div>');
  const before = { window: globalThis.window, document: globalThis.document, act: globalThis.IS_REACT_ACT_ENVIRONMENT };
  globalThis.window = dom.window; globalThis.document = dom.window.document;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(dom.window.document.getElementById('root'));
  let pendingRead;
  let readFailRemaining = 0;
  let renameFailRemaining = 0;
  let mode = 'worktree';
  let refreshApi, mutationApi, nativeApi;
  const manager = {
    readWorkspaceNavigation: () => {
      if (pendingRead) return pendingRead.promise;
      if (readFailRemaining > 0) {
        readFailRemaining -= 1;
        return Promise.reject({ code: 'GIT_OPERATION_FAILED', message: 'read failed', retryable: true });
      }
      return Promise.resolve(snapshot());
    },
  };
  const reader = readerModule.createWorktreeViewReader(manager);
  const modalLoader = readerModule.createWorktreeModalViewLoader(reader);
  const workspaceIds = ['ws'];
  const workspaceIdsRef = { current: workspaceIds };
  const workspaces = { phase: 'ready', items: [{ workspaceId: 'ws', title: 'Alpha', path: '/alpha', sessionIds: [] }] };
  const expandSnapshot = { collapsedWorkspaceIds: {} };
  const forkRecoverySnapshot = { revision: 0 };
  const sessionPresentations = {};
  const modalGenerationRef = { current: 0 };
  const registrationState = {
    modalReadViewRef: { current: undefined },
    setModalReadError() {},
    setModalReadLoading() {},
    setWorktreeModalWorkspaceId() {},
    modalReadLoader: { current: modalLoader },
    modalGenerationRef,
  };
  const props = { manager, viewReader: reader };
  const nativeProps = {
    renameWorkspace: () => {
      if (renameFailRemaining > 0) {
        renameFailRemaining -= 1;
        return Promise.reject(new Error('rename failed'));
      }
      return Promise.resolve();
    },
  };
  function Harness() {
    const source = {
      mode, workspaceIds, workspaceIdsRef, workspaces, expandSnapshot, forkRecoverySnapshot, sessionPresentations,
    };
    refreshApi = useSurfaceRefresh({ source, props, registrationState });
    mutationApi = useSurfaceMutation({ read: refreshApi, source });
    nativeApi = useNativeActions({ source, props: nativeProps, mutation: mutationApi });
    return null;
  }
  t.after(async () => {
    await React.act(async () => root.unmount());
    reader.dispose();
    notifications.worktreeNotifications.dispose();
    dom.window.close();
    globalThis.window = before.window; globalThis.document = before.document;
    globalThis.IS_REACT_ACT_ENVIRONMENT = before.act;
  });

  await React.act(async () => { root.render(React.createElement(Harness)); await tick(); });

  // Overlapping refresh calls sharing one failed RPC must report only once (no duplicate retired entry).
  notifications.worktreeNotifications.dispose();
  pendingRead = deferred();
  await React.act(async () => {
    const scope = { kind: 'workspace', workspaceId: 'ws' };
    const first = refreshApi.refresh({ scope, userRequested: true });
    const second = refreshApi.refresh({ scope, reuseInFlight: true });
    await tick();
    pendingRead.reject({ code: 'GIT_OPERATION_FAILED', message: 'shared refresh failed', retryable: true });
    await Promise.all([first, second]);
    await tick();
  });
  pendingRead = undefined;
  assert.deepEqual(
    worktreeDiagnostics.getSnapshot().map((entry) => [entry.error?.message, entry.status]),
    [['shared refresh failed', 'reported']],
  );

  // Overlapping loadModalWorktreeView calls sharing one failed RPC must also report only once.
  notifications.worktreeNotifications.dispose();
  pendingRead = deferred();
  await React.act(async () => {
    refreshApi.loadModalWorktreeView('ws', { revalidate: true });
    refreshApi.loadModalWorktreeView('ws');
    await tick();
    pendingRead.reject({ code: 'GIT_OPERATION_FAILED', message: 'shared modal failed', retryable: true });
    await tick();
  });
  pendingRead = undefined;
  assert.deepEqual(
    worktreeDiagnostics.getSnapshot().map((entry) => [entry.error?.message, entry.status]),
    [['shared modal failed', 'reported']],
  );

  // Repeated refresh failures must all resolve once a later refresh succeeds.
  notifications.worktreeNotifications.dispose();
  readFailRemaining = 2;
  await React.act(async () => {
    await refreshApi.refresh({ scope: { kind: 'workspace', workspaceId: 'ws' } });
    await refreshApi.refresh({ scope: { kind: 'workspace', workspaceId: 'ws' }, userRequested: true });
    await tick();
  });
  assert.equal(worktreeDiagnostics.getSnapshot().length, 2);
  await React.act(async () => {
    await refreshApi.refresh({ scope: { kind: 'workspace', workspaceId: 'ws' }, userRequested: true });
    await tick();
  });
  assert.deepEqual(worktreeDiagnostics.getSnapshot().map((entry) => entry.status), ['resolved', 'resolved']);

  // Repeated modal read failures must all resolve once a later modal read succeeds.
  notifications.worktreeNotifications.dispose();
  readFailRemaining = 2;
  await React.act(async () => {
    refreshApi.loadModalWorktreeView('ws', { revalidate: true });
    await tick();
    refreshApi.loadModalWorktreeView('ws', { revalidate: true });
    await tick();
  });
  assert.equal(worktreeDiagnostics.getSnapshot().length, 2);
  await React.act(async () => {
    refreshApi.loadModalWorktreeView('ws', { revalidate: true });
    await tick();
  });
  assert.deepEqual(worktreeDiagnostics.getSnapshot().map((entry) => entry.status), ['resolved', 'resolved']);

  // Repeated native rename failures must all resolve once retry succeeds.
  notifications.worktreeNotifications.dispose();
  renameFailRemaining = 2;
  await React.act(async () => { nativeApi.openWorkspaceRename({ workspaceId: 'ws', title: 'Alpha', path: '/alpha', sessionIds: [], createdAt: '' }); });
  await React.act(async () => { nativeApi.setWorkspaceRenameDraft('Beta'); });
  await React.act(async () => { await nativeApi.confirmWorkspaceRename(); await tick(); });
  await React.act(async () => { await nativeApi.confirmWorkspaceRename(); await tick(); });
  assert.equal(worktreeDiagnostics.getSnapshot().length, 2);
  await React.act(async () => { await nativeApi.confirmWorkspaceRename(); await tick(); });
  assert.deepEqual(worktreeDiagnostics.getSnapshot().map((entry) => entry.status), ['resolved', 'resolved']);

  // Leaving Worktree mode increments registrationState.modalGenerationRef to retire in-flight modal submissions.
  const generationBeforeExit = modalGenerationRef.current;
  mode = 'native';
  await React.act(async () => { root.render(React.createElement(Harness)); await tick(); });
  assert.ok(modalGenerationRef.current > generationBeforeExit);
});

test('changing workspace.path invalidates and refreshes only the affected Workspace', async (t) => {
  const dom = new JSDOM('<div id="root"></div>');
  const before = {
    window: globalThis.window,
    document: globalThis.document,
    act: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(dom.window.document.getElementById('root'));

  const readCalls = [];
  const invalidated = [];
  const contextInvalidations = [];
  const manager = {
    readWorkspaceNavigation: async (input) => {
      readCalls.push(input.workspaceId);
      return snapshot(input.workspaceId === 'ws-a' ? 'branch-a' : 'branch-b');
    },
  };
  const baseReader = readerModule.createWorktreeViewReader(manager);
  const viewReader = {
    ...baseReader,
    invalidate(workspaceId, options) {
      invalidated.push(workspaceId);
      return baseReader.invalidate(workspaceId, options);
    },
  };
  const registrationState = {
    modalReadViewRef: { current: undefined },
    setModalReadError() {},
    setModalReadLoading() {},
    setWorktreeModalWorkspaceId() {},
    modalReadLoader: { current: { invalidate() {} } },
  };
  const props = {
    manager,
    viewReader,
    invalidateWorktreeContext: async (workspaceId, options) => {
      contextInvalidations.push([workspaceId, options]);
    },
  };

  let mode = 'worktree';
  const workspaceIds = ['ws-a', 'ws-b'];
  let items = [
    { workspaceId: 'ws-a', path: '/env-a-1', title: 'A', sessionIds: ['s-a'], createdAt: '' },
    { workspaceId: 'ws-b', path: '/env-b-1', title: 'B', sessionIds: ['s-b'], createdAt: '' },
  ];
  let phase = 'ready';
  let state;
  function Surface() {
    const source = {
      mode,
      workspaceIds,
      workspaceIdsRef: { current: workspaceIds },
      workspaces: { phase, items },
      expandSnapshot: { collapsedWorkspaceIds: {} },
      forkRecoverySnapshot: { revision: 0 },
      sessionPresentations: {},
    };
    state = useSurfaceRefresh({ source, props, registrationState });
    return null;
  }

  t.after(async () => {
    await React.act(async () => root.unmount());
    baseReader.dispose();
    dom.window.close();
    globalThis.window = before.window;
    globalThis.document = before.document;
    globalThis.IS_REACT_ACT_ENVIRONMENT = before.act;
  });

  await React.act(async () => { root.render(React.createElement(Surface)); await tick(); });
  assert.deepEqual(readCalls.sort(), ['ws-a', 'ws-b']);
  readCalls.length = 0;
  invalidated.length = 0;
  contextInvalidations.length = 0;

  // Pending replay must not invalidate cached Workspace views.
  phase = 'pending';
  items = [
    { workspaceId: 'ws-a', path: '/env-a-pending', title: 'A', sessionIds: ['s-a'], createdAt: '' },
    { workspaceId: 'ws-b', path: '/env-b-1', title: 'B', sessionIds: ['s-b'], createdAt: '' },
  ];
  await React.act(async () => { root.render(React.createElement(Surface)); await tick(); });
  assert.deepEqual(invalidated, []);
  assert.deepEqual(readCalls, []);

  // Changing ws-a.path in ready state refreshes and invalidates ONLY ws-a.
  phase = 'ready';
  items = [
    { workspaceId: 'ws-a', path: '/env-a-2', title: 'A', sessionIds: ['s-a'], createdAt: '' },
    { workspaceId: 'ws-b', path: '/env-b-1', title: 'B', sessionIds: ['s-b'], createdAt: '' },
  ];
  await React.act(async () => { root.render(React.createElement(Surface)); await tick(); });
  assert.deepEqual(invalidated, ['ws-a']);
  assert.deepEqual(readCalls, ['ws-a']);
  assert.deepEqual(contextInvalidations, [['ws-a', { alreadyInvalidated: true }]]);
  assert.equal(state.readState.status, 'ready');
  assert.deepEqual(state.readState.views.map((view) => view.workspaceId), ['ws-a', 'ws-b']);

  // Outside Worktree mode, changing ws-a.path invalidates ws-a and its context without calling refresh.
  readCalls.length = 0;
  invalidated.length = 0;
  contextInvalidations.length = 0;
  mode = 'native';
  await React.act(async () => { root.render(React.createElement(Surface)); await tick(); });
  items = [
    { workspaceId: 'ws-a', path: '/env-a-3', title: 'A', sessionIds: ['s-a'], createdAt: '' },
    { workspaceId: 'ws-b', path: '/env-b-1', title: 'B', sessionIds: ['s-b'], createdAt: '' },
  ];
  await React.act(async () => { root.render(React.createElement(Surface)); await tick(); });
  assert.deepEqual(invalidated, ['ws-a']);
  assert.deepEqual(readCalls, []);
  assert.deepEqual(contextInvalidations, [['ws-a', { alreadyInvalidated: true }]]);
});

test('shared viewReader deduplicates workspace.path invalidations across context projection and surface refresh', async (t) => {
  const dom = new JSDOM('<div id="root"></div>');
  const before = {
    window: globalThis.window,
    document: globalThis.document,
    act: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(dom.window.document.getElementById('root'));

  const createObservable = (initial) => {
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
  };
  const createStore = (initial) => createObservable(initial);

  const sessions = createObservable({
    current: 's-a',
    byId: { 's-a': {}, 's-a-2': {}, 's-b': {} },
  });
  const wsA0 = { workspaceId: 'ws-a', path: '/env-a', title: 'A', sessionIds: ['s-a', 's-a-2'], createdAt: '' };
  const wsB0 = { workspaceId: 'ws-b', path: '/env-b-fixed', title: 'B', sessionIds: ['s-b'], createdAt: '' };
  const workspaces = createObservable({ phase: 'ready', items: [wsA0, wsB0] });
  const workspaceIds = ['ws-a', 'ws-b'];
  const workspaceIdsRef = { current: workspaceIds };
  const expandSnapshot = { collapsedWorkspaceIds: {} };
  const forkRecoverySnapshot = { revision: 0 };
  const sessionPresentations = {};

  const readCalls = [];
  const invalidateArgs = [];
  const pendingReads = [];
  let branchByPath = 'branch-env-a';
  const manager = {
    readWorkspaceNavigation: ({ workspaceId }) => {
      readCalls.push(workspaceId);
      const gate = deferred();
      pendingReads.push({ workspaceId, branch: workspaceId === 'ws-a' ? branchByPath : 'branch-b', ...gate });
      return gate.promise;
    },
  };
  const baseReader = readerModule.createWorktreeViewReader(manager);
  const viewReader = {
    ...baseReader,
    invalidate(workspaceId, options) {
      invalidateArgs.push([workspaceId, options?.changeId]);
      return baseReader.invalidate(workspaceId, options);
    },
  };
  const projection = createWorktreeContextProjection({
    sessions,
    workspaces,
    viewReader,
    storeFactory: createStore,
  });
  const props = {
    manager,
    viewReader,
    invalidateWorktreeContext: (workspaceId, options) => projection.invalidate(workspaceId, options),
  };
  const registrationState = {
    modalReadViewRef: { current: undefined },
    setModalReadError() {},
    setModalReadLoading() {},
    setWorktreeModalWorkspaceId() {},
    modalReadLoader: { current: { invalidate() {} } },
  };
  let mode = 'worktree';
  let state;
  function Surface() {
    const wsSnapshot = React.useSyncExternalStore(workspaces.subscribe, workspaces.getSnapshot);
    const source = {
      mode,
      workspaceIds,
      workspaceIdsRef,
      workspaces: wsSnapshot,
      expandSnapshot,
      forkRecoverySnapshot,
      sessionPresentations,
    };
    state = useSurfaceRefresh({ source, props, registrationState });
    return null;
  }

  const flushReads = async () => {
    while (pendingReads.length > 0) {
      const next = pendingReads.shift();
      next.resolve(snapshot(next.branch));
    }
    await tick();
    await tick();
  };

  t.after(async () => {
    await React.act(async () => root.unmount());
    projection.dispose();
    baseReader.dispose();
    dom.window.close();
    globalThis.window = before.window;
    globalThis.document = before.document;
    globalThis.IS_REACT_ACT_ENVIRONMENT = before.act;
  });

  await React.act(async () => {
    root.render(React.createElement(Surface));
    await tick();
  });
  await React.act(flushReads);
  await React.act(async () => {
    await projection.refresh();
    await tick();
  });
  assert.equal(state.readState.views.find((view) => view.workspaceId === 'ws-a').currentBranch, 'branch-env-a');
  assert.equal(projection.store.getSnapshot().value.label, 'branch-env-a');

  const verifySingleTransition = async (nextPath, expectedBranch, expectedMode) => {
    readCalls.length = 0;
    invalidateArgs.length = 0;
    branchByPath = expectedBranch;
    const nextWsA = { ...wsA0, ...(nextPath === undefined ? { path: undefined } : { path: nextPath }) };
    await React.act(async () => {
      workspaces.set({ phase: 'ready', items: [nextWsA, wsB0] });
      await tick();
    });
    assert.deepEqual(readCalls, ['ws-a'], `expected single RPC for ${String(nextPath)} in ${expectedMode} mode`);
    assert.equal(invalidateArgs.length, 2, 'both consumers observe the path change');
    assert.equal(invalidateArgs[0][0], 'ws-a');
    assert.equal(invalidateArgs[1][0], 'ws-a');
    assert.equal(typeof invalidateArgs[0][1], 'string');
    assert.equal(invalidateArgs[0][1], invalidateArgs[1][1], 'both consumers share one changeId');
    assert.equal(pendingReads.length, 1, 'exactly one in-flight RPC is created');
    await React.act(flushReads);
    assert.equal(projection.store.getSnapshot().value.label, expectedBranch);
    if (expectedMode === 'worktree') {
      assert.equal(state.readState.views.find((view) => view.workspaceId === 'ws-a').currentBranch, expectedBranch);
    }
    assert.equal(state.readState.views.find((view) => view.workspaceId === 'ws-b').currentBranch, 'branch-b');
  };

  // Worktree mode: /env-a -> /env-b, round-trip /env-b -> /env-a -> /env-b, string <-> undefined.
  await verifySingleTransition('/env-b', 'branch-env-b', 'worktree');
  await verifySingleTransition('/env-a', 'branch-env-a-again', 'worktree');
  await verifySingleTransition('/env-b', 'branch-env-b-again', 'worktree');
  await verifySingleTransition(undefined, 'branch-env-none', 'worktree');
  await verifySingleTransition('/env-c', 'branch-env-c', 'worktree');

  // Native mode: single RPC shared by both consumers on path changes and undefined <-> string.
  mode = 'native';
  await React.act(async () => {
    root.render(React.createElement(Surface));
    await tick();
  });
  await verifySingleTransition('/env-d', 'branch-env-d', 'native');
  await verifySingleTransition(undefined, 'branch-env-none-2', 'native');
  await verifySingleTransition('/env-e', 'branch-env-e', 'native');

  // Non-'pending' pending phases and session switch during pending must not invalidate viewReader.
  readCalls.length = 0;
  invalidateArgs.length = 0;
  const wsALoading = { ...wsA0, path: '/env-loading' };
  await React.act(async () => {
    workspaces.set({ phase: 'loading', items: [wsALoading, wsB0] });
    sessions.set({ current: 's-a-2', byId: { 's-a': {}, 's-a-2': {}, 's-b': {} } });
    await tick();
  });
  await React.act(flushReads);
  assert.deepEqual(invalidateArgs, []);
  assert.deepEqual(readCalls, []);

  // Settling ready('/env-loading') after loading('/env-loading') + s-a->s-a-2 still deduplicates to one invalidation and one Host read.
  readCalls.length = 0;
  invalidateArgs.length = 0;
  branchByPath = 'branch-env-loading';
  await React.act(async () => {
    workspaces.set({ phase: 'ready', items: [wsALoading, wsB0] });
    await tick();
  });
  assert.deepEqual(readCalls, ['ws-a']);
  assert.equal(invalidateArgs.length, 2, 'both consumers observe the settled path change');
  assert.equal(invalidateArgs[0][0], 'ws-a');
  assert.equal(invalidateArgs[1][0], 'ws-a');
  assert.equal(typeof invalidateArgs[0][1], 'string');
  assert.equal(invalidateArgs[0][1], invalidateArgs[1][1], 'both consumers share one changeId');
  assert.equal(pendingReads.length, 1, 'exactly one in-flight RPC is created');
  await React.act(flushReads);
  assert.equal(projection.store.getSnapshot().sessionId, 's-a-2');
  assert.equal(projection.store.getSnapshot().value.label, 'branch-env-loading');
  assert.equal(state.readState.views.find((view) => view.workspaceId === 'ws-b').currentBranch, 'branch-b');
});

test('shared viewReader detects unseen pending Workspace path changes on ready and skips unchanged ones', async (t) => {
  const dom = new JSDOM('<div id="root"></div>');
  const before = {
    window: globalThis.window,
    document: globalThis.document,
    act: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(dom.window.document.getElementById('root'));

  const createObservable = (initial) => {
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
  };

  const runScenario = async (readyPath) => {
    const sessions = createObservable({ current: 's1', byId: { s1: {} } });
    const workspaces = createObservable({ phase: 'pending', items: [] });
    const workspaceIdsRef = { current: [] };
    const expandSnapshot = { collapsedWorkspaceIds: {} };
    const forkRecoverySnapshot = { revision: 0 };
    const sessionPresentations = {};
    const readCalls = [];
    const invalidateArgs = [];
    const pendingReads = [];
    let currentBranch = 'branch-a';
    const manager = {
      readWorkspaceNavigation: ({ workspaceId }) => {
        readCalls.push(workspaceId);
        const gate = deferred();
        pendingReads.push({ workspaceId, branch: currentBranch, ...gate });
        return gate.promise;
      },
    };
    const baseReader = readerModule.createWorktreeViewReader(manager);
    const viewReader = {
      ...baseReader,
      invalidate(workspaceId, options) {
        invalidateArgs.push([workspaceId, options?.changeId]);
        return baseReader.invalidate(workspaceId, options);
      },
    };
    const projection = createWorktreeContextProjection({
      sessions,
      workspaces,
      viewReader,
      storeFactory: (initial) => createObservable(initial),
    });
    const props = {
      manager,
      viewReader,
      invalidateWorktreeContext: (workspaceId, options) => projection.invalidate(workspaceId, options),
    };
    const registrationState = {
      modalReadViewRef: { current: undefined },
      setModalReadError() {},
      setModalReadLoading() {},
      setWorktreeModalWorkspaceId() {},
      modalReadLoader: { current: { invalidate() {} } },
    };
    let state;
    function Surface() {
      const wsSnapshot = React.useSyncExternalStore(workspaces.subscribe, workspaces.getSnapshot);
      const workspaceIds = React.useMemo(
        () => wsSnapshot.items.map((item) => item.workspaceId),
        [wsSnapshot.items],
      );
      workspaceIdsRef.current = workspaceIds;
      const source = {
        mode: 'worktree',
        workspaceIds,
        workspaceIdsRef,
        workspaces: wsSnapshot,
        expandSnapshot,
        forkRecoverySnapshot,
        sessionPresentations,
      };
      state = useSurfaceRefresh({ source, props, registrationState });
      return null;
    }
    const flushReads = async () => {
      while (pendingReads.length > 0) {
        const next = pendingReads.shift();
        next.resolve(snapshot(next.branch));
      }
      await tick();
      await tick();
    };
    try {
      await React.act(async () => {
        root.render(React.createElement(Surface));
        await tick();
      });
      assert.deepEqual(invalidateArgs, []);
      assert.deepEqual(readCalls, []);

      // Unseen ws1 arrives and is cached during pending.
      await React.act(async () => {
        workspaces.set({
          phase: 'pending',
          items: [{ workspaceId: 'ws1', path: '/a', title: 'One', sessionIds: ['s1'], createdAt: '' }],
        });
        await tick();
      });
      await React.act(flushReads);
      assert.deepEqual(invalidateArgs, []);
      assert.deepEqual(readCalls, ['ws1']);
      assert.equal(projection.store.getSnapshot().value.label, 'branch-a');

      readCalls.length = 0;
      invalidateArgs.length = 0;
      currentBranch = readyPath === '/a' ? 'should-not-read' : 'branch-b';
      const readyWs1 = { workspaceId: 'ws1', path: readyPath, title: 'One', sessionIds: ['s1'], createdAt: '' };
      await React.act(async () => {
        workspaces.set({ phase: 'ready', items: [readyWs1] });
        await tick();
      });
      if (readyPath === '/a') {
        await React.act(flushReads);
        assert.deepEqual(invalidateArgs, []);
        assert.deepEqual(readCalls, []);
        assert.equal(projection.store.getSnapshot().value.label, 'branch-a');
        assert.equal(state.readState.views.find((view) => view.workspaceId === 'ws1').currentBranch, 'branch-a');
      } else {
        assert.deepEqual(readCalls, ['ws1']);
        assert.equal(invalidateArgs.length, 2, 'both consumers observe the pending-to-ready path change');
        assert.equal(invalidateArgs[0][0], 'ws1');
        assert.equal(invalidateArgs[1][0], 'ws1');
        assert.equal(typeof invalidateArgs[0][1], 'string');
        assert.equal(invalidateArgs[0][1], invalidateArgs[1][1], 'both consumers share one changeId');
        assert.equal(pendingReads.length, 1, 'exactly one in-flight Host read is created');
        await React.act(flushReads);
        assert.equal(projection.store.getSnapshot().value.label, 'branch-b');
        assert.equal(state.readState.views.find((view) => view.workspaceId === 'ws1').currentBranch, 'branch-b');
      }
    } finally {
      await React.act(async () => root.render(null));
      projection.dispose();
      baseReader.dispose();
    }
  };

  t.after(async () => {
    await React.act(async () => root.unmount());
    dom.window.close();
    globalThis.window = before.window;
    globalThis.document = before.document;
    globalThis.IS_REACT_ACT_ENVIRONMENT = before.act;
  });

  await runScenario('/b');
  await runScenario('/a');
});
