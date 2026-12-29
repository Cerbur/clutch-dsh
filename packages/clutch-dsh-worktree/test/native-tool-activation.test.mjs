import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { registerWorktreeTools } from '../lib/tool/index.js';
import { createAgentRelaySender } from '../lib/tool/agent-relay.js';
import { createWorktreeSessionForkCoordinator } from '../lib/client/session/worktree-session-fork.js';
import { DshHostReadAdapter } from '../lib/host/dsh-read-adapter.js';
import { createWorktreeRemoteProjection } from '../lib/host/remote.js';
import { sessionBound } from '../lib/host/session-tools.js';
import { providerError } from '../lib/provider/types.js';

async function installRoot(ctx, load, mode, root) {
  const { ToolStep, NativeToolRegistry } = await load('@deepseek-ai/dsh-tools/pipeline');
  let ptc;
  if (mode === 'ptc') {
    ctx.provide('ptcRuntime', { language: 'typescript', programFormat: 'script' });
    const installed = createRequire(path.join(root, 'packages/core/tool-registry-ptc/package.json'));
    const { PtcToolRegistry } = await import(pathToFileURL(installed.resolve('@deepseek-ai/dsh-tool-registry-ptc')).href);
    ptc = new PtcToolRegistry(ctx, { name: 'run_code', config: {}, host: 'bound' });
    ptc.mountRoot();
  } else {
    ctx.tools.setRoot(new NativeToolRegistry());
  }
  return (agent) => {
    const toolStep = ToolStep.capture(ctx.tools, agent);
    const entries = ptc ? ptc.bindings(agent, toolStep) : toolStep.declarations;
    return { toolStep, tools: new Map(entries.map((tool) => [tool.name, tool])) };
  };
}

