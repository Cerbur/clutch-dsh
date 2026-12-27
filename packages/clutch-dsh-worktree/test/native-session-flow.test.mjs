import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import { SessionId, SESSION_FORMAT_VERSION, checkSessionLog } from '@deepseek-ai/dsh-session';
import { Session, appendPluginRecord, pluginRecordOf } from '@deepseek-ai/dsh-session-store';
import { ArraySessionData } from '@deepseek-ai/dsh-session-data';
import { initializeForgeSession } from '../lib/host/forge-session.js';
import { createRequire } from 'node:module';
import process from 'node:process';
import { forgeRows, forgePlugins } from './fixtures/forge-inventory.mjs';
import { pathToFileURL } from 'node:url';
import { createWorktreeManager } from '../lib/manage/index.js';
import { assertSessionMatchesWorkspace, resolveWorktreeWorkspaceRecord } from '../lib/manage/manager-support.js';
import { readSessionHead } from '../lib/manage/manager-sessions.js';
import { WorktreeRemoteService } from '../lib/host/service.js';
import { authorize, defaultBase } from '../lib/tool/context.js';
import { canOpenNativeChanges } from '../lib/host/native-changes.js';
import { DshHostReadAdapter } from '../lib/host/dsh-read-adapter.js';
import { createWorktreeSessionCreation } from '../lib/host/session-creation.js';
import { FORGE_BUNDLE, registerForgeActivation } from '../lib/host/forge-activation.js';
import { createWorktreeToolSessionPort, createNativeWorktreeSessionDirectoryPort } from '../lib/tool/native-session.js';
import { toWorktreeViewError } from '../lib/client/view/worktree-view-errors.js';
import { shouldAnnounce } from '../lib/client/surface/notification-queue.js';
import { dispatchWorktreeSession } from '../lib/host/dispatch-session.js';
import { assertGeneratedPath, prepareWorktreePool } from '../lib/provider/generated-path.js';
import { createWorktreeSessionConnector, retryWorktreeSessionBinding } from '../lib/client/session/worktree-session.js';
import { WorkspaceShardedSidecarRepository } from '../lib/provider/sidecar/repository.js';
import { WorktreeProviderError } from '../lib/provider/types.js';
const { AbortController } = globalThis;

function createSession(id, events, header) {
  const data = new ArraySessionData(checkSessionLog(id, header, events, undefined, 'snapshot'));
  return Session.fromData(data, { mode: events.length ? 'restore' : 'create' });
}

async function forgeFixture(t, nested = false) {
  const f = await fixture(t, nested);
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  const session = createSession(SessionId('forge-new'), [], {
    id: SessionId('forge-new'), version: SESSION_FORMAT_VERSION, createdAt: 0,
    isSeeded: false, cwd: f.workspace,
  });
  const control = new AbortController();
  const maintenance = new AbortController();
  let cwd = f.workspace;
  const calls = [];
  const directories = {
    get: () => cwd,
    async set(_agent, value, signal) {
      signal.throwIfAborted();
      calls.push(['directory', value, records().length]);
      cwd = value;
      return cwd;
    },
  };
  const records = () => session.snapshotEvents().map(pluginRecordOf).filter(Boolean);
  const persistence = { async flush() { calls.push(['flush', records().length]); return true; } };
  ctx.provide('workingDirectory', directories);
  ctx.provide('sessions', persistence);
  const agent = { session, async runMaintenance(work) {
    calls.push(['maintenance', 'start']);
    try { await work(maintenance.signal); } finally { calls.push(['maintenance', 'end']); }
  } };
  const initialize = () => initializeForgeSession(ctx, agent, f.record, control.signal,
    async () => { calls.push(['bind', records().length]); });
  return { ...f, ctx, session, agent, control, maintenance, directories, persistence, calls, records, initialize };
}

for (const nested of [false, true]) test(`new native Forge Session persists real checkout facts before binding (nested=${nested})`, async (t) => {
  const f = await forgeFixture(t, nested);
  await f.initialize();
  assert.deepEqual(f.calls.map(c => c[0]), ['maintenance', 'directory', 'flush', 'bind', 'maintenance']);
  assert.equal(f.calls[1][2], 0);
  assert.equal(f.calls[2][1], 2);
  assert.equal(f.session.header.cwd, f.workspace);
  assert.deepEqual(f.records().map(r => r.data.action), ['request', 'created']);
  const fact = f.records()[1].data.worktree;
  assert.equal(fact.path, f.record.gitRootPath ?? f.record.absolutePath);
  assert.equal(fact.repositoryRoot, f.repo);
  assert.equal(fact.branch, f.record.branch);
  assert.equal(fact.baseCommit, f.record.baseCommit);
  assert.equal(fact.from, null);
  await assert.rejects(f.initialize, /new, unstarted Session/);
  assert.equal(f.records().length, 2);
});

for (const failure of ['abort-after-set', 'maintenance-abort-after-set', 'throw-after-set', 'flush-rejected', 'flush-false']) {
  test(`failed Forge initialization restores Workspace without binding: ${failure}`, async (t) => {
    const f = await forgeFixture(t);
    const originalSet = f.directories.set;
    f.directories.set = async (...args) => {
      const result = await originalSet(...args);
      if (args[1] === f.record.absolutePath) {
        if (failure === 'abort-after-set') f.control.abort();
        if (failure === 'maintenance-abort-after-set') f.maintenance.abort();
        if (failure === 'throw-after-set') throw new Error('committed directory failure');
      }
      return result;
    };
    let flushed = false;
    f.persistence.flush = async () => {
      if (flushed) return true;
      flushed = true;
      if (failure === 'flush-rejected') throw new Error('disk failure');
      return failure !== 'flush-false';
    };
    await assert.rejects(f.initialize);
    assert.equal(f.directories.get(), f.workspace);
    assert.equal(f.calls.some(c => c[0] === 'bind'), false);
    assert.equal(f.records().some(r => r.data.action === 'request'), failure.startsWith('flush'));
    assert.equal(f.session.header.cwd, f.workspace);
  });
}

test('Forge initialization rejects branch drift and never backfills existing records', async (t) => {
  const f = await forgeFixture(t);
  f.git('-C', f.record.absolutePath, 'switch', '--detach');
  await assert.rejects(f.initialize, /identity changed/);
  assert.equal(f.directories.get(), f.workspace);
  assert.deepEqual(f.records(), []);
  appendPluginRecord(f.session, 'plugin:client-ui-forge/worktree', { action: 'cancel' });
  const before = f.session.snapshotEvents();
  await assert.rejects(f.initialize, /new, unstarted Session/);
  assert.deepEqual(f.session.snapshotEvents(), before);

  for (const [recordType, payload] of [
    ['plugin:worktree/request', { action: 'cancel' }],
    ['plugin:worktree/created', {
      path: f.record.absolutePath,
      branch: f.record.branch,
      baseCommit: f.record.baseCommit,
      repositoryRoot: f.workspace,
    }],
    ['plugin:worktree/entered', {
      path: f.record.absolutePath,
      branch: f.record.branch,
      baseCommit: f.record.baseCommit,
      repositoryRoot: f.workspace,
    }],
  ]) {
    const native = await forgeFixture(t);
    appendPluginRecord(native.session, recordType, payload);
    const snapshot = native.session.snapshotEvents();
    await assert.rejects(native.initialize, /new, unstarted Session/);
    assert.deepEqual(native.session.snapshotEvents(), snapshot);
  }
});

