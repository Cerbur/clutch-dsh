import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createRequire, registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { createBaselineSync } from '../lib/host/baseline-sync.js';
import { mountAgentTools } from '../lib/host/agent-tools.js';
import { createNativeTaskSessionPort } from '../lib/host/native-session.js';
import { createWorktreeToolSessionPort } from '../lib/tool/index.js';

const deployment = { provider: 'fixture', model: 'default' };
const worker = { provider: 'fixture', model: 'worker', reasoningEffort: 'high' };

async function graph(t, root) {
  const installed = createRequire(path.join(root, 'packages/api/session-controller/package.json'));
  const loop = createRequire(path.join(root, 'packages/core/agent-loop/package.json'));
  // Match DSH's linked-plugin resolution: the Session and its record helpers
  // must use the same native Store instance (including private class fields).
  const peer = registerHooks({ resolve(name, context, next) {
    if (name === '@deepseek-ai/dsh-session-store' && context.parentURL?.endsWith('/lib/host/forge-session.js'))
      return next(pathToFileURL(loop.resolve(name)).href, context);
    return next(name, context);
  } });
  t.after(() => peer.deregister());
  const load = (name) => import(pathToFileURL(loop.resolve('@deepseek-ai/dsh-' + name)).href);
  const host = (name) => import(pathToFileURL(installed.resolve('@deepseek-ai/dsh-' + name)).href);
  const api = (name) => import(pathToFileURL(path.join(root, 'packages/api', name, 'lib/index.js')).href);
  const { Context } = await import(pathToFileURL(installed.resolve('@deepseek-ai/cordis')).href);
  const { SessionController } = await api('session-controller');
  const { ModelController } = await api('settings-controller');
  const { LlmAdapter } = await load('llm');
  const { ToolStep } = await load('tools/pipeline');
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'native-model-dispatch-')));
  const ctx = new Context();
  t.after(async () => {
    await ctx.fiber.dispose();
    await rm(dir, { recursive: true, force: true });
  });
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd: dir, timeout: 10000, maxBuffer: 65536,
  });
  git('init', '-b', 'main', 'repo');
  git('-C', 'repo', '-c', 'user.name=Fixture', '-c', 'user.email=t@example.invalid', 'commit', '--allow-empty', '-m', 'initial');
  const checkout = path.join(dir, 'checkout');
  git('-C', 'repo', 'worktree', 'add', '-q', '-b', 'task', checkout);
  for (const name of ['llm', 'session-store', 'session-data-persisted', 'session-projection', 'system-prompt', 'tools', 'agent'])
    await ctx.plugin((await load(name)).default);
  await ctx.plugin(await load('tool-registry-native'));
  await ctx.plugin((await load('agent-loop')).default, {});
  await ctx.plugin(await host('session-persistence-jsonl'), { root: path.join(dir, 'sessions'), compression: 'none' });
  await ctx.plugin((await host('session-title')).default, { fallbackMaxWords: 6, fallbackMaxBytes: 64, maxTitleBytes: 512 });
  for (const name of ['session-query', 'typert-registry', 'api-remote-access'])
    await ctx.plugin((await host(name)).default, {});
  const requests = [];
  class Adapter extends LlmAdapter {
    providerInfo(id) { return { id, name: id }; }
    async listModels(provider) {
      if (provider === 'offline') throw new Error('provider disconnected');
      return [{ provider, id: 'default', name: 'Default' },
        { provider, id: 'worker', name: 'Worker', badge: { text: 'featured', tone: 'info' } }];
    }
    async resolveModel(provider, id) {
      return { provider, id, name: id, ...(id === 'worker' ? {
        reasoning: { efforts: [{ id: 'high', name: 'High' }], defaultEffort: 'high' },
      } : {}) };
    }
    async *stream(request) {
      requests.push(request);
      yield { type: 'finish', reason: { kind: 'stop' } };
    }
  }
  ctx.llm.registerAdapter(['fixture', 'offline'], new Adapter());
  let defaultModel = deployment;
  ctx.provide('agentDefaultModel', {
    currentSelection: () => defaultModel, saveSelection: () => assert.fail('cannot change deployment default'),
  });
  const workspace = { id: 'ws', defaultEnvironmentId: 'env_ws', path: path.join(dir, 'repo'), sessionIds: [],
    async attachSession(id) { this.sessionIds.push(id); } };
  ctx.provide('workspaceRegistry', {
    get: () => workspace,
    list: () => [workspace],
    environments: { mainDirectory: () => path.join(dir, 'repo') },
    archivedSessionIds: [],
  });
  const worktrees = createRequire(path.join(root, 'packages/experimental/worktree/package.json'));
  const fs = await import(pathToFileURL(worktrees.resolve('@deepseek-ai/dsh-fs-local')).href);
  await ctx.plugin(fs.default, { cwd: workspace.path });
  await ctx.plugin((await host('working-directory')).default);
  ctx.provide('typertGateway', { getPendingRemoteEvents: () => [] });
  ctx.provide('attachments', {
    imageLimits: { maxImageBytes: 1024, maxImagesPerMessage: 1, maxMessageImageBytes: 1024,
      maxImagePixels: 1024, maxImageDimension: 32, mediaTypes: ['image/png'] },
    admitPromptContent: async (content) => content,
  });
  ctx.provide('fileUploads', {
    registerAgentResolver: () => () => {}, bindPrompt: () => ({ commit() {}, [Symbol.dispose]() {} }),
  });
  await ctx.plugin(SessionController, {});
  assert.ok(ctx.sessionController instanceof SessionController);
  assert.equal(ctx.sessionController.modelCatalog, undefined);
  const { sessionId } = await ctx.sessionController.create({ workspaceId: 'ws' });
  const parent = ctx.agents.get(sessionId);
  const record = { workspaceId: 'ws', worktreeId: 'wt', absolutePath: checkout,
    branch: 'task', baseBranch: 'main', status: 'active', health: 'ready' };
  const bindings = [];
  const manager = {
    listWorktrees: async () => [record], listBindings: async () => bindings.slice(),
    bindSession: async (input) => { bindings.push({ ...input, status: 'active' }); return bindings.at(-1); },
    listBranches: async () => [{ name: 'main', kind: 'local' }],
    withWorktreeBaseline: async (_input, run) => run(),
  };
  const sessions = createWorktreeToolSessionPort(ctx);
  let command;
  ctx.provide('commands', { register(value) { command = value; return () => {}; } });
  const ready = Promise.withResolvers();
  await mountAgentTools(ctx, undefined, {
    manager,
    dsh: { getSession: async (id) => ({ sessionId: id, workspaceId: 'ws', cwd: ctx.workingDirectory.get(ctx.sessions.get(id)) }) },
    samePhysicalPath: async (a, b) => a === b, changed() {}, isDisposed: () => false,
  }, (state) => {
    if (state.runtime === 'ready') ready.resolve();
    if (state.runtime === 'failed') ready.reject(new Error(state.loadError));
  });
  await ready.promise;
  const signal = new globalThis.AbortController().signal;
  await command.handler({ agent: parent, rawInput: '', signal });
  const run = (name, args) => ToolStep.capture(ctx.tools, parent).declarations
    .find((tool) => tool.name === name).execute(args, { agent: parent, signal });
  const span = (model) => run('clutch_worktree_spawn', {
    worktreeId: 'wt', prompt: 'Merge the saved baseline', title: 'Merge task', ...(model ? { model } : {}),
  });
  let sync;
  await ctx.inject(['sessionController', 'agents', 'llm'], (scope) => {
    sync = createBaselineSync({ manager, sessions: createNativeTaskSessionPort(scope), changed() {} });
  });
  t.after(() => sync.dispose());
  const merge = (requestId) => sync.sync({
    workspaceId: 'ws', worktreeId: 'wt', baseBranch: 'main', strategy: 'merge', requestId,
  }, signal);
  const counts = () => [workspace.sessionIds.length, ctx.sessions.list().length, bindings.length, requests.length];
  const mountModels = async () => {
    const handle = await ctx.plugin(ModelController);
    assert.ok(ctx.modelController instanceof ModelController);
    return handle;
  };
  return { ctx, mountModels, parent, sessions, requests, span, run, counts, merge, signal,
    setDefault(model) { defaultModel = model; } };
}