for (const mode of ['native', 'ptc']) for (const scope of ['local', 'worktree'])
test(`current DSH admits automatic ${scope} tools before first ${mode} assembly and shares selection reads`, async (t) => {
  const root = process.env.DSH_NATIVE_SOURCE;
  if (!root) return t.skip('Set DSH_NATIVE_SOURCE to exercise current step admission.');
  const installed = createRequire(path.join(root, 'packages/core/agent-loop/package.json'));
  const load = (name) => import(pathToFileURL(installed.resolve(name)).href);
  const [{ Context }, { default: Llm }, { SessionId }, { default: Sessions }, { default: Data },
    { default: Projections }, { default: Prompt }, { default: Tools },
    { default: Agents }, { default: Loop }] = await Promise.all([
    load('@deepseek-ai/cordis'), load('@deepseek-ai/dsh-llm'), load('@deepseek-ai/dsh-session'), load('@deepseek-ai/dsh-session-store'), load('@deepseek-ai/dsh-session-data-persisted'),
    load('@deepseek-ai/dsh-session-projection'), load('@deepseek-ai/dsh-system-prompt'),
    load('@deepseek-ai/dsh-tools'), load('@deepseek-ai/dsh-agent'), load('@deepseek-ai/dsh-agent-loop'),
  ]);
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  for (const plugin of [Llm, Sessions, Data, Projections, Prompt, Tools, Agents]) await ctx.plugin(plugin);
  const capture = await installRoot(ctx, load, mode, root);
  await ctx.plugin(Loop, {});
  const headers = new Map();
  const create = async (id) => {
    headers.set(id, { sessionId: id, workspaceId: 'ws', cwd: scope === 'local' ? '/project' : '/worktree' });
    const { agent } = await ctx.agents.create({ sessionId: SessionId(id), agentOptions: { provider: 'mock', model: 'model' }, meta: { cwd: '/project' } });
    return agent;
  };
  const existing = await create('existing');
  let selection = { enabled: true, tools: ['clutch_worktree_list', 'clutch_worktree_models'] };
  let reads = 0;
  let gitReads = 0;
  let notify;
  let command;
  ctx.provide('commands', { register(value) { command = value; return () => {}; } });
  const owner = await ctx.plugin(async (inner) => registerWorktreeTools(inner, {
    settings: {
      read: async (target) => {
        if (target.kind === 'general') return { enabled: true, tools: ['clutch_worktree_sessions'] };
        assert.equal(target.kind, scope);
        reads++;
        return selection;
      }, subscribe: (listener) => { notify = listener; return () => {}; },
    },
    dsh: { getSession: async (id) => headers.get(id), getWorkspace: async () => ({ workspaceId: 'ws', rootPath: '/project' }) },
    manager: {
      listBindings: async () => scope === 'local' ? [] : [...headers.keys()].map((sessionId) => ({ sessionId, workspaceId: 'ws', worktreeId: 'wt', status: 'active' })),
      listWorktrees: async () => { gitReads++; return [{ workspaceId: 'ws', worktreeId: 'wt', absolutePath: '/worktree', branch: 'qa', status: 'active', health: 'ready' }]; },
      resolveRuntimeCwd: async ({ sessionId }) => headers.get(sessionId).cwd,
    },
    sessions: {}, samePhysicalPath: async (a, b) => a === b,
    changed() {}, isDisposed: () => false,
  }));
  const fresh = await create('fresh');
  const signal = new globalThis.AbortController().signal;
  const sets = [capture(existing), capture(fresh)];
  assert.equal(reads, 2, 'one preferences read per Agent, not per registered tool');
  for (const [i, agent] of [existing, fresh].entries()) {
    const { toolStep, tools } = sets[i];
    assert.equal(toolStep.agent, agent);
    assert.deepEqual([...tools.keys()].sort(), selection.tools.toSorted());
    const other = agent === existing ? fresh : existing;
    for (const tool of tools.values()) {
      assert.notEqual(tool, sets[1 - i].tools.get(tool.name));
      await assert.rejects(tool.execute({}, { agent: other, signal }), /calling Session/);
    }
    const assembled = await ctx.systemPrompt.assemble({ agent, scope: agent, signal, toolStep });
    assert.match(assembled.sections.find((s) => s.name === 'clutch-worktree:delegation').text, /clutch_worktree_list/);
    if (mode === 'native') assert.deepEqual(assembled.tools.map((tool) => tool.name).sort(), selection.tools.toSorted());
    else {
      assert.deepEqual(assembled.tools.map((tool) => tool.name), ['run_code']);
      const sdk = assembled.sections.find((s) => s.name === 'tools:sdk').text;
      for (const name of selection.tools) assert.ok(sdk.includes(name), 'first SDK includes ' + name);
      assert.ok(!sdk.includes('clutch_report_result'), 'reporting is never granted by ordinary automatic injection');
    }
  }
  await command.handler({ agent: existing, rawInput: '', signal });
  assert.ok(capture(existing).tools.has('clutch_worktree_sessions'), 'command adds General selection to automatic capabilities');
  assert.ok(!capture(fresh).tools.has('clutch_worktree_sessions'), 'command is exact-Agent scoped');
  const beforeGit = gitReads;
  selection = { enabled: false, tools: [] };
  const disabled = await create('disabled');
  assert.equal(capture(disabled).tools.size, 0);
  assert.equal(gitReads, beforeGit, 'disabled preferences do not probe managed Worktree Git state');
  const retained = capture(existing);
  assert.equal(retained.tools.size, 3, 'previously enabled capabilities retain Agent lifetime');
  await sessionBound(fresh, signal);
  assert.equal(capture(fresh).tools.size, 0, 'a newly bound Session discards provisional selections');
  selection = { enabled: true, tools: ['clutch_worktree_models'] };
  const target = { kind: scope, workspaceId: 'ws', ...(scope === 'worktree' ? { worktreeId: 'wt' } : {}) };
  const beforeUpdate = reads;
  notify({ ...target, workspaceId: 'other' }, selection);
  if (scope === 'worktree') notify({ ...target, worktreeId: 'other' }, selection);
  await setImmediate();
  assert.equal(reads, beforeUpdate, 'unrelated scopes do not trigger reads');
  notify(target, selection);
  await setImmediate();
  assert.deepEqual([...capture(fresh).tools.keys()], selection.tools);
  assert.equal(capture(existing).tools.size, 3);
  const cancelled = new globalThis.AbortController();
  cancelled.abort();
  await assert.rejects(sessionBound(disabled, cancelled.signal), /abort/i);
  await owner.dispose();
  assert.equal(capture(existing).tools.size, 0);
  for (const tool of retained.tools.values())
    await assert.rejects(tool.execute({}, { agent: existing, signal }), /disposed/);
});