for (const cancel of ['Stop', 'caller', 'manager unload']) test(`binding readiness releases maintenance on ${cancel} while inventory is stalled`, { timeout: 5000 }, async (t) => {
  const f = await forgeFixture(t);
  const bundle = { name: FORGE_BUNDLE, enabled: true, rows: forgeRows() };
  const reading = Promise.withResolvers();
  const stalled = Promise.withResolvers();
  const manager = { async listBundles() { return [bundle]; }, async listPlugins() { return forgePlugins(bundle.rows, true); } };
  const owner = await f.ctx.plugin(ctx => { ctx.provide('pluginManager', manager); });
  f.ctx.provide('forgePanel', {});
  f.ctx.provide('agents', { get: () => f.agent });
  f.ctx.provide('sessionController', { create: () => ({ sessionId: f.session.id }), resolveAgent: () => ({ agent: f.agent }) });
  let gate;
  await f.ctx.plugin(ctx => { gate = registerForgeActivation(ctx, f.home); });
  const port = createNativeWorktreeSessionDirectoryPort(f.ctx, gate);
  await port.create({ cwd: f.record.absolutePath, workspaceId: 'ws' });
  f.persistence.flush = async () => {
    manager.listBundles = () => { reading.resolve(); return stalled.promise; };
    return true;
  };
  const result = port.initializeWorktreeSession(f.session.id, f.record, f.control.signal, () => assert.fail('late bind'));
  const rejected = assert.rejects(result);
  await reading.promise;
  if (cancel === 'Stop') f.maintenance.abort();
  if (cancel === 'caller') f.control.abort();
  if (cancel === 'manager unload') await owner.dispose();
  await rejected;
  assert.deepEqual(f.calls.at(-1), ['maintenance', 'end']);
  stalled.resolve([bundle]);
});

test('sidebar retries confirmed pre-initialization failure after Forge reload without replaying a lost creation', async (t) => {
  const f = await forgeFixture(t);
  const bundle = { name: FORGE_BUNDLE, rows: forgeRows(), enabled: true };
  let live = true;
  f.ctx.provide('pluginManager', { listBundles: async () => [bundle], listPlugins: async () => forgePlugins(bundle.rows, live) });
  f.ctx.provide('forgePanel', {});
  f.ctx.provide('agents', { get: (id) => id === f.session.id ? f.agent : undefined });
  const ids = [];
  f.ctx.provide('sessionController', {
    create() {
      if (!ids.length) live = false;
      const sessionId = ids.length ? f.session.id : 'retained-local';
      ids.push(sessionId);
      f.actors.set(sessionId, { id: sessionId, header: { id: sessionId, cwd: f.workspace } });
      f.native.workspaceRegistry.get().sessionIds.push(sessionId);
      return { sessionId };
    },
    resolveAgent: async () => ({ agent: f.agent }),
  });
  let gate;
  await f.ctx.plugin(ctx => { gate = registerForgeActivation(ctx, f.home); });
  const manager = {
    listWorktrees: (input) => f.manager.listWorktrees(input),
    listBindings: (input) => f.manager.listBindings(input),
    bindSession(input, policy) {
      f.actors.get(input.sessionId).effectiveCwd = f.directories.get();
      return f.manager.bindSession(input, policy);
    },
  };
  const host = createWorktreeSessionCreation({ manager, sessions: createNativeWorktreeSessionDirectoryPort(f.ctx, gate), changed() {} });
  t.after(() => host.dispose());
  const requests = [];
  const opened = [];
  const connector = createWorktreeSessionConnector({
    manager, sessions: { getSnapshot: () => ({ phase: 'ready', ids,
      byId: Object.fromEntries(ids.map(id => [id, { blank: true, cwd: f.workspace }])) }) },
    archivedSessionIds: () => [], openSession: id => opened.push(id),
    async createBoundSession(input) {
      requests.push(input.requestId);
      const result = await host.create(input, f.control.signal);
      if (requests.length === 1) throw new Error('lost reply');
      return result;
    },
  });
  const input = { workspaceId: 'ws', worktreeId: f.record.worktreeId, cwd: f.record.absolutePath };
  await assert.rejects(connector.create(input), /lost reply/);
  await assert.rejects(connector.create(input), { code: 'WORKTREE_SESSION_ENTRY_NOT_STARTED', retryable: false });
  assert.equal(requests[1], requests[0]);
  assert.deepEqual(ids, ['retained-local']);
  assert.deepEqual(f.records(), []);
  live = true;
  assert.equal(await connector.create(input), f.session.id);
  assert.notEqual(requests[2], requests[0]);
  assert.deepEqual(opened, [f.session.id]);
  assert.equal((await f.dsh.getSession('retained-local')).cwd, f.workspace);
  assert.deepEqual((await manager.listBindings(input)).map(b => b.sessionId), [f.session.id]);
});

for (const failure of ['cancel after create', 'cancel during readiness', 'agent lookup', 'branch drift', 'directory entry']) {
  test(`browser retry distinguishes failure before and during Worktree entry: ${failure}`, async (t) => {
    const f = await forgeFixture(t);
    const input = { workspaceId: 'ws', worktreeId: f.record.worktreeId, requestId: 'staged-failure' };
    let creates = 0;
    f.ctx.provide('agents', { get: () => f.agent });
    f.ctx.provide('sessionController', {
      create() {
        creates++;
        if (failure === 'cancel after create') f.control.abort();
        return { sessionId: f.session.id };
      },
      resolveAgent: () => failure === 'agent lookup' ? { error: new Error('agent unavailable') } : { agent: f.agent },
    });
    const port = createNativeWorktreeSessionDirectoryPort(f.ctx, {
      ensureForCreation: async () => {},
      assertReady: async (signal) => {
        if (failure === 'cancel during readiness') f.control.abort();
        signal.throwIfAborted();
      },
    });
    if (failure === 'directory entry') f.directories.set = async () => { throw new Error('entry failed'); };
    const record = failure === 'branch drift' ? { ...f.record, branch: 'changed' } : f.record;
    const host = createWorktreeSessionCreation({ sessions: port,
      manager: { listWorktrees: async () => [record], bindSession: () => assert.fail('unexpected binding') }, changed() {} });
    t.after(() => host.dispose());
    const result = await host.create(input, f.control.signal);
    assert.equal(result.bound, false);
    assert.equal(result.retryCreation, failure === 'directory entry' ? undefined : true);
    assert.deepEqual(await host.create(input, new AbortController().signal), result);
    assert.equal(creates, 1);
  });
}

test('native Stop during a committed Forge binding preserves the Session but never dispatches input', async (t) => {
  const f = await forgeFixture(t);
  const actions = [];
  const sessions = { ...f.sessions, create: async () => {
    f.actors.set(f.session.id, { id: f.session.id, header: f.session.header });
    f.native.workspaceRegistry.get().sessionIds.push(f.session.id);
    return { sessionId: f.session.id };
  }, initializeWorktreeSession: (_id, record, signal, bind) => initializeForgeSession(f.ctx, f.agent, record, signal, bind),
  configureModel: async () => { actions.push('model'); }, prompt: async () => { actions.push('prompt'); } };
  const manager = { bindSession: async input => {
    f.actors.get(input.sessionId).effectiveCwd = f.directories.get();
    await f.manager.bindSession(input);
    f.maintenance.abort({ kind: 'user' });
  } };
  const result = await dispatchWorktreeSession({ record: f.record, manager, sessions, signal: f.control.signal,
    model: { provider: 'fixture', model: 'fixture' }, prompt: 'work', check() {} });
  assert.equal(result.status, 'prompt-failed');
  assert.match(result.error, /cancelled/u);
  assert.deepEqual((await f.manager.listBindings({ workspaceId: 'ws' })).map(b => b.sessionId), [result.sessionId]);
  assert.deepEqual(actions, []);
});

test('archiving during Forge persistence rejects new dispatch, not existing Session repair', async (t) => {
  const f = await forgeFixture(t);
  const input = { workspaceId: 'ws', worktreeId: f.record.worktreeId };
  await f.sessions.create({ workspaceId: 'ws' });
  f.actors.get('child').effectiveCwd = f.record.absolutePath;
  const existing = await f.manager.bindSession({ ...input, sessionId: 'child' });
  f.persistence.flush = async () => {
    const [target] = await f.manager.listWorktrees(input);
    await f.manager.removeWorktree({ ...input, mutationToken: target.mutationToken });
    return true;
  };
  const actions = [];
  const sessions = { create: async () => ({ sessionId: f.session.id }),
    initializeWorktreeSession: (_id, record, signal, bind) => initializeForgeSession(f.ctx, f.agent, record, signal, bind),
    configureModel: async () => { actions.push('model'); }, prompt: async () => { actions.push('prompt'); } };
  const result = await dispatchWorktreeSession({ record: f.record, manager: f.manager, sessions, signal: f.control.signal,
    model: { provider: 'fixture', model: 'fixture' }, prompt: 'work', check() {} });
  assert.equal(result.status, 'binding-failed');
  assert.equal(result.sessionId, f.session.id);
  assert.match(result.error, /archived Worktree/u);
  assert.deepEqual(actions, []);
  assert.deepEqual(await f.manager.bindSession({ ...input, sessionId: 'child' }), existing);
  assert.deepEqual(await f.manager.listBindings(input), [existing]);
});

