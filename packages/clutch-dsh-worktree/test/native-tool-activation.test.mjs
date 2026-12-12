import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { registerWorktreeTools } from '../lib/tool/index.js';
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
  let selection = { enabled: true, tools: ['clutch_list_worktrees', 'clutch_list_models'] };
  let reads = 0;
  let gitReads = 0;
  let notify;
  let command;
  ctx.provide('commands', { register(value) { command = value; return () => {}; } });
  const owner = await ctx.plugin(async (inner) => registerWorktreeTools(inner, {
    settings: {
      read: async (target) => {
        if (target.kind === 'general') return { enabled: true, tools: ['clutch_list_sessions'] };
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
    assert.match(assembled.sections.find((s) => s.name === 'clutch-worktree:delegation').text, /clutch_list_worktrees/);
    if (mode === 'native') assert.deepEqual(assembled.tools.map((tool) => tool.name).sort(), selection.tools.toSorted());
    else {
      assert.deepEqual(assembled.tools.map((tool) => tool.name), ['run_code']);
      const sdk = assembled.sections.find((s) => s.name === 'tools:sdk').text;
      for (const name of selection.tools) assert.ok(sdk.includes(name), 'first SDK includes ' + name);
      assert.ok(!sdk.includes('clutch_report_result'), 'reporting is never granted by ordinary automatic injection');
    }
  }
  await command.handler({ agent: existing, rawInput: '', signal });
  assert.ok(capture(existing).tools.has('clutch_list_sessions'), 'command adds General selection to automatic capabilities');
  assert.ok(!capture(fresh).tools.has('clutch_list_sessions'), 'command is exact-Agent scoped');
  const beforeGit = gitReads;
  selection = { enabled: false, tools: [] };
  const disabled = await create('disabled');
  assert.equal(capture(disabled).tools.size, 0);
  assert.equal(gitReads, beforeGit, 'disabled preferences do not probe managed Worktree Git state');
  const retained = capture(existing);
  assert.equal(retained.tools.size, 3, 'previously enabled capabilities retain Agent lifetime');
  await sessionBound(fresh, signal);
  assert.equal(capture(fresh).tools.size, 0, 'a newly bound Session discards provisional selections');
  selection = { enabled: true, tools: ['clutch_list_models'] };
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

for (const mode of ['native', 'ptc']) for (const scope of ['local', 'worktree'])
test(`current ${mode}/${scope} automatic probe failures preserve ordinary requests without granting tools`, async (t) => {
  const root = process.env.DSH_NATIVE_SOURCE;
  if (!root) return t.skip('Set DSH_NATIVE_SOURCE to exercise current step admission.');
  const installed = createRequire(path.join(root, 'packages/core/agent-loop/package.json'));
  const load = (name) => import(pathToFileURL(installed.resolve(name)).href);
  const [{ Context }, { default: Llm, LlmAdapter, createUserMessage }, { SessionId }, { default: Sessions }, { default: Data },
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
  let selected = ['clutch_list_worktrees'];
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
    assert.equal(set.tools.has('clutch_list_worktrees'), automatic && scope === 'local' && failure === 'listWorktrees');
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
  assert.ok(capture(retained).tools.has('clutch_list_worktrees'));
  selected = ['clutch_list_worktrees', 'clutch_list_models'];
  failure = 'listBindings';
  const before = probes;
  await ctx.serial(retained.ctx, 'agent/created', { agent: retained, signal });
  assert.equal(probes, before + 1);
  const degraded = capture(retained);
  assert.ok(degraded.tools.has('clutch_list_worktrees'), 'previous capabilities retain Agent lifetime');
  assert.equal(degraded.tools.has('clutch_list_models'), false, 'failed probe cannot expand an existing capability set');
  assert.equal(degraded.tools.has('clutch_report_result'), false, 'degradation cannot grant reporting');
  failure = 'listWorktrees';
  await assert.rejects(degraded.tools.get('clutch_list_worktrees').execute({}, { agent: retained, signal }), /WORKTREE_STORE_CORRUPT/);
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
  await owner.dispose();
  assert.deepEqual([...capture(retained).tools.keys()], ['ordinary_native_tool']);
});