async function loopFixture(t, mode) {
  const root = process.env.DSH_NATIVE_SOURCE;
  const installed = createRequire(path.join(root, 'packages/core/agent-loop/package.json'));
  const load = (name) => import(pathToFileURL(installed.resolve(name)).href);
  const [{ Context }, { default: Llm, LlmAdapter, createUserMessage }, { SessionId, buildSessionHeader }, { default: Sessions }, { default: Data },
    { default: Projections }, { default: Prompt }, { default: Tools },
    { default: Agents }, { default: Loop }] = await Promise.all([
    load('@deepseek-ai/cordis'), load('@deepseek-ai/dsh-llm'), load('@deepseek-ai/dsh-session'), load('@deepseek-ai/dsh-session-store'), load('@deepseek-ai/dsh-session-data-persisted'),
    load('@deepseek-ai/dsh-session-projection'), load('@deepseek-ai/dsh-system-prompt'),
    load('@deepseek-ai/dsh-tools'), load('@deepseek-ai/dsh-agent'), load('@deepseek-ai/dsh-agent-loop'),
  ]);
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  for (const plugin of [Llm, Sessions, Data, Projections, Prompt, Tools, Agents]) await ctx.plugin(plugin);
  const capture = await installRoot(ctx, load, mode, root);
  await ctx.plugin(Loop, {});
  const requests = [];
  class Adapter extends LlmAdapter {
    async *stream(request) {
      requests.push(request);
      yield { type: 'finish', reason: { kind: 'stop' } };
    }
  }
  ctx.llm.registerAdapter(['mock'], new Adapter());
  return { ctx, requests, capture, createUserMessage, SessionId, buildSessionHeader };
}