test('native Forge facts survive Session replay without the creating port', async (t) => {
  const f = await forgeFixture(t);
  await f.initialize();
  const restored = createSession(f.session.id, f.session.snapshotEvents(), f.session.header);
  assert.deepEqual(restored.snapshotEvents().map(pluginRecordOf).filter(Boolean), f.records());
  assert.equal(restored.header.cwd, f.workspace);
});

test('a started Session cannot receive official Worktree records', async (t) => {
  const f = await forgeFixture(t);
  f.session.append('turn/start', {});
  const before = f.session.snapshotEvents();
  await assert.rejects(f.initialize, /new, unstarted Session/);
  assert.deepEqual(f.session.snapshotEvents(), before);
  assert.equal(f.directories.get(), f.workspace);
});

test('a mismatched execution directory cannot be recorded as another checkout', async (t) => {
  const f = await forgeFixture(t);
  const checkout = f.record.absolutePath;
  Object.assign(f.record, { gitRootPath: checkout, absolutePath: f.workspace });
  await assert.rejects(f.initialize, /no longer belongs/);
  assert.deepEqual(f.records(), []);
});

for (const legacy of ['workspace', 'home']) test(`new Sessions on the historical ${legacy} pool receive facts without moving the checkout`, async (t) => {
  const f = await forgeFixture(t);
  const pool = legacy === 'workspace'
    ? path.join(f.workspace, '.agents', 'clutch-worktrees')
    : path.join(f.home, 'clutch-dsh-worktree', 'worktree');
  await mkdir(pool, { recursive: true });
  const target = path.join(pool, f.record.worktreeId);
  f.git('worktree', 'move', f.record.absolutePath, target);
  Object.assign(f.record, { absolutePath: target });
  await f.initialize();
  assert.equal(f.records()[1].data.worktree.path, target);
  assert.equal(f.directories.get(), target);
});

async function fixture(t, nested = false) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'native-session-flow-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  const home = path.join(root, 'home');
  await mkdir(repo); await mkdir(home);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
  git('init', '-b', 'main');
  const workspace = nested ? path.join(repo, 'packages', 'app') : repo;
  await mkdir(workspace, { recursive: true });
  await writeFile(path.join(workspace, 'tracked.txt'), 'initial\n');
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'initial');
  const actors = new Map();
  const workspaceView = { id: 'ws', defaultEnvironmentId: 'env_ws', sessionIds: [] };
  const envRoots = new Map([['env_ws', workspace]]);
  const native = {
    workspaceRegistry: {
      get: () => workspaceView,
      list: () => [workspaceView],
      environments: { mainDirectory: (id) => envRoots.get(id) ?? '' },
    },
    sessions: { get: (id) => actors.get(id), list: () => [...actors.values()] },
    sessionPersistence: { list: async () => [] },
    workingDirectory: { get: (session) => session.effectiveCwd ?? session.header.cwd },
  };
  const dsh = new DshHostReadAdapter(native);
  const manager = createWorktreeManager({ dsh, dshHome: home });
  t.after(() => manager.close());
  const record = await manager.createWorktree({ workspaceId: 'ws', branch: 'main', newBranch: 'feature' });
  const calls = [];
  const sessions = {
    async create(input) {
      calls.push(['create', input]);
      const sessionId = 'child';
      actors.set(sessionId, { id: sessionId, header: { id: sessionId, cwd: workspace } });
      workspaceView.sessionIds.push(sessionId);
      return { sessionId };
    },
    async enterWorkingDirectory(id, cwd, signal) { signal.throwIfAborted(); calls.push(['enter', cwd]); actors.get(id).effectiveCwd = cwd; },
    async configureModel() { calls.push(['model']); },
    async prompt() { calls.push(['prompt']); return { accepted: true }; },
  };
  return { root, home, repo, workspace, git, dsh, native, actors, manager, record, sessions, calls };
}

for (const nested of [false, true]) test(`target Session reads preserve full projection from a Workspace cwd (nested: ${nested})`, async (t) => {
  const f = await fixture(t, nested);
  for (const detached of [false, true]) {
    if (detached) execFileSync('git', ['switch', '--detach'], { cwd: f.record.gitRootPath ?? f.record.absolutePath });
    const [full] = await f.manager.listWorktrees({ workspaceId: 'ws' });
    const state = await f.manager.readWorktreeSessionState({ workspaceId: 'ws', worktreeId: f.record.worktreeId });
    assert.deepEqual(state.target, full);
    assert.equal(state.target.health, detached ? 'branch-drift' : 'ready');
  }
});

test('mounted Cordis Host creates and binds a Workspace-owned Session with native directory reads', async (t) => {
  const f = await fixture(t);
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  for (const name of ['workspaceRegistry', 'sessions', 'sessionPersistence']) ctx.provide(name, f.native[name]);
  const agent = {
    session: createSession(SessionId('child'), [], { id: SessionId('child'), version: SESSION_FORMAT_VERSION, createdAt: 0, isSeeded: false, cwd: f.workspace }),
    runMaintenance: (work) => work(new AbortController().signal),
  };
  f.native.sessions.flush = async () => true;
  ctx.provide('profileContext', { dir: path.join(f.home, 'profiles', 'web') });
  ctx.provide('forgePanel', { ctx: { get: () => ({}) } });
  ctx.provide('pluginManager', {
    listBundles: async () => [{ name: '@deepseek-ai/dsh-experimental-forge-bundle', enabled: true, availability: 'installation', rows: forgeRows() }],
    listPlugins: async () => forgePlugins(forgeRows(), true),
  });
  ctx.provide('agents', { get: () => agent });
  ctx.provide('sessionController', {
    create: (input) => f.sessions.create(input),
    resolveAgent: async () => ({ agent }),
  });
  await ctx.plugin((directoryCtx) => directoryCtx.provide('workingDirectory', {
    get: f.native.workingDirectory.get,
    set: async (_agent, cwd, signal) => f.sessions.enterWorkingDirectory('child', cwd, signal),
  }));
  await ctx.plugin(WorktreeRemoteService, { dshHome: f.home });
  const service = ctx.get('worktreeManager');
  await f.sessions.create({ workspaceId: 'ws' });
  assert.deepEqual(await service.canReuseLocalSession({ workspaceId: 'ws', sessionId: 'child' }), { ok: true, value: true });
  f.actors.get('child').effectiveCwd = f.record.absolutePath;
  assert.deepEqual(await service.canReuseLocalSession({ workspaceId: 'ws', sessionId: 'child' }), { ok: true, value: false });
  assert.deepEqual(await service.canReuseLocalSession({ workspaceId: 'ws', sessionId: 'missing' }), { ok: true, value: false });
  assert.equal(service.ensureWorktreePermission, undefined);
  assert.equal(service.normalizeDetachedWorktreePermissions, undefined);
  const diffTarget = { workspaceId: 'ws', worktreeId: f.record.worktreeId, sessionId: 'child', expectedPath: f.record.absolutePath };
  assert.deepEqual(await service.canOpenNativeChanges(diffTarget), { ok: true, value: true });
  assert.deepEqual(await service.canOpenNativeChanges({ ...diffTarget, expectedPath: f.workspace }), { ok: true, value: false });
  assert.deepEqual(await service.canOpenNativeChanges({ ...diffTarget, sessionId: 'missing' }), { ok: true, value: false });
  assert.deepEqual(await service.canOpenNativeChanges({ ...diffTarget, workspaceId: 'other' }), { ok: true, value: false });
  f.actors.get('child').effectiveCwd = f.workspace;
  assert.deepEqual(await service.canOpenNativeChanges(diffTarget), { ok: true, value: false });
  assert.deepEqual(await service.canOpenNativeChanges({ ...diffTarget, worktreeId: 'main:ws', expectedPath: f.workspace }), { ok: true, value: true });
  f.actors.get('child').effectiveCwd = f.record.absolutePath;
  const result = await service.createWorktreeSession({ workspaceId: 'ws', worktreeId: f.record.worktreeId, requestId: 'mounted' }, new AbortController().signal);
  assert.equal(result.ok, true);
  const { state, ...created } = result.value;
  assert.deepEqual(created, { sessionId: 'child', bound: true });
  assert.deepEqual(state, await f.manager.readWorktreeSessionState({ workspaceId: 'ws', worktreeId: f.record.worktreeId }));
  assert.equal((await f.dsh.getSession('child')).cwd, f.record.absolutePath);
  assert.equal(f.actors.get('child').header.cwd, f.workspace);
  assert.deepEqual((await f.manager.listBindings({ workspaceId: 'ws' })).map((b) => b.sessionId), ['child']);
});