test('rc.1 model catalog and registered Worktree delegation use the native controller graph', async (t) => {
  const root = process.env.DSH_NATIVE_SOURCE;
  if (!root) return t.skip('Set DSH_NATIVE_SOURCE to exercise the rc.1 controllers.');
  const f = await graph(t, root);
  const noCatalog = async () => {
    const before = f.counts();
    await assert.rejects(f.span(), /model catalog is unavailable/);
    await assert.rejects(f.span(worker), /model catalog is unavailable/);
    await assert.rejects(f.run('clutch_worktree_models', {}), /model catalog is unavailable/);
    await assert.rejects(f.merge('merge-1'), /model catalog is unavailable/);
    assert.deepEqual(f.counts(), before);
  };
  await noCatalog();
  const models = await f.mountModels();
  await t.test('read available models and isolated provider errors through the registered tool', async () => {
    const catalog = await f.run('clutch_worktree_models', {});
    assert.deepEqual(catalog.default, deployment);
    assert.deepEqual(catalog.current, deployment);
    assert.deepEqual(catalog.groups[0].models[1], {
      id: 'worker', name: 'Worker', reasoning: { efforts: [{ id: 'high', name: 'High' }], defaultEffort: 'high' },
    });
    const offline = await f.run('clutch_worktree_models', { provider: 'offline' });
    assert.deepEqual(offline.groups, []);
    assert.equal(offline.failures[0].message, 'provider disconnected');
    await assert.rejects(f.run('clutch_worktree_models', { provider: 'unknown' }), /Unknown model provider/);
  });
  await t.test('invalid model, effort and unreachable provider create no Session or delivery', async () => {
    for (const model of [{ ...worker, model: 'unknown' }, { ...worker, provider: 'unknown' },
      { ...worker, reasoningEffort: 'unknown' }, { ...worker, provider: 'offline' }]) {
      await assert.rejects(f.span(model), model.provider === 'offline' ? /provider disconnected/ : /unavailable/);
      assert.deepEqual(f.counts(), [1, 1, 0, 0]);
    }
  });
  await t.test('stale inherited and deployment models fail before Agent and Dashboard dispatch', async () => {
    const missing = { ...deployment, model: 'missing' };
    f.parent.model.select(missing);
    await assert.rejects(f.span(), /unavailable/);
    f.parent.model.select(deployment);
    f.setDefault(missing);
    await assert.rejects(f.merge('merge-1'), /unavailable/);
    f.setDefault(deployment);
    assert.deepEqual(f.counts(), [1, 1, 0, 0]);
  });
  const dispatched = async (result, route) => {
    assert.equal(result.status, 'dispatched', JSON.stringify(result));
    assert.deepEqual(result.model, route);
    const agent = f.ctx.agents.get(result.sessionId);
    await agent.whenIdle();
    assert.deepEqual(agent.model.current(), route);
    const requests = f.requests.filter((request) => request.sessionId === result.sessionId);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].provider, route.provider);
    assert.equal(requests[0].model, route.model);
    assert.equal(requests[0].reasoningEffort, route.reasoningEffort);
    assert.deepEqual(f.ctx.agentDefaultModel.currentSelection(), deployment);
  };
  await t.test('default, explicit and inherited Agent routes each admit one child and one request', async () => {
    await dispatched(await f.span(), deployment);
    await dispatched(await f.span(worker), worker);
    f.parent.model.select(worker);
    assert.deepEqual((await f.run('clutch_worktree_models', {})).current, worker);
    await dispatched(await f.span(), worker);
    assert.deepEqual(f.counts(), [4, 4, 3, 3]);
  });
  await models.dispose();
  await noCatalog();
  await f.mountModels();
  await t.test('Dashboard merge uses the deployment default and deduplicates retries after remount', async () => {
    const before = f.counts();
    const [first, second] = await Promise.all([f.merge('merge-1'), f.merge('merge-1')]);
    await dispatched(first, deployment);
    assert.deepEqual(second, first);
    assert.deepEqual(await f.merge('merge-1'), first);
    assert.deepEqual(f.counts(), before.map((n) => n + 1));
  });
  await t.test('cold Session without a recorded route falls back to the model controller', async () => {
    const handle = await f.ctx.agents.create({ sessionId: 'cold', agentOptions: {}, meta: { cwd: tmpdir() } });
    assert.equal(await f.ctx.sessions.flush(handle.agent.session), true);
    assert.ok(await f.ctx.sessionPersistence.stat('cold'));
    await handle.dispose();
    assert.equal(f.ctx.agents.get('cold'), undefined);
    assert.deepEqual(await f.sessions.currentModel('cold', f.signal), deployment);
    assert.equal(f.ctx.agents.get('cold'), undefined);
    await assert.rejects(f.sessions.currentModel('unknown', f.signal), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' });
  });
});