for (const first of ['worktree', 'forge']) for (const hold of [
  'creation', 'restoration', 'pending binding', 'healthy fork', 'healthy relay', 'healthy external input',
  'notice before creation', 'notice before restoration', 'edited notice before restoration',
])
test(`rc.1 Forge ${hold} with ${first} loaded first`, async (t) => {
  const root = process.env.DSH_NATIVE_SOURCE;
  if (!root) return t.skip('Set DSH_NATIVE_SOURCE to exercise Forge inbox holds.');
  const { ctx, requests, capture, createUserMessage, SessionId } = await loopFixture(t, 'native');
  const worktreePkg = path.join(root, 'packages/experimental/worktree/lib');
  const { WorktreeService } = await import(pathToFileURL(path.join(worktreePkg, 'index.js')).href);
  const { WorktreeCreations } = await import(pathToFileURL(path.join(worktreePkg, 'types/session-worktree.js')).href);
  const sessionId = SessionId('held');
  const creating = hold.endsWith('creation');
  const healthy = hold.startsWith('healthy');
  const pending = healthy || hold === 'pending binding';
  const state = { request: { from: null, name: 'test' }, created: creating ? null : { path: '/checkout' }, locked: false };
  let checked = 0;
  let creations;
  const lifetime = new globalThis.AbortController();
  t.after(() => lifetime.abort());
  const installForge = () => {
    const states = { stateOf: () => state };
    creations = new WorktreeCreations(
      ctx,
      {
        create: async () => { throw new Error('creation pending'); },
        restore: async () => { throw new Error('unexpected restore'); },
      },
      states,
      'test',
      () => {},
    );
    const service = {
      creations,
      sessionStates: states,
      ctx: { workingDirectory: { get: () => '/checkout' } },
      checkMissing: async () => { checked++; return healthy ? null : { branchExists: true }; },
    };
    ctx.on('agent/inbox/inserted', ({ agent, message }) => {
      WorktreeService.prototype.holdTurn.call(service, agent, message, lifetime.signal);
    });
  };
  if (first === 'forge') installForge();
  const reading = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  const binding = { sessionId, workspaceId: 'ws', worktreeId: 'wt', status: 'active' };
  let bound = false;
  const manager = {
    bindSession: async () => { bound = true; return binding; },
    listBindings: async () => bound ? [binding] : [{ ...binding, status: 'detached' }],
    listWorktrees: async () => [{ workspaceId: 'ws', worktreeId: 'wt', absolutePath: '/checkout', status: 'active', health: 'ready' }],
    resolveRuntimeCwd: async () => '/checkout',
  };
  ctx.provide('commands', { register() { return () => {}; } });
  await ctx.plugin(async (inner) => registerWorktreeTools(inner, {
    settings: {
      read: async ({ kind }) => {
        if (kind !== 'worktree') return { enabled: false, tools: [] };
        reading.resolve();
        await release.promise;
        return { enabled: true, tools: ['clutch_worktree_models'] };
      },
      subscribe: () => () => {},
    },
    dsh: { getSession: async () => ({ sessionId, workspaceId: 'ws', cwd: '/checkout' }) },
    manager, sessions: {}, samePhysicalPath: async (a, b) => a === b,
    changed() {}, isDisposed: () => false,
  }));
  const { agent } = await ctx.agents.create({ sessionId, agentOptions: { provider: 'mock', model: 'model' }, meta: { cwd: '/project' } });
  if (first === 'worktree') installForge();
  const remote = createWorktreeRemoteProjection(manager, (id) => ctx.agents.get(id));
  const followup = () => agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'held input' }] }));
  if (hold === 'healthy fork') {
    const coordinator = createWorktreeSessionForkCoordinator({
      fork: async () => sessionId,
      findBindings: async () => ({ bySessionId: new Map([['parent', { status: 'found', binding: { ...binding, sessionId: 'parent' } }]]) }),
      bindSession: (input) => remote.bindSession(input),
    });
    t.after(() => coordinator.dispose());
    const opened = coordinator.fork({ sessionId: 'parent' }).then((id) => {
      assert.equal(id, sessionId);
      followup();
    });
    await Promise.race([reading.promise, opened]);
    await setImmediate();
    assert.equal(checked, 0, 'the child cannot open before the binding RPC completes');
    assert.equal(requests.length, 0);
    release.resolve();
    await opened;
    await agent.whenIdle();
    assert.equal(checked, 1);
    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0].tools.map(({ name }) => name), ['clutch_worktree_models']);
    return;
  }
  const refresh = pending ? remote.bindSession({ sessionId, workspaceId: 'ws', worktreeId: 'wt' }) : undefined;
  if (pending) await Promise.race([reading.promise, refresh]);
  if (hold === 'healthy relay') {
    const sender = { session: { id: 'sender' } };
    const relay = createAgentRelaySender({
      getAgent: (id) => id === sessionId ? agent : sender,
      resolveAgent: async () => agent,
      observeSession: async () => ({ events: agent.session.snapshotEvents(), [Symbol.dispose]() {} }),
    });
    t.after(() => relay.dispose());
    const message = {
      sender, sessionId, mode: 'queue', requestId: 'clutch-worktree:pending',
      content: [{ type: 'text', text: 'relay' }],
    };
    const cancelled = new globalThis.AbortController();
    const attempt = relay.send(message, cancelled.signal);
    await setImmediate();
    cancelled.abort(new Error('sender stopped'));
    await assert.rejects(attempt, /sender stopped/);
    assert.equal(agent.inbox.nextTurn.length, 0);
    const delivery = relay.send(message, new globalThis.AbortController().signal);
    await setImmediate();
    assert.equal(checked, 0, 'the relay waits before native inbox insertion');
    assert.equal(requests.length, 0);
    release.resolve();
    assert.equal((await refresh).ok, true);
    assert.equal((await delivery).accepted, true);
    await agent.whenIdle();
    assert.equal(checked, 1);
    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0].tools.map(({ name }) => name), ['clutch_worktree_models']);
    return;
  }
  if (hold === 'healthy external input') {
    // A separate native producer can submit input without awaiting the binding RPC.
    followup();
    await setImmediate();
    assert.equal(checked, 1);
    assert.equal(creations.waitingOf(agent.session), null);
    assert.deepEqual([...capture(agent).tools.keys()], [], 'no grant before authorization');
    t.diagnostic(JSON.stringify({ first, checked, sentBeforeBinding: requests.length, tools: requests[0]?.tools ?? [] }));
    release.resolve();
    assert.equal((await refresh).ok, true);
    await agent.whenIdle();
    assert.equal(requests.length, 1, 'external messages are never replayed');
    followup();
    await agent.whenIdle();
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[1].tools.map(({ name }) => name), ['clutch_worktree_models']);
    return;
  }
  const listeners = () => ctx.events._hooks['agent/inbox/inserted']?.length ?? 0;
  const before = listeners();
  if (hold.includes('notice')) {
    const notice = () => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'unrelated notice' }] });
    agent.inject(notice());
    if (hold.startsWith('edited')) {
      assert.equal(agent.inbox.replace(agent.inbox.nextStep[0].id, notice()), true);
      assert.equal(agent.inbox.remove(agent.inbox.nextStep[0].id), true);
    }
    assert.equal(listeners(), before);
  }
  followup();
  assert.equal(listeners(), before, 'the insertion listener is scoped to this delivery');
  release.resolve();
  if (pending) assert.equal((await refresh).ok, true);
  await setImmediate();
  assert.equal(checked, creating ? 0 : 1);
  assert.equal(creations.waitingOf(agent.session), creating ? 'creation' : 'restoration');
  assert.equal(requests.length, 0, 'no model call before the official hold releases');
  assert.deepEqual([...capture(agent).tools.keys()], pending ? ['clutch_worktree_models'] : []);
  if (creating) {
    state.request = null;
    creations.recheck(agent.session);
  } else {
    await creations.within(agent.session, async () => {});
  }
  await agent.whenIdle();
  assert.equal(requests.length, 1, 'the original input is delivered exactly once');
  assert.equal(creations.waitingOf(agent.session), null);
  if (pending) assert.deepEqual(requests[0].tools.map(({ name }) => name), ['clutch_worktree_models']);
});