for (const nested of [false, true]) test(`native Changes validates physical cwd without requiring a message (nested=${nested})`, async (t) => {
  const f = await fixture(t, nested);
  await f.sessions.create({ workspaceId: 'ws' });
  f.actors.get('child').effectiveCwd = f.record.absolutePath;
  const input = { workspaceId: 'ws', worktreeId: f.record.worktreeId, sessionId: 'child', expectedPath: f.record.absolutePath };
  const before = await f.manager.listBindings({ workspaceId: 'ws' });
  assert.equal(await canOpenNativeChanges(f.manager, f.dsh, input), true);
  const alias = path.join(f.root, 'cwd-alias');
  await symlink(f.record.absolutePath, alias);
  f.actors.get('child').effectiveCwd = alias;
  assert.equal(await canOpenNativeChanges(f.manager, f.dsh, input), true);
  f.actors.get('child').effectiveCwd = f.workspace;
  assert.equal(await canOpenNativeChanges(f.manager, f.dsh, input), false);
  f.actors.get('child').effectiveCwd = path.join(f.root, 'missing');
  await assert.rejects(canOpenNativeChanges(f.manager, f.dsh, input), { code: 'ENOENT' });
  const file = path.join(f.root, 'not-a-directory');
  await writeFile(file, 'fixture');
  f.actors.get('child').effectiveCwd = file;
  assert.equal(await canOpenNativeChanges(f.manager, f.dsh, input), false);
  f.actors.get('child').effectiveCwd = f.record.absolutePath;
  const manager = { readWorktreeSessionState: async (request) => {
    const state = await f.manager.readWorktreeSessionState(request);
    f.actors.get('child').effectiveCwd = f.workspace;
    return state;
  } };
  assert.equal(await canOpenNativeChanges(manager, f.dsh, input), false, 'cwd changed during target probes');
  f.native.workingDirectory = undefined;
  assert.equal(await canOpenNativeChanges(f.manager, f.dsh, input), false, 'header cwd cannot authorize');
  assert.deepEqual(await f.manager.listBindings({ workspaceId: 'ws' }), before);
  assert.equal(f.calls.some(([kind]) => kind === 'prompt'), false);
  assert.equal(f.actors.get('child').header.cwd, f.workspace);
});

for (const nested of [false, true]) test(
  `Workspace-owned execution and cleanup preserve native policy (nested=${nested})`,
  async (t) => {
    const f = await fixture(t, nested);
    const signal = new AbortController().signal;
    const result = await dispatchWorktreeSession({ record: f.record, manager: f.manager, sessions: f.sessions,
      model: { provider: 'fixture', model: 'fixture' }, prompt: 'work', signal, check: () => signal.throwIfAborted() });
    assert.equal(result.status, 'dispatched');
    assert.deepEqual(f.calls.map(([kind]) => kind), ['create', 'enter', 'model', 'prompt']);
    const session = await f.dsh.getSession('child');
    assert.equal(session.workspaceId, 'ws');
    assert.equal(session.originalCwd, f.workspace);
    assert.equal(session.cwd, f.record.absolutePath);
    assert.equal(f.actors.get('child').header.cwd, f.workspace);
    assert.ok(f.record.absolutePath.startsWith(path.join(f.repo, '.agents', 'worktrees', 'clutch') + path.sep));
    assert.equal(f.git('status', '--porcelain'), '', 'pool contents are ignored without changing tracked files');
    assert.equal(await readFile(path.join(f.repo, '.agents', 'worktrees', 'clutch', '.gitignore'), 'utf8'), '*\n');
    assert.equal(await f.manager.readSessionHead({ workspaceId: 'ws', sessionId: 'child' }), f.record.baseCommit);
    await f.manager.updateWorktreeInstructions({ workspaceId: 'ws', worktreeId: f.record.worktreeId, instructions: 'Worktree guidance', expectedInstructions: '' });
    assert.equal(await f.manager.resolveSessionInstructions('child'), 'Worktree guidance');
    f.actors.get('child').effectiveCwd = f.workspace;
    assert.equal(await f.manager.resolveSessionInstructions('child'), '');
    await assert.rejects(f.manager.readSessionHead({ workspaceId: 'ws', sessionId: 'child' }), { code: 'SESSION_CWD_MISMATCH' });
    const lifecycle = async (name) => f.manager[name]({ workspaceId: 'ws', worktreeId: f.record.worktreeId,
      mutationToken: (await f.manager.listWorktrees({ workspaceId: 'ws' }))[0].mutationToken });
    await lifecycle('removeWorktree'); await lifecycle('cleanWorktree');
    assert.equal(f.actors.get('child').header.cwd, f.workspace);
  });

test('reusing an active binding revalidates native cwd and preserves the relation on mismatch', async (t) => {
  const f = await fixture(t);
  const signal = new AbortController().signal;
  const result = await dispatchWorktreeSession({ record: f.record, manager: f.manager, sessions: f.sessions,
    model: { provider: 'fixture', model: 'fixture' }, prompt: 'work', signal, check() {} });
  assert.equal(result.status, 'dispatched');
  const input = { workspaceId: 'ws', worktreeId: f.record.worktreeId, sessionId: 'child' };
  const before = await f.manager.listBindings({ workspaceId: 'ws' });
  assert.deepEqual(await f.manager.bindSession(input), before[0], 'valid retries remain idempotent');
  f.actors.get('child').effectiveCwd = f.workspace;
  await assert.rejects(f.manager.bindSession(input), { code: 'SESSION_CWD_MISMATCH' });
  assert.deepEqual(await f.manager.listBindings({ workspaceId: 'ws' }), before);
});

for (const failed of ['enter', 'bind']) test(`partial ${failed} failure preserves Session and never admits input`, async (t) => {
  const f = await fixture(t);
  const sessions = { ...f.sessions, ...(failed === 'enter' ? { enterWorkingDirectory: async () => { throw new Error('directory unavailable'); } } : {}) };
  const manager = failed === 'bind' ? { bindSession: async () => { throw new Error('Sidecar unavailable'); } } : f.manager;
  const signal = new AbortController().signal;
  const result = await dispatchWorktreeSession({ record: f.record, manager, sessions,
    model: { provider: 'fixture', model: 'fixture' }, prompt: 'work', signal, check() {} });
  assert.equal(result.status, 'binding-failed');
  assert.equal(result.sessionId, 'child');
  assert.ok(f.actors.has('child'));
  assert.equal(f.calls.some(([kind]) => kind === 'prompt' || kind === 'model'), false);
});

test('directory changes during model configuration stop input without deleting the Session', async (t) => {
  const f = await fixture(t);
  const signal = new AbortController().signal;
  const sessions = { ...f.sessions,
    configureModel: async () => { f.actors.get('child').effectiveCwd = f.workspace; },
    assertWorkingDirectory: async (id, cwd) => {
      if (f.actors.get(id).effectiveCwd !== cwd) throw new Error('directory changed');
    },
  };
  const result = await dispatchWorktreeSession({ record: f.record, manager: f.manager, sessions,
    model: { provider: 'fixture', model: 'fixture' }, prompt: 'work', signal, check() {} });
  assert.equal(result.status, 'prompt-failed');
  assert.equal(result.sessionId, 'child');
  assert.equal(f.calls.some(([kind]) => kind === 'prompt'), false);
});

test('an unbound native directory outside the Workspace cannot capture another checkout HEAD', async (t) => {
  const f = await fixture(t);
  f.actors.set('unbound', { id: 'unbound', header: { id: 'unbound', cwd: f.workspace }, effectiveCwd: f.home });
  f.native.workspaceRegistry.get().sessionIds.push('unbound');
  await assert.rejects(f.manager.readSessionHead({ workspaceId: 'ws', sessionId: 'unbound' }), { code: 'SESSION_CWD_MISMATCH' });
});

test('cold effective-directory observations are authoritative and always released', async () => {
  let disposed = 0;
  let value = '/repo/.agents/clutch-worktrees/wt';
  const native = {
    workspaceRegistry: {
      list: () => [{ id: 'ws', defaultEnvironmentId: 'env_ws', sessionIds: ['cold'] }],
      environments: { mainDirectory: () => '/repo' },
    },
    sessions: { get: () => undefined, list: () => [] },
    sessionPersistence: { list: async () => [{ id: 'cold', cwd: '/repo' }] },
    workingDirectory: { get: () => assert.fail('cold reads must not activate an Agent') },
    sessionQuery: { observeSession: async () => ({ projections: { values: { workingDirectory: value } }, [Symbol.dispose]() { disposed++; } }) },
  };
  const dsh = new DshHostReadAdapter(native);
  assert.deepEqual(await dsh.getSession('cold'), { sessionId: 'cold', workspaceId: 'ws', originalCwd: '/repo', cwd: value });
  assert.equal(disposed, 1);
  value = 123;
  await assert.rejects(dsh.getSession('cold'), /Invalid native working-directory/);
  assert.equal(disposed, 2);
  assert.deepEqual(await dsh.listSessions(), [{ sessionId: 'cold', workspaceId: 'ws', originalCwd: '/repo', cwd: '' }]);
  value = undefined;
  await assert.rejects(dsh.getSession('cold'), /Invalid native working-directory/);
});

test('native creation uses workspaceId exclusively and missing directory capability fails before creation', async (t) => {
  const ctx = new Context(); t.after(() => ctx.fiber.dispose());
  const calls = [];
  ctx.provide('agents', { get() {} });
  assert.equal(ctx.get('tools'), undefined);
  assert.equal(ctx.get('llm'), undefined);
  ctx.provide('sessionController', { create: async (input) => { calls.push(input); return { sessionId: 'child' }; } });
  const port = createNativeWorktreeSessionDirectoryPort(ctx);
  assert.throws(() => port.create({ workspaceId: 'ws', cwd: '/worktree' }), /workingDirectory/);
  assert.deepEqual(calls, []);
  ctx.provide('workingDirectory', { set() {} });
  assert.deepEqual(await port.create({ workspaceId: 'ws', cwd: '/worktree' }), { sessionId: 'child' });
  assert.deepEqual(calls, [{ workspaceId: 'ws' }]);
});

test('native capability preflight failure retries after service recovery with the same request', async (t) => {
  const ctx = new Context(); t.after(() => ctx.fiber.dispose());
  let creates = 0;
  const agent = { session: { id: 'child' } };
  ctx.provide('agents', { get: () => agent });
  ctx.provide('sessionController', {
    create: async () => { creates++; return { sessionId: 'child' }; },
    resolveAgent: async () => ({ agent }),
  });
  const creation = createWorktreeSessionCreation({
    manager: {
      listWorktrees: async () => [{ workspaceId: 'ws', worktreeId: 'wt', absolutePath: '/wt', status: 'active' }],
      bindSession: async () => {},
    },
    sessions: { ...createNativeWorktreeSessionDirectoryPort(ctx), initializeWorktreeSession: undefined }, changed() {},
  });
  t.after(() => creation.dispose());
  const input = { workspaceId: 'ws', worktreeId: 'wt', requestId: 'preflight' };
  const signal = new AbortController().signal;
  await assert.rejects(creation.create(input, signal), /workingDirectory/);
  assert.equal(creates, 0);
  ctx.provide('workingDirectory', { set: async () => '/wt' });
  assert.deepEqual(await creation.create(input, signal), { sessionId: 'child', bound: true });
  assert.equal(creates, 1);
});

for (const source of ['create', 'baseline-sync']) test(`${source} preserves a missing root discovered after Session creation`, async t => {
  const f = await fixture(t);
  const signal = new AbortController().signal;
  const sessions = { ...f.sessions, async enterWorkingDirectory(...args) {
    await f.sessions.enterWorkingDirectory(...args);
    await rename(f.workspace, path.join(f.root, 'moved'));
  } };
  if (source === 'baseline-sync') {
    const result = await dispatchWorktreeSession({ record: f.record, manager: f.manager, sessions,
      model: { provider: 'test', model: 'test' }, prompt: 'sync', signal, check() {} });
    assert.equal(result.status, 'binding-failed');
    assert.equal(result.sessionId, 'child');
    assert.equal(result.causeCode, 'WORKSPACE_ROOT_MISSING');
    assert.equal(result.rootPath, f.workspace);
  } else {
    const host = createWorktreeSessionCreation({ manager: f.manager, sessions, changed() {} });
    t.after(() => host.dispose());
    const connector = createWorktreeSessionConnector({
      manager: f.manager, sessions: { getSnapshot: () => ({ phase: 'ready', ids: [], byId: {} }) },
      archivedSessionIds: () => [], createBoundSession: request => host.create(request, signal),
      openSession: () => assert.fail('binding failed'),
    });
    t.after(() => connector.dispose());
    await assert.rejects(connector.create({ workspaceId: 'ws', worktreeId: f.record.worktreeId, cwd: f.record.absolutePath }), cause => {
      const error = toWorktreeViewError(cause);
      assert.equal(error.code, 'SESSION_BINDING_FAILED');
      assert.equal(error.details.sessionId, 'child');
      assert.equal(error.details.causeCode, 'WORKSPACE_ROOT_MISSING');
      assert.equal(error.details.rootPath, f.workspace);
      assert.equal(shouldAnnounce({ key: 'binding', text: '', error }), false);
      return true;
    });
  }
});

test('browser native creation coalesces identities, keeps partial Session and rejects changed targets', async (t) => {
  const f = await fixture(t);
  const creation = createWorktreeSessionCreation({ manager: f.manager, sessions: f.sessions, changed() {} });
  t.after(() => creation.dispose());
  const input = { workspaceId: 'ws', worktreeId: f.record.worktreeId, requestId: 'browser-1' };
  const signal = new AbortController().signal;
  const first = creation.create(input, signal);
  assert.equal(creation.create(input, signal), first);
  const { state, ...created } = await first;
  assert.deepEqual(created, { sessionId: 'child', bound: true });
  assert.deepEqual(state, await f.manager.readWorktreeSessionState(input));
  assert.equal(creation.create(input, signal), first);
  await assert.rejects(creation.create({ ...input, worktreeId: 'other' }, signal), { code: 'WORKTREE_STATE_CONFLICT' });
  assert.equal(f.calls.filter(([kind]) => kind === 'create').length, 1);
});

test('browser uncertain retries retain native creation identity and never request Full Access', async () => {
  const requests = [];
  const opened = [];
  const target = { workspaceId: 'ws', worktreeId: 'wt', absolutePath: '/repo/.agents/clutch-worktrees/wt', status: 'active', health: 'ready' };
  const connector = createWorktreeSessionConnector({
    manager: { listWorktrees: async () => [target], listBindings: async () => [], bindSession: () => assert.fail('Host owns binding') },
    sessions: { getSnapshot: () => ({ phase: 'ready', ids: [], byId: {} }) },
    archivedSessionIds: () => [],
    createSession: () => assert.fail('Native browser creation must not use cwd-header fallback'),
    createBoundSession: async (input) => {
      requests.push(input.requestId);
      if (requests.length === 1) throw new Error('transport result uncertain');
      return { sessionId: 'child', bound: true };
    },
    ensureSessionWorkspace: () => assert.fail('Do not project before a binding refresh'),
    permission: { ensureWorktreePermission: () => assert.fail('No special permission flow') },
    confirmFullAccess: () => assert.fail('No Full Access confirmation'),
    openSession: (id) => opened.push(id),
  });
  const input = { workspaceId: 'ws', worktreeId: 'wt', cwd: target.absolutePath };
  await assert.rejects(connector.create(input), /uncertain/);
  assert.equal(await connector.create(input), 'child');
  assert.equal(requests[0], requests[1]);
  assert.deepEqual(opened, ['child']);
  connector.dispose();
});