for (const mode of ['native', 'ptc']) for (const fork of [false, true])
test(`rc.1 ${mode} admits ${fork ? 'a fork after remote binding' : 'Local after Workspace attachment'} on request one`, async (t) => {
  if (!process.env.DSH_NATIVE_SOURCE) return t.skip('Set DSH_NATIVE_SOURCE to exercise current step admission.');
  const { ctx, requests, capture, createUserMessage, SessionId, buildSessionHeader } = await loopFixture(t, mode);
  const workspace = { id: 'ws', defaultEnvironmentId: 'env_ws', sessionIds: [] };
  const dsh = new DshHostReadAdapter({
    workspaceRegistry: {
      list: () => [workspace],
      get: () => workspace,
      environments: { mainDirectory: () => '/project' },
    },
    sessions: ctx.sessions, sessionPersistence: { list: async () => [] },
    workingDirectory: { get: () => cwd },
  });
  const local = 'clutch_worktree_list';
  const managed = 'clutch_worktree_models';
  const manual = 'clutch_worktree_sessions';
  const bindingRead = Promise.withResolvers();
  const resumeBinding = Promise.withResolvers();
  const signal = new globalThis.AbortController().signal;
  const bindings = [];
  let cwd = '/project';
  let command;
  let notify;
  let enabled = true;
  let failBind = true;
  let pause;
  const manager = {
    listBindings: async () => bindings.slice(),
    listWorktrees: async () => [{ workspaceId: 'ws', worktreeId: 'wt', absolutePath: '/worktree', status: 'active', health: 'ready' }],
    resolveRuntimeCwd: async () => cwd,
    bindSession: async (input) => {
      if (failBind) throw new Error('binding failed');
      if (!bindings.length) bindings.push({ ...input, status: 'active' });
      return bindings[0];
    },
  };
  ctx.provide('commands', { register(value) { command = value; return () => {}; } });
  await ctx.plugin(async (inner) => registerWorktreeTools(inner, {
    dsh, manager, settings: {
      read: async ({ kind }) => {
        if (kind === 'general') return { enabled: true, tools: [manual, local] };
        if (fork && kind === 'worktree') {
          bindingRead.resolve();
          await resumeBinding.promise;
        }
        if (kind === 'local' && pause) {
          pause.entered.resolve();
          await pause.release.promise;
          return { enabled: true, tools: ['clutch_worktree_create'] };
        }
        await setImmediate();
        return { enabled, tools: [kind === 'local' ? local : managed] };
      },
      subscribe(listener) { notify = listener; return () => {}; },
    },
    sessions: {}, samePhysicalPath: async (a, b) => a === b,
    changed() {}, isDisposed: () => false,
  }));
  const sessionId = SessionId('late');
  const agentOptions = { provider: 'mock', model: 'model' };
  const meta = { cwd: '/project' };
  const createFork = async () => {
    const source = await ctx.sessionData.create(buildSessionHeader(SessionId('parent'), meta), {
      seed: [{ type: 'turn/start', seq: 0, time: 0, data: { turn: 1 } },
        { type: 'turn/end', seq: 1, time: 1, data: { turn: 1, reason: { kind: 'completed' } } }],
    });
    const child = await source.fork(sessionId, { at: 1 });
    await source.close();
    return ctx.agents.createFromData(child, { mode: 'create', agentOptions });
  };
  const { agent } = await (fork ? createFork() : ctx.agents.create({ sessionId, agentOptions, meta }));
  const names = () => [...capture(agent).tools.keys()].sort();
  assert.deepEqual(names(), [], 'cwd alone grants no Local tools');
  workspace.sessionIds.push(sessionId);
  const remote = createWorktreeRemoteProjection(manager, (id) => ctx.agents.get(id));
  const input = { workspaceId: 'ws', worktreeId: 'wt', sessionId };
  let binding;
  if (fork) {
    cwd = '/worktree';
    await assert.rejects(remote.bindSession(input), /binding failed/);
    assert.deepEqual(names(), []);
    failBind = false;
    binding = remote.bindSession(input);
    await Promise.race([bindingRead.promise, binding]);
    assert.deepEqual(names(), [], 'no tools before binding authorization finishes');
  }
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'first' }] }));
  if (fork) {
    await setImmediate();
    assert.equal(requests.length, 0, 'first capture waits for the in-flight binding probe');
    resumeBinding.resolve();
    assert.equal((await binding).ok, true);
  }
  await agent.whenIdle();
  assert.equal(requests.length, 1);
  const expected = fork ? managed : local;
  assert.deepEqual(names(), [expected]);
  const first = requests[0];
  if (mode === 'native') assert.deepEqual(first.tools.map(({ name }) => name), [expected]);
  else {
    assert.deepEqual(first.tools.map(({ name }) => name), ['run_code']);
    const sdk = JSON.stringify(first);
    assert.match(sdk, new RegExp('interface ToolArgsMap.*' + expected + ': .*interface ToolOutputMap.*' + expected + ': '));
    assert.ok(!sdk.includes((fork ? local : managed) + ': '));
  }
  if (!fork) {
    await command.handler({ agent, signal, rawInput: '' });
    pause = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
    notify({ kind: 'local', workspaceId: 'ws' }, { enabled: true, tools: ['clutch_worktree_create'] });
    await pause.entered.promise;
    cwd = '/worktree';
    failBind = false;
    assert.equal((await remote.bindSession(input)).ok, true);
    pause.release.resolve();
    await setImmediate();
  }
  const retained = fork ? [managed] : [managed, manual, local].sort();
  assert.deepEqual(names(), retained, 'explicit overlap survives, late Local grants are discarded');
  enabled = false;
  assert.equal((await remote.bindSession(input)).ok, true);
  assert.deepEqual(names(), retained, 'same binding retry preserves active tools even after preferences turn off');
});