test('existing nested Git-root binding remains reusable without relaxing new binding checks', async (t) => {
  const f = await fixture(t, true);
  const actor = { id: 'legacy', header: { id: 'legacy', cwd: f.record.absolutePath } };
  f.actors.set('legacy', actor);
  const input = { workspaceId: 'ws', worktreeId: f.record.worktreeId, sessionId: 'legacy' };
  await f.manager.bindSession(input);
  actor.header.cwd = f.record.gitRootPath;
  const before = await f.manager.listBindings({ workspaceId: 'ws' });
  assert.deepEqual(await f.manager.bindSession(input), before[0]);
  assert.deepEqual(await f.manager.listBindings({ workspaceId: 'ws' }), before);
  f.actors.set('unbound-root', { id: 'unbound-root', header: { id: 'unbound-root', cwd: f.record.gitRootPath } });
  await assert.rejects(f.manager.bindSession({ ...input, sessionId: 'unbound-root' }), { code: 'SESSION_CWD_MISMATCH' });
  assert.equal(await f.manager.resolveRuntimeCwd(input), f.record.gitRootPath);
  assert.equal(await f.manager.readSessionHead(input), f.record.baseCommit);
  actor.effectiveCwd = f.repo;
  await assert.rejects(f.manager.bindSession(input), { code: 'SESSION_CWD_MISMATCH' });
});

test('legacy active binding supplies missing membership for runtime cwd and HEAD only', async (t) => {
  const f = await fixture(t);
  f.actors.set('legacy', { id: 'legacy', header: { id: 'legacy', cwd: f.record.absolutePath } });
  const input = { workspaceId: 'ws', sessionId: 'legacy' };
  await f.manager.bindSession({ ...input, worktreeId: f.record.worktreeId });
  assert.equal((await f.dsh.getSession('legacy')).workspaceId, undefined);
  assert.equal(await f.manager.resolveRuntimeCwd(input), f.record.absolutePath);
  assert.equal(await f.manager.readSessionHead(input), f.record.baseCommit);
  f.actors.get('legacy').effectiveCwd = f.workspace;
  await assert.rejects(f.manager.resolveRuntimeCwd(input), { code: 'SESSION_CWD_MISMATCH' });
  f.actors.get('legacy').effectiveCwd = f.record.absolutePath;
  const other = { id: 'other', defaultEnvironmentId: 'env_other', sessionIds: ['legacy'] };
  f.native.workspaceRegistry.list = () => [f.native.workspaceRegistry.get(), other];
  await assert.rejects(f.manager.resolveRuntimeCwd(input), { code: 'SESSION_CWD_MISMATCH' });
  await assert.rejects(f.manager.readSessionHead(input), { code: 'SESSION_CWD_MISMATCH' });
  await assert.rejects(f.manager.bindSession({ ...input, worktreeId: f.record.worktreeId }), { code: 'SESSION_CWD_MISMATCH' });
});

test('pre-creation read failure can retry the same request identity', async () => {
  let reads = 0;
  let creates = 0;
  const creation = createWorktreeSessionCreation({
    manager: {
      listWorktrees: async () => {
        if (++reads === 1) throw new Error('temporarily unavailable');
        return [{ workspaceId: 'ws', worktreeId: 'wt', absolutePath: '/wt', status: 'active' }];
      },
      bindSession: async () => {},
    },
    sessions: { create: async () => { creates++; return { sessionId: 'child' }; } },
    changed() {},
  });
  const input = { workspaceId: 'ws', worktreeId: 'wt', requestId: 'retry' };
  const signal = new AbortController().signal;
  await assert.rejects(creation.create(input, signal), /temporarily unavailable/);
  assert.deepEqual(await creation.create(input, signal), { sessionId: 'child', bound: true });
  assert.equal(reads, 2);
  assert.equal(creates, 1);
  creation.dispose();
});

test('uncertain native creation failure retains identity and never creates twice', async () => {
  let creates = 0;
  const creation = createWorktreeSessionCreation({
    manager: {
      listWorktrees: async () => [{ workspaceId: 'ws', worktreeId: 'wt', absolutePath: '/wt', status: 'active' }],
      bindSession: async () => {},
    },
    sessions: { create: async () => { creates++; throw new Error('native result unknown'); } },
    changed() {},
  });
  const input = { workspaceId: 'ws', worktreeId: 'wt', requestId: 'uncertain' };
  const signal = new AbortController().signal;
  const first = creation.create(input, signal);
  await assert.rejects(first, /native result unknown/);
  assert.equal(creation.create(input, signal), first);
  await assert.rejects(creation.create(input, signal), /native result unknown/);
  assert.equal(creates, 1);
  creation.dispose();
});

for (const recovery of ['open-bound', 'bind-existing', 'manual']) test(`successful ${recovery} recovery retires creation identity`, async () => {
  const target = { workspaceId: 'ws', worktreeId: 'wt', absolutePath: '/wt', status: 'active' };
  const requests = [];
  let bindings = [];
  let byId = {};
  const connector = createWorktreeSessionConnector({
    manager: {
      listWorktrees: async () => [target], listBindings: async () => bindings,
      bindSession: async () => { bindings = [{ workspaceId: 'ws', worktreeId: 'wt', sessionId: 'first', status: 'active' }]; },
    },
    sessions: { getSnapshot: () => ({ phase: 'ready', ids: Object.keys(byId), byId }) },
    archivedSessionIds: () => [], createSession: () => assert.fail('Host owns creation'),
    createBoundSession: async ({ requestId }) => {
      requests.push(requestId);
      if (requests.length === 1) {
        if (recovery === 'manual') return { sessionId: 'first', bound: false, error: 'bind failed' };
        throw new Error('response lost');
      }
      return { sessionId: requestId === requests[0] ? 'first' : 'second', bound: true };
    },
    ensureSessionWorkspace() {}, openSession() {},
  });
  const input = { workspaceId: 'ws', worktreeId: 'wt', cwd: '/wt' };
  await assert.rejects(connector.create(input), recovery === 'manual' ? /bind failed/ : /response lost/);
  byId = { first: { cwd: '/wt', blank: true } };
  if (recovery === 'open-bound') bindings = [{ workspaceId: 'ws', worktreeId: 'wt', sessionId: 'first', status: 'active' }];
  if (recovery === 'manual') {
    await retryWorktreeSessionBinding({
      manager: { bindSession: async () => { bindings = [{ ...input, sessionId: 'first', status: 'active' }]; } },
      pending: { ...input, sessionId: 'first' }, archived: false,
      ensureSessionWorkspace() {}, openSession() {},
    });
  } else assert.equal(await connector.create(input), 'first');
  byId.first.blank = false;
  assert.equal(await connector.create(input), 'second');
  assert.notEqual(requests[0], requests[1]);
  connector.dispose();
});

test('historical subdirectory checkout supplies instructions to newly bound native Sessions', async (t) => {
  const f = await fixture(t, true);
  const sidecar = new WorkspaceShardedSidecarRepository({ dshHome: f.home });
  const shard = sidecar.getShardPath('ws');
  const snapshot = JSON.parse(await readFile(shard, 'utf8'));
  const record = snapshot.worktrees[0];
  record.absolutePath = f.record.gitRootPath;
  delete record.gitRootPath;
  record.instructions = 'historical guidance';
  await writeFile(shard, JSON.stringify(snapshot));
  await f.sessions.create({ workspaceId: 'ws' });
  f.actors.get('child').effectiveCwd = f.record.absolutePath;
  await f.manager.bindSession({ workspaceId: 'ws', worktreeId: f.record.worktreeId, sessionId: 'child' });
  assert.equal(await f.manager.resolveSessionInstructions('child'), 'historical guidance');
  f.actors.get('child').effectiveCwd = f.workspace;
  assert.equal(await f.manager.resolveSessionInstructions('child'), '');
});

for (const kind of ['root', 'nested', 'historical']) test(`native return to Project ignores missing bound checkout instructions: ${kind}`, async (t) => {
  const f = await fixture(t, kind !== 'root');
  const sidecar = new WorkspaceShardedSidecarRepository({ dshHome: f.home });
  const shard = sidecar.getShardPath('ws');
  if (kind === 'historical') {
    const snapshot = JSON.parse(await readFile(shard, 'utf8'));
    snapshot.worktrees[0].absolutePath = f.record.gitRootPath;
    delete snapshot.worktrees[0].gitRootPath;
    await writeFile(shard, JSON.stringify(snapshot));
  }
  await f.sessions.create({ workspaceId: 'ws' });
  f.actors.get('child').effectiveCwd = f.record.absolutePath;
  await f.manager.bindSession({ workspaceId: 'ws', worktreeId: f.record.worktreeId, sessionId: 'child' });
  await f.manager.updateWorktreeInstructions({ workspaceId: 'ws', worktreeId: f.record.worktreeId,
    instructions: 'Only in this checkout', expectedInstructions: '' });
  assert.equal(await f.manager.resolveSessionInstructions('child'), 'Only in this checkout');
  const saved = await readFile(shard, 'utf8');
  const checkout = f.record.gitRootPath ?? f.record.absolutePath;
  await rename(checkout, checkout + '-retained');
  // The official Continue in Project action owns the cwd transition.
  f.actors.get('child').effectiveCwd = f.repo;
  assert.equal(await f.manager.resolveSessionInstructions('child'), '');
  assert.equal(await readFile(shard, 'utf8'), saved, 'instruction reads do not migrate old records or detach bindings');
  assert.equal(f.actors.get('child').header.cwd, f.workspace);
});

for (const failure of [
  Object.assign(new Error('permission denied'), { code: 'EACCES' }),
  new WorktreeProviderError('GIT_OPERATION_FAILED', 'Git failed', {}),
  Object.assign(new Error('untrusted error code'), { code: 'WORKTREE_NOT_FOUND' }),
]) test(`instruction fallback preserves uncertain failures: ${failure.message}`, async (t) => {
  const f = await fixture(t);
  await f.sessions.create({ workspaceId: 'ws' });
  f.actors.get('child').effectiveCwd = f.record.absolutePath;
  await f.manager.bindSession({ workspaceId: 'ws', worktreeId: f.record.worktreeId, sessionId: 'child' });
  f.actors.get('child').effectiveCwd = f.workspace;
  const manager = createWorktreeManager({ dsh: f.dsh, dshHome: f.home,
    git: { async resolveRepositoryRoot() { throw failure; } } });
  t.after(() => manager.close());
  await assert.rejects(manager.resolveSessionInstructions('child'), error => error === failure);
});

test('a Clutch-created Forge pool ignores sibling checkouts and preserves existing pool rules', async (t) => {
  const f = await fixture(t);
  const shared = path.join(f.repo, '.agents', 'worktrees');
  f.git('worktree', 'add', '--detach', path.join(shared, 'official-test'));
  assert.equal(f.git('status', '--porcelain'), '');
  for (const rules of [undefined, 'custom\n']) {
    const root = await mkdtemp(path.join(f.root, 'existing-'));
    const existing = path.join(root, '.agents', 'worktrees');
    await mkdir(existing, { recursive: true });
    const ignore = path.join(existing, '.gitignore');
    if (rules) await writeFile(ignore, rules);
    await prepareWorktreePool(f.home, root, path.join(existing, 'clutch', 'wt_new'));
    if (rules) assert.equal(await readFile(ignore, 'utf8'), rules);
    else await assert.rejects(readFile(ignore), { code: 'ENOENT' });
  }
});

test('contained pools reject replaced ancestors and never overwrite an existing ignore file', async (t) => {
  const f = await fixture(t);
  const pool = path.join(f.repo, '.agents', 'worktrees', 'clutch');
  await writeFile(path.join(pool, '.gitignore'), 'user data\n');
  await assert.rejects(prepareWorktreePool(f.home, f.workspace, path.join(pool, 'new')), { code: 'WORKTREE_STATE_CONFLICT' });
  assert.equal(await readFile(path.join(pool, '.gitignore'), 'utf8'), 'user data\n');
  const replacement = path.join(f.root, 'replacement'); await mkdir(replacement);
  const alias = path.join(f.workspace, '.agents', 'other'); await symlink(replacement, alias, 'dir');
  await assert.rejects(assertGeneratedPath(f.home, f.workspace, path.join(alias, 'wt')), { code: 'WORKTREE_IDENTITY_CHANGED' });
});

test('deployed native directory service preserves sandbox mode and scopes the native root to the committed directory before input', async (t) => {
  const source = process.env.DSH_NATIVE_SOURCE;
  if (!source) return t.skip('Set DSH_NATIVE_SOURCE to verify the deployed native directory service.');
  const installed = createRequire(path.join(source, 'packages/experimental/worktree/package.json'));
  const load = (name) => import(pathToFileURL(installed.resolve(name)).href);
  const [{ Context: NativeContext }, { default: Projections }, { default: Prompt },
    { default: LocalFs }, { default: WorkingDirectory }, { default: SandboxPolicy },
    { SessionId, SESSION_FORMAT_VERSION, checkSessionLog }, { Session }, { ArraySessionData }] = await Promise.all([
    load('@deepseek-ai/cordis'), load('@deepseek-ai/dsh-session-projection'), load('@deepseek-ai/dsh-system-prompt'),
    load('@deepseek-ai/dsh-fs-local'), load('@deepseek-ai/dsh-working-directory'), load('@deepseek-ai/dsh-sandbox-policy'),
    load('@deepseek-ai/dsh-session'), load('@deepseek-ai/dsh-session-store'),
    import(pathToFileURL(createRequire(installed.resolve('@deepseek-ai/dsh-session-store')).resolve('@deepseek-ai/dsh-session-data')).href),
  ]);
  const f = await fixture(t);
  const ctx = new NativeContext(); t.after(() => ctx.fiber.dispose());
  await ctx.plugin((await load('@deepseek-ai/dsh-session-data-persisted')).default);
  await ctx.plugin(Projections); await ctx.plugin(Prompt);
  await ctx.plugin(LocalFs, { cwd: f.workspace });
  await ctx.plugin(SandboxPolicy, { mode: 'workspace-write', workspaceRoot: f.workspace });
  await ctx.plugin(WorkingDirectory);
  const id = SessionId('native');
  const session = Session.fromData(new ArraySessionData(checkSessionLog(id, { version: SESSION_FORMAT_VERSION, id, createdAt: 0, isSeeded: false, cwd: f.workspace }, [], undefined, 'snapshot')), { mode: 'create' });
  const notices = [];
  const agent = { session, ctx, inject: (message) => notices.push(message) };
  ctx.provide('agents', { get: (sessionId) => sessionId === id ? agent : undefined });
  ctx.provide('sessionQuery', {}); ctx.provide('llm', {});
  ctx.provide('sessionController', { resolveAgent: async () => ({ agent }) });
  const port = createWorktreeToolSessionPort(ctx);
  const before = ctx.sandboxPolicy.resolve({ session });
  await port.enterWorkingDirectory(id, f.record.absolutePath, new AbortController().signal);
  assert.equal(ctx.workingDirectory.get(session), f.record.absolutePath);
  assert.equal(session.header.cwd, f.workspace);
  assert.equal(before.workspaceRoot, f.workspace);
  assert.equal(before.mode, 'workspace-write');
  assert.deepEqual(ctx.sandboxPolicy.resolve({ session }), { ...before, workspaceRoot: f.record.absolutePath });
  assert.equal(notices.length, 1);
  assert.deepEqual(session.snapshotEvents().filter((event) => event.type === 'workspace-root/change')
    .map((event) => event.data.cwd), [f.record.absolutePath]);
  assert.equal(session.snapshotEvents().some((event) => event.type === 'sandbox/mode' || event.type === 'approval/policy'), false);
  const aborted = new AbortController(); aborted.abort();
  await assert.rejects(port.enterWorkingDirectory(id, f.workspace, aborted.signal));
  assert.equal(ctx.workingDirectory.get(session), f.record.absolutePath);
});