for (const mode of ['native', 'ptc']) for (const scope of ['local', 'worktree'])
test(`current ${mode}/${scope} automatic probe failures preserve ordinary requests without granting tools`, async (t) => {
  if (!process.env.DSH_NATIVE_SOURCE) return t.skip('Set DSH_NATIVE_SOURCE to exercise current step admission.');
  const { ctx, requests, capture, createUserMessage, SessionId } = await loopFixture(t, mode);
  ctx.tools.register({
    name: 'ordinary_native_tool', description: 'Ordinary native tool',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: { type: 'object' }, render: () => [{ type: 'text', text: 'ok' }] },
    execute: async () => ({ ok: true }),
  });
  ctx.provide('commands', { register() { return () => {}; } });
  let failure;
  let automatic = false;
  let cancelled;
  let disposeDuringProbe = false;
  let disposed = false;
  let cwdMismatch = false;
  let confirmedDenial;
  let selected = ['clutch_worktree_list'];
  let probes = 0;
  const probe = (name) => {
    if (name !== failure) return;
    probes++;
    cancelled?.abort(new Error('cancelled during automatic probe'));
    if (disposeDuringProbe) disposed = true;
    throw new Error('WORKTREE_STORE_CORRUPT at ' + name);
  };
  const owner = await ctx.plugin(async (inner) => registerWorktreeTools(inner, {
    settings: { read: async () => { probe('settings'); return { enabled: automatic, tools: selected }; }, subscribe: () => () => {} },
    dsh: {
      getSession: async (id) => { probe('getSession'); return { sessionId: id, workspaceId: 'ws', cwd: scope === 'local' ? '/project' : '/worktree' }; },
      getWorkspace: async () => ({ workspaceId: 'ws', rootPath: '/project' }),
    },
    manager: {
      listBindings: async () => {
        probe('listBindings');
        return scope === 'local' ? [] : [{ sessionId: current, workspaceId: 'ws', worktreeId: 'wt', status: 'active' }];
      },
      listWorktrees: async () => { probe('listWorktrees'); return [{ workspaceId: 'ws', worktreeId: 'wt', absolutePath: '/worktree', status: 'active', health: 'ready' }]; },
      resolveRuntimeCwd: async () => {
        if (confirmedDenial) throw confirmedDenial;
        probe('authorize');
        return scope === 'local' ? '/project' : '/worktree';
      },
    },
    sessions: {}, samePhysicalPath: async (a, b) => !cwdMismatch && a === b,
    changed() {}, isDisposed: () => disposed,
  }));
  let current;
  let serial = 0;
  const create = async () => {
    current = 'probe-' + serial++;
    const { agent } = await ctx.agents.create({ sessionId: SessionId(current), agentOptions: { provider: 'mock', model: 'model' }, meta: { cwd: '/project' } });
    return agent;
  };
  const signal = new globalThis.AbortController().signal;
  for (automatic of [false, true]) for (failure of ['getSession', 'settings', 'listBindings', 'listWorktrees', 'authorize']) {
    const before = probes;
    const agent = await create();
    const set = capture(agent);
    assert.ok(set.tools.has('ordinary_native_tool'));
    assert.equal(set.tools.has('clutch_worktree_list'), automatic && scope === 'local' && failure === 'listWorktrees');
    assert.equal(set.tools.has('clutch_report_result'), false);
    if (automatic && (scope === 'worktree' || failure !== 'listWorktrees')) assert.equal(probes, before + 1);
    const count = requests.length;
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'ordinary request' }] }));
    await agent.whenIdle();
    assert.equal(requests.length, count + 1, 'ordinary model request survives optional probe failure');
    const request = requests.at(-1);
    if (mode === 'native') assert.ok(request.tools.some((tool) => tool.name === 'ordinary_native_tool'));
    else assert.ok(request.tools.some((tool) => tool.name === 'run_code'));
  }
  automatic = true;
  failure = undefined;
  const retained = await create();
  assert.ok(capture(retained).tools.has('clutch_worktree_list'));
  selected = ['clutch_worktree_list', 'clutch_worktree_models'];
  failure = 'listBindings';
  const before = probes;
  await ctx.serial(retained.ctx, 'agent/created', { agent: retained, signal });
  assert.equal(probes, before + 1);
  const degraded = capture(retained);
  assert.ok(degraded.tools.has('clutch_worktree_list'), 'previous capabilities retain Agent lifetime');
  assert.equal(degraded.tools.has('clutch_worktree_models'), false, 'failed probe cannot expand an existing capability set');
  assert.equal(degraded.tools.has('clutch_report_result'), false, 'degradation cannot grant reporting');
  failure = 'listWorktrees';
  await assert.rejects(degraded.tools.get('clutch_worktree_list').execute({}, { agent: retained, signal }), /WORKTREE_STORE_CORRUPT/);
  for (failure of ['getSession', 'settings', 'listBindings', ...(scope === 'worktree' ? ['listWorktrees'] : []), 'authorize']) {
    const agent = await create();
    cancelled = new globalThis.AbortController();
    await assert.rejects(sessionBound(agent, cancelled.signal), /cancelled during automatic probe/);
    cancelled = undefined;
  }
  failure = 'listBindings';
  const retiring = await create();
  disposeDuringProbe = true;
  await assert.rejects(sessionBound(retiring, signal), (error) => /disposed/.test(error.cause?.message ?? error.message));
  disposeDuringProbe = false;
  disposed = false;
  failure = undefined;
  const mismatched = await create();
  cwdMismatch = true;
  await assert.rejects(sessionBound(mismatched, signal), (error) => /cwd does not match/.test(error.cause?.message ?? error.message));
  cwdMismatch = false;
  const denied = await create();
  confirmedDenial = providerError('SESSION_CWD_MISMATCH', 'Native directory identity rejected');
  await assert.rejects(sessionBound(denied, signal), (error) => error === confirmedDenial);
  const refused = await create();
  assert.deepEqual([...capture(refused).tools.keys()], ['ordinary_native_tool']);
  assert.ok(capture(retained).tools.has('clutch_list_worktrees'));
  await owner.dispose();
  assert.deepEqual([...capture(retained).tools.keys()], ['ordinary_native_tool']);
});