test('unresolvable Workspace rootPath fails closed across instructions, reuse, settings, and tool checks', async (t) => {
  const f = await fixture(t);
  const sidecar = new WorkspaceShardedSidecarRepository({ dshHome: f.home });
  const workspaceConfigs = [
    { id: 'ws-no-env', sessionIds: [] },
    { id: 'ws-throwing-env', defaultEnvironmentId: 'env-missing', sessionIds: [] },
  ];
  const sessionEntries = new Map();
  const baseAdapter = new DshHostReadAdapter({
    workspaceRegistry: {
      get: (id) => workspaceConfigs.find((item) => item.id === id),
      list: () => workspaceConfigs,
      environments: {
        mainDirectory(id) {
          throw new Error(`Unknown environment: ${id}`);
        },
      },
    },
    sessions: {
      get: (id) => sessionEntries.get(id),
      list: () => [...sessionEntries.values()],
    },
    sessionPersistence: { list: async () => [] },
  });
  let resolveRepositoryRootCalls = 0;
  let samePhysicalPathCalls = 0;
  const git = {
    async resolveRepositoryRoot() {
      resolveRepositoryRootCalls += 1;
      throw new Error('must not invoke git with empty rootPath');
    },
  };
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  ctx.provide('workspaceRegistry', {
    get: (id) => workspaceConfigs.find((item) => item.id === id),
    list: () => workspaceConfigs,
    environments: {
      mainDirectory(id) {
        throw new Error(`Unknown environment: ${id}`);
      },
    },
  });
  ctx.provide('sessions', {
    get: (id) => sessionEntries.get(id),
    list: () => [...sessionEntries.values()],
  });
  ctx.provide('sessionPersistence', { list: async () => [] });
  await ctx.plugin(WorktreeRemoteService, { dshHome: f.home });
  const service = ctx.get('worktreeManager');
  const manager = createWorktreeManager({ dsh: baseAdapter, dshHome: f.home, git });
  t.after(() => manager.close());

  for (const workspaceId of ['ws-no-env', 'ws-throwing-env']) {
    const resolved = await baseAdapter.getWorkspace(workspaceId);
    assert.deepEqual(resolved, { workspaceId, rootPath: '' });
    await sidecar.mutate(workspaceId, (snapshot) => ({
      result: undefined,
      snapshot: {
        ...snapshot,
        mainInstructions: 'must not leak main guidance',
        worktrees: [{
          worktreeId: 'wt-legacy',
          workspaceId,
          absolutePath: f.record.absolutePath,
          branch: f.record.branch,
          source: 'external',
          status: 'active',
          instructions: 'must not match empty rootPath',
        }],
        bindings: [{
          workspaceId,
          worktreeId: 'wt-legacy',
          sessionId: `${workspaceId}-bound-empty`,
          status: 'active',
        }, {
          workspaceId,
          worktreeId: 'wt-legacy',
          sessionId: `${workspaceId}-bound-cwd`,
          status: 'active',
        }],
      },
    }));

    const workspaceRecord = {
      worktreeId: 'wt-legacy',
      workspaceId,
      absolutePath: f.record.absolutePath,
      branch: f.record.branch,
      source: 'external',
      status: 'active',
    };
    await assert.rejects(
      resolveWorktreeWorkspaceRecord({ dsh: baseAdapter, dshHome: f.home, git }, resolved, workspaceRecord),
      { code: 'WORKSPACE_NOT_FOUND' },
    );

    const settingsScope = { kind: 'local', workspaceId };
    await assert.rejects(service.getToolSettings({ scope: settingsScope }), /Workspace is unavailable/);
    await assert.rejects(
      service.updateToolSettings({
        scope: settingsScope,
        selection: { enabled: false, tools: [] },
        expected: { enabled: false, tools: [] },
      }),
      /Workspace is unavailable/,
    );

    for (const [label, cwd] of [['empty', ''], ['cwd', process.cwd()]]) {
      const unboundWithOriginal = `${workspaceId}-unbound-${label}`;
      const unboundWithoutOriginal = `${workspaceId}-no-orig-${label}`;
      const boundId = `${workspaceId}-bound-${label}`;
      sessionEntries.set(unboundWithOriginal, {
        id: unboundWithOriginal,
        header: { id: unboundWithOriginal, cwd },
      });
      sessionEntries.set(unboundWithoutOriginal, {
        id: unboundWithoutOriginal,
        header: { id: unboundWithoutOriginal, cwd },
      });
      sessionEntries.set(boundId, {
        id: boundId,
        header: { id: boundId, cwd },
      });
      const entry = workspaceConfigs.find((item) => item.id === workspaceId);
      entry.sessionIds = [unboundWithOriginal, unboundWithoutOriginal, boundId];

      // Override getSession to cover both originalCwd defined and undefined.
      const dsh = {
        getWorkspace: (id) => baseAdapter.getWorkspace(id),
        listWorkspaces: () => baseAdapter.listWorkspaces(),
        getSession: async (sessionId) => {
          if (sessionId === unboundWithoutOriginal) {
            return { sessionId, workspaceId, cwd };
          }
          return { sessionId, workspaceId, cwd, originalCwd: cwd };
        },
        listSessions: () => baseAdapter.listSessions(),
      };
      const scopedManager = createWorktreeManager({ dsh, dshHome: f.home, git });
      try {
        assert.equal(await scopedManager.resolveSessionInstructions(unboundWithOriginal), '');
        assert.equal(await scopedManager.resolveSessionInstructions(unboundWithoutOriginal), '');
        assert.equal(await scopedManager.resolveSessionInstructions(boundId), '');
      } finally {
        await scopedManager.close();
      }

      // Service canReuseLocalSession fails closed both through manager.listBindings and directly.
      const realReuse = await service.canReuseLocalSession({ workspaceId, sessionId: unboundWithOriginal });
      assert.equal(realReuse.ok, false);
      assert.equal(realReuse.error.code, 'WORKSPACE_NOT_FOUND');
      assert.deepEqual(
        await WorktreeRemoteService.prototype.canReuseLocalSession.call(
          { dsh, manager: { listBindings: async () => [] } },
          { workspaceId, sessionId: unboundWithOriginal },
        ),
        { ok: true, value: false },
      );

      // Tool authorize and defaultBase must fail closed without calling samePhysicalPath.
      const toolOptions = {
        dsh,
        manager: {
          listBindings: async () => [],
          listWorktrees: async () => [],
          listBranches: async () => [{ name: 'main', isCurrent: true }],
          readSessionHead: async () => 'deadbeef',
          resolveRuntimeCwd: async () => cwd,
        },
        samePhysicalPath: async () => {
          samePhysicalPathCalls += 1;
          return true;
        },
      };
      await assert.rejects(
        authorize(unboundWithOriginal, workspaceId, toolOptions),
        /Session cwd does not match the Workspace root/,
      );
      await assert.rejects(
        defaultBase(unboundWithOriginal, workspaceId, toolOptions),
        /Calling Session is not in the Workspace root/,
      );
    }
  }
  assert.equal(resolveRepositoryRootCalls, 0);
  assert.equal(samePhysicalPathCalls, 0);
});

test('assertSessionMatchesWorkspace and readSessionHead fail closed on non-absolute paths', async (t) => {
  const f = await fixture(t);
  const workspace = { workspaceId: 'ws', rootPath: f.workspace };
  const relativeWorkspace = { workspaceId: 'ws', rootPath: './repo' };
  const validSession = {
    sessionId: 's1',
    workspaceId: 'ws',
    cwd: f.record.absolutePath,
    originalCwd: f.workspace,
  };

  for (const [label, session, targetWorkspace] of [
    ['empty originalCwd', { ...validSession, originalCwd: '' }, workspace],
    ['relative originalCwd', { ...validSession, originalCwd: './sub' }, workspace],
    ['relative workspace rootPath', { ...validSession, originalCwd: '/unrelated/root' }, relativeWorkspace],
    ['relative session cwd', { ...validSession, cwd: './wt' }, workspace],
  ]) {
    await assert.rejects(
      assertSessionMatchesWorkspace(session, targetWorkspace, f.record),
      { code: 'SESSION_CWD_MISMATCH' },
      label,
    );
  }

  let resolveCommitCalls = 0;
  for (const badCwd of ['', './wt']) {
    const context = {
      dsh: {
        getWorkspace: async () => workspace,
        getSession: async () => ({ sessionId: 's1', workspaceId: 'ws', cwd: badCwd, originalCwd: f.workspace }),
      },
      sidecar: { read: async () => ({ worktrees: [], bindings: [] }) },
      git: { resolveCommit: async () => { resolveCommitCalls += 1; return 'deadbeef'; } },
    };
    await assert.rejects(
      readSessionHead(context, { workspaceId: 'ws', sessionId: 's1' }),
      { code: 'SESSION_CWD_MISMATCH' },
      `readSessionHead rejects ${JSON.stringify(badCwd)}`,
    );
  }
  assert.equal(resolveCommitCalls, 0);
});
