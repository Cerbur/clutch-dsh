import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import Commands from '@deepseek-ai/dsh-commands';
import { createScope } from '@deepseek-ai/dsh-scope';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import { PtcToolRegistry, renderToolsSdk } from '@deepseek-ai/dsh-tool-registry-ptc';
import Tools, { projectToolSchema } from '@deepseek-ai/dsh-tools';
import { NativeToolRegistry, ToolStep } from '@deepseek-ai/dsh-tools/pipeline';
import { discoverToolDeclarations } from './helpers/tool-contract.mjs';
import { detectSessionToolGeneration } from '../lib/tool/session-mode.js';
import { registerWorktreeTools } from '../lib/tool/index.js';
import { agentRelayMessage, relayMessageId } from '../lib/tool/agent-relay.js';
import { WorktreeToolSettings } from '../lib/host/tool-settings.js';
import { LEGACY_WORKTREE_TOOL_IDS, WORKTREE_TOOL_IDS } from '../lib/contract/tool-settings.js';
import { sessionBound } from '../lib/host/session-tools.js';
import { samePhysicalPath } from '../lib/provider/path-identity.js';
import { steerRelay } from '../lib/client/steer/steer-state.js';

async function v2Fixture(t, overrides = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'clutch-worktree-v2-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const settings = overrides.settings === undefined ? new WorktreeToolSettings(root) : overrides.settings;
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  ctx.provide('sessionProjections', { register: () => ({ stateOf: () => ({}), dispose: () => {} }) });
  await ctx.plugin(SystemPrompt, {});
  await ctx.plugin(Tools, {});
  let ptc;
  if (overrides.toolMode === 'ptc') {
    ctx.provide('ptcRuntime', { language: 'typescript', programFormat: 'script' });
    ptc = new PtcToolRegistry(ctx, { name: 'run_code', config: {}, host: 'bound' });
    ptc.mountRoot();
  } else {
    ctx.tools.setRoot(new NativeToolRegistry());
  }
  await ctx.plugin(Commands);
  const liveAgents = new Map();
  ctx.provide('agents', {
    list: () => [...liveAgents.values()],
    get: (id) => liveAgents.get(id),
  });
  const nativeExecute = ctx.tools.execute.bind(ctx.tools);
  ctx.tools.execute = async (input) => {
    if (Array.isArray(input?.calls)) return nativeExecute(input);
    const batch = await nativeExecute({
      calls: [{
        type: 'tool-call',
        id: input.callId ?? 'tool-1',
        name: input.name,
        arguments: input.arguments,
      }],
      agent: input.agent,
      signal: input.signal,
    });
    return batch.results[0].result;
  };
  ctx.tools.schemas = (scope) => {
    if (!ptc) {
      return ctx.tools.getAll(scope).map((definition) => projectToolSchema(definition, false));
    }
    const toolStep = ToolStep.capture(ctx.tools, scope);
    return [...toolStep.declarations, ...ptc.bindings(scope, toolStep)]
      .map((definition) => projectToolSchema(definition, false));
  };
  const nativeAssemble = ctx.systemPrompt.assemble.bind(ctx.systemPrompt);
  ctx.systemPrompt.assemble = async (context) => {
    const owner = context?.agent ?? context?.scope;
    const isAgent = owner !== null && typeof owner === 'object' && 'session' in owner;
    return isAgent && context?.toolStep === undefined
      ? nativeAssemble({ ...context, toolStep: ToolStep.capture(ctx.tools, owner) })
      : nativeAssemble(context);
  };
  const calls = [];
  const records = [];
  const bindings = [];
  const snapshots = new Map();
  const selectedModel = { provider: 'provider', model: 'model', reasoningEffort: 'high' };
  const headers = new Map([
    ['main', { sessionId: 'main', workspaceId: 'ws', cwd: '/project' }],
  ]);
  const dsh = {
    getSession: async (id) => headers.get(id),
    getWorkspace: async (id) => (id === 'ws' ? { workspaceId: 'ws', rootPath: '/project' } : undefined),
    listSessions: async () => [...headers.values()],
    listWorkspaces: async () => [{ workspaceId: 'ws', rootPath: '/project' }],
    ...overrides.dsh,
  };
  let wtSeq = 0;
  let childSeq = 0;
  const manager = {
    listBindings: async () => bindings,
    resolveRuntimeCwd: async ({ sessionId }) => {
      const binding = bindings.find((item) => item.sessionId === sessionId);
      return records.find((record) => record.worktreeId === binding?.worktreeId)?.absolutePath ?? '/project';
    },
    listBranches: async () => [{ name: 'main', isCurrent: true, checkedOut: true }],
    listWorktrees: async () => records,
    readSessionHead: async () => 'a'.repeat(40),
    async createWorktreeAtCommit(input) {
      const record = await this.createWorktree({
        workspaceId: input.workspaceId,
        branch: input.baseBranch ?? `${input.baseCommit}^{commit}`,
        newBranch: input.newBranch,
      });
      if (input.baseBranch === undefined) delete record.baseBranch;
      return record;
    },
    async createWorktree(input) {
      calls.push(['create-worktree', input]);
      const id = `wt_${++wtSeq}`;
      const record = {
        workspaceId: 'ws',
        worktreeId: id,
        branch: input.newBranch,
        absolutePath: `/worktrees/${id}`,
        status: 'active',
        health: 'ready',
        baseBranch: input.branch,
        baseCommit: 'a'.repeat(40),
      };
      records.push(record);
      return record;
    },
    async updateWorktreeInstructions(input) {
      calls.push(['instructions', input]);
      return input.instructions;
    },
    async bindSession(input) {
      calls.push(['bind', input]);
      if (!bindings.some((item) => item.sessionId === input.sessionId)) {
        bindings.push({ ...input, status: 'active' });
      }
      const target = liveAgents.get(input.sessionId);
      if (target) await sessionBound(target, signal, { workspaceId: input.workspaceId, worktreeId: input.worktreeId });
      return { ...input, status: 'active' };
    },
    ...overrides.manager,
  };
  const signal = new globalThis.AbortController().signal;
  const relayLog = [];
  const createLiveAgent = async (id, sessionExtras = {}) => {
    const agent = { id, session: { id, ...sessionExtras } };
    await ctx.inject(['tools'], (inner) => {
      agent.ctx = createScope(inner, agent).ctx;
    });
    liveAgents.set(id, agent);
    await ctx.parallel('agent/created', { agent, signal });
    return agent;
  };
  const sessions = {
    async resolveAgent(id) {
      if (!liveAgents.has(id)) return createLiveAgent(id);
      return liveAgents.get(id);
    },
    currentModel: async () => selectedModel,
    validateModel: async (value) => value,
    modelCatalog: async () => ({
      default: { provider: 'provider', model: 'default' },
      groups: [
        {
          id: 'provider',
          name: 'Provider',
          models: [
            { id: 'model', name: 'Model', reasoning: { efforts: [{ id: 'high', name: 'High' }] } },
          ],
        },
      ],
      failures: [],
    }),
    async configureModel(sessionId, model) {
      calls.push(['model', sessionId, model]);
    },
    async rename(input) {
      calls.push(['rename', input]);
    },
    snapshot: async (id) => snapshots.get(id) ?? { events: [], running: false, values: {} },
    subscribe: () => () => {},
    async create(input) {
      calls.push(['create-session', input]);
      const id = `child_${++childSeq}`;
      headers.set(id, { sessionId: id, workspaceId: 'ws', cwd: input.cwd });
      await createLiveAgent(id);
      return { sessionId: id };
    },
    async sendAgentMessage(input) {
      const msg = agentRelayMessage(input);
      relayLog.push({ input, message: msg });
      calls.push(['relay', input.sender.session.id, input.sessionId, input.mode, input.content[0].text]);
      // Simulate native loop turn consumption of the delivered agent relay.
      ctx.emit('session/event', { id: input.sessionId }, { type: 'turn/start', data: { turn: relayLog.length } });
      ctx.emit('session/event', { id: input.sessionId }, {
        type: 'user/message',
        surfaceOp: 'append',
        data: msg,
      });
      return { accepted: true };
    },
    ...overrides.sessions,
  };

  const fiber = await ctx.inject(['commands', 'tools'], (inner) =>
    registerWorktreeTools(inner, {
      manager,
      samePhysicalPath: overrides.samePhysicalPath ?? (async (a, b) => a === b),
      sessions,
      dsh,
      changed: (...ids) => calls.push(['changed', ...ids]),
      isDisposed: () => false,
      settings,
    }),
  );
  const main = await createLiveAgent('main', overrides.mainSession ?? {});
  const run = async (name, args, owner = main) => {
    const result = await ctx.tools.execute({
      name,
      arguments: args,
      agent: owner,
      callId: `call-${calls.length + 1}`,
      signal,
    });
    assert.equal(result.isError, false, result.content?.[0]?.text);
    return JSON.parse(result.content[0].text);
  };
  return {
    root,
    settings,
    ctx,
    fiber,
    main,
    liveAgents,
    calls,
    records,
    bindings,
    headers,
    snapshots,
    relayLog,
    signal,
    createLiveAgent,
    run,
  };
}

test('new Sessions receive all six new Worktree tools by default without manual setup or deprecated tools', async (t) => {
  const f = await v2Fixture(t);
  const names = f.ctx.tools.schemas(f.main).map((tool) => tool.name).sort();
  assert.deepEqual(names, [...WORKTREE_TOOL_IDS].sort());
  for (const legacy of [...LEGACY_WORKTREE_TOOL_IDS, 'clutch_report_result']) {
    assert.equal(names.includes(legacy), false, `new Session must not expose deprecated ${legacy}`);
  }
  const assembled = await f.ctx.systemPrompt.assemble({ agent: f.main, scope: f.main, signal: f.signal });
  const guidance = assembled.sections.find((s) => s.name === 'clutch-worktree:delegation').text;
  assert.match(guidance, /Autonomous multi-turn loop/);
  assert.match(guidance, /ordinary DSH Sessions, not native subagents/);
  assert.match(guidance, /NEVER call wait_agent or list_agents/);
  assert.match(guidance, /end the current turn \(stop calling tools\)/);
  assert.match(guidance, /queued next-turn reply to wake your next turn automatically/);
  assert.match(guidance, /Do not poll or check progress via clutch_worktree_sessions/);
  assert.match(guidance, /clutch_worktree_create/);
  assert.match(guidance, /clutch_worktree_spawn/);
  assert.match(guidance, /clutch_worktree_send/);
  assert.doesNotMatch(guidance, /Do not automatically reply to reports|Wait for fresh human input/);
});

test('full autonomous multi-turn loop works across create, spawn, multiple bidirectional exchanges, second spawn, human interjection, and restart', async (t) => {
  const f = await v2Fixture(t);
  const wt1 = await f.run('clutch_worktree_create', { name: 'feat/task-1' });
  assert.equal(wt1.instructionsSaved, true);

  const spawned1 = await f.run('clutch_worktree_spawn', {
    worktreeId: wt1.worktreeId,
    prompt: 'Implement task 1 and message me back with results.',
    title: 'Task 1 worker',
  });
  assert.equal(spawned1.status, 'dispatched');
  assert.equal(spawned1.branch, 'feat/task-1');
  assert.equal(spawned1.absolutePath, wt1.absolutePath);
  const child1 = f.liveAgents.get(spawned1.sessionId);
  assert.ok(child1);

  // Spawned child receives all six new tools by default, never legacy clutch_report_result.
  assert.deepEqual(
    f.ctx.tools.schemas(child1).map((tool) => tool.name).sort(),
    [...WORKTREE_TOOL_IDS].sort(),
  );
  const childAssembly = await f.ctx.systemPrompt.assemble({ agent: child1, scope: child1, signal: f.signal });
  const childGuidance = childAssembly.sections.find((s) => s.name === 'clutch-worktree:delegation').text;
  assert.match(childGuidance, /This Session was started by Session main/);
  assert.match(childGuidance, /clutch_worktree_send/);
  assert.match(childGuidance, /end the current turn/);
  assert.match(childGuidance, /wait_agent.*list_agents/);

  // Child sends progress/question back to main (no DELEGATION_CYCLE, no ReportToken).
  const reply1 = await f.run(
    'clutch_worktree_send',
    { sessionId: 'main', prompt: 'Implemented core logic; should I also update CLI help?' },
    child1,
  );
  assert.equal(reply1.status, 'admitted');

  // Main wakes up from child's message and immediately sends follow-up (no DELEGATION_CALLBACK_BLOCKED).
  const follow1 = await f.run(
    'clutch_worktree_send',
    { sessionId: spawned1.sessionId, prompt: 'Yes, update CLI help and add tests.', mode: 'steer' },
    f.main,
  );
  assert.equal(follow1.status, 'admitted');
  assert.equal(follow1.mode, 'steer');

  // Steer relay keeps native clutch-worktree-relay id compatible with the browser Agent steer strip.
  const steerEntry = f.relayLog.at(-1);
  assert.equal(steerEntry.message.id, relayMessageId(follow1.requestId));
  const row = steerRelay(steerEntry.message);
  assert.ok(row, 'new clutch_worktree_send steer relay must remain compatible with browser Agent steer strip');
  assert.equal(row.sender, 'main');
  assert.equal(row.text, 'Yes, update CLI help and add tests.');

  // Child sends a second and third message back to main (no one-shot token exhaustion).
  const reply2 = await f.run(
    'clutch_worktree_send',
    { sessionId: 'main', prompt: 'Updated CLI help; running tests now.' },
    child1,
  );
  assert.equal(reply2.status, 'admitted');
  const reply3 = await f.run(
    'clutch_worktree_send',
    { sessionId: 'main', prompt: 'All tests passed (42/42).' },
    child1,
  );
  assert.equal(reply3.status, 'admitted');

  // Human sends a message directly in child1; child1 can still message main afterwards.
  f.ctx.emit('session/event', { id: spawned1.sessionId }, { type: 'turn/start', data: { turn: 99 } });
  f.ctx.emit('session/event', { id: spawned1.sessionId }, {
    type: 'user/message',
    surfaceOp: 'append',
    data: { id: 'human-1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Also tidy imports' }] },
  });
  const replyAfterHuman = await f.run(
    'clutch_worktree_send',
    { sessionId: 'main', prompt: 'Tidied imports per user request and re-verified.' },
    child1,
  );
  assert.equal(replyAfterHuman.status, 'admitted');

  // Main wakes up from child1's message and immediately spawns a second Worktree + Session.
  const wt2 = await f.run('clutch_worktree_create', { name: 'feat/task-2' });
  const spawned2 = await f.run('clutch_worktree_spawn', {
    worktreeId: wt2.worktreeId,
    prompt: 'Review and integrate task 1 changes.',
  });
  assert.equal(spawned2.status, 'dispatched');

  // Sessions discovery returns callerSessionId alongside Workspace sessions.
  const listed = await f.run('clutch_worktree_sessions', {});
  assert.equal(listed.callerSessionId, 'main');
  assert.deepEqual(
    listed.sessions.map((s) => s.sessionId).sort(),
    ['child_1', 'child_2', 'main'],
  );

  // Simulate restart: dispose plugin, re-register tools, resume child1 with new-tool history.
  await f.fiber.dispose();
  await f.ctx.inject(['commands', 'tools'], (inner) =>
    registerWorktreeTools(inner, {
      manager: {
        listBindings: async () => f.bindings,
        resolveRuntimeCwd: async ({ sessionId }) => {
          const binding = f.bindings.find((item) => item.sessionId === sessionId);
          return f.records.find((record) => record.worktreeId === binding?.worktreeId)?.absolutePath ?? '/project';
        },
        listBranches: async () => [{ name: 'main', isCurrent: true, checkedOut: true }],
        listWorktrees: async () => f.records,
        readSessionHead: async () => 'a'.repeat(40),
        createWorktree: async () => { throw new Error('unused'); },
        createWorktreeAtCommit: async () => { throw new Error('unused'); },
        updateWorktreeInstructions: async () => '',
        bindSession: async (input) => ({ ...input, status: 'active' }),
      },
      samePhysicalPath: async (a, b) => a === b,
      sessions: {
        resolveAgent: async (id) => f.liveAgents.get(id),
        sendAgentMessage: async (input) => {
          f.calls.push(['post-restart-relay', input.sender.session.id, input.sessionId, input.content[0].text]);
          return { accepted: true };
        },
        create: async () => { throw new Error('unused'); },
        prompt: async () => ({ accepted: true }),
        rename: async () => undefined,
        modelCatalog: async () => ({ default: { provider: 'provider', model: 'model' }, groups: [], failures: [] }),
        currentModel: async () => ({ provider: 'provider', model: 'model' }),
        validateModel: async (m) => m,
        configureModel: async () => undefined,
        snapshot: async () => ({ events: [], running: false, values: {} }),
        subscribe: () => () => {},
      },
      dsh: {
        getSession: async (id) => f.headers.get(id),
        getWorkspace: async (id) => (id === 'ws' ? { workspaceId: 'ws', rootPath: '/project' } : undefined),
        listSessions: async () => [...f.headers.values()],
        listWorkspaces: async () => [{ workspaceId: 'ws', rootPath: '/project' }],
      },
      changed() {},
      isDisposed: () => false,
      settings: f.settings,
    }),
  );
  const resumedChild1 = await f.createLiveAgent('child_1', {
    toolHistory: () => ({ tools: [{ name: 'clutch_worktree_send' }], updates: [] }),
  });
  const resumedSend = await f.run(
    'clutch_worktree_send',
    { sessionId: 'main', prompt: 'Resumed after restart and still able to report back.' },
    resumedChild1,
  );
  assert.equal(resumedSend.status, 'admitted');
  assert.deepEqual(f.calls.at(-1), [
    'post-restart-relay',
    'child_1',
    'main',
    'Resumed after restart and still able to report back.',
  ]);
});

test('clutch_worktree_send enforces self-send, Workspace isolation, and physical cwd boundaries', async (t) => {
  const f = await v2Fixture(t);
  const wt = await f.run('clutch_worktree_create', { name: 'feat/safety' });
  const spawned = await f.run('clutch_worktree_spawn', {
    worktreeId: wt.worktreeId,
    prompt: 'Start',
  });
  const before = f.calls.length;
  // Self-send is forbidden.
  const selfResult = await f.ctx.tools.execute({
    name: 'clutch_worktree_send',
    arguments: { sessionId: 'main', prompt: 'Talking to myself' },
    agent: f.main,
    callId: 'self-1',
    signal: f.signal,
  });
  assert.equal(selfResult.isError, true);
  assert.match(JSON.stringify(selfResult.content), /SELF_MESSAGE_FORBIDDEN/);

  // Foreign Workspace target is rejected.
  f.headers.set('foreign', { sessionId: 'foreign', workspaceId: 'other-ws', cwd: '/other' });
  const foreignResult = await f.ctx.tools.execute({
    name: 'clutch_worktree_send',
    arguments: { sessionId: 'foreign', prompt: 'Cross-workspace' },
    agent: f.main,
    callId: 'foreign-1',
    signal: f.signal,
  });
  assert.equal(foreignResult.isError, true);
  assert.match(JSON.stringify(foreignResult.content), /outside the calling Workspace/);

  // Mismatched cwd on target is rejected.
  f.headers.set(spawned.sessionId, { sessionId: spawned.sessionId, workspaceId: 'ws', cwd: '/elsewhere' });
  const cwdResult = await f.ctx.tools.execute({
    name: 'clutch_worktree_send',
    arguments: { sessionId: spawned.sessionId, prompt: 'Wrong cwd' },
    agent: f.main,
    callId: 'cwd-1',
    signal: f.signal,
  });
  assert.equal(cwdResult.isError, true);
  assert.match(JSON.stringify(cwdResult.content), /cwd does not match/);
  assert.equal(f.calls.length, before);
});

test('old Sessions retain deprecated legacy tools while brand-new Sessions mentioning legacy names still use new tools', async (t) => {
  const f = await v2Fixture(t, { toolMode: 'native' });

  // 1. Resumed Session with native toolHistory containing a legacy tool gets legacy tools.
  f.headers.set('old-native', { sessionId: 'old-native', workspaceId: 'ws', cwd: '/project' });
  const oldNative = await f.createLiveAgent('old-native', {
    toolHistory: () => ({ tools: [{ name: 'clutch_span_worktree' }], updates: [] }),
  });
  assert.deepEqual(
    f.ctx.tools.schemas(oldNative).map((tool) => tool.name).sort(),
    [...LEGACY_WORKTREE_TOOL_IDS].sort(),
  );
  for (const tool of f.ctx.tools.schemas(oldNative)) {
    assert.match(tool.description, /^Deprecated:/, `${tool.name} must announce deprecation`);
  }

  // 2. Resumed Session with REAL DSH PTC SDK (both pre-upgrade minimal persona and post-upgrade
  //    Deprecated: JSDoc comments) stays on legacy tools, never misclassified as new.
  const allDeclarations = await discoverToolDeclarations();
  const legacyDeclarations = allDeclarations.filter((tool) => !tool.name.startsWith('clutch_worktree_'));
  const reportOnlyDecl = legacyDeclarations.filter((tool) => tool.name === 'clutch_report_result');
  const preUpgradeMinimalReportSdk = renderToolsSdk(
    reportOnlyDecl.map((tool) => ({
      ...tool,
      description: tool.description.replace(/^Deprecated:[^.]+\.\s*/, ''),
    })),
  );
  const postUpgradeDeprecatedSdk = renderToolsSdk(legacyDeclarations);
  assert.match(postUpgradeDeprecatedSdk, /Deprecated: use clutch_worktree_spawn in new Sessions/);

  f.headers.set('old-ptc-minimal', { sessionId: 'old-ptc-minimal', workspaceId: 'ws', cwd: '/project' });
  const oldPtcMinimal = await f.createLiveAgent('old-ptc-minimal', {
    deriveMessages: () => [
      { role: 'system', content: [{ type: 'text', text: preUpgradeMinimalReportSdk }] },
    ],
  });
  assert.equal(detectSessionToolGeneration(oldPtcMinimal), 'legacy');
  assert.deepEqual(
    f.ctx.tools.schemas(oldPtcMinimal).map((tool) => tool.name).sort(),
    [...LEGACY_WORKTREE_TOOL_IDS].sort(),
  );

  f.headers.set('old-ptc-second-resume', { sessionId: 'old-ptc-second-resume', workspaceId: 'ws', cwd: '/project' });
  const oldPtcSecondResume = await f.createLiveAgent('old-ptc-second-resume', {
    deriveMessages: () => [
      { role: 'system', content: [{ type: 'text', text: postUpgradeDeprecatedSdk }] },
    ],
  });
  assert.equal(detectSessionToolGeneration(oldPtcSecondResume), 'legacy');
  assert.deepEqual(
    f.ctx.tools.schemas(oldPtcSecondResume).map((tool) => tool.name).sort(),
    [...LEGACY_WORKTREE_TOOL_IDS].sort(),
  );

  // 2b. Older PTC ToolArgsMap property syntax also detects as legacy.
  assert.equal(
    detectSessionToolGeneration({
      session: {
        id: 'old-args-map',
        deriveMessages: () => [
          { role: 'system', content: [{ type: 'text', text: 'interface ToolArgsMap {\n  clutch_report_result: { status: string };\n}' }] },
        ],
      },
    }),
    'legacy',
  );

  // 2c. Structured native toolHistory takes precedence over system docs mentioning clutch_worktree_*.
  f.headers.set('old-native-with-docs', { sessionId: 'old-native-with-docs', workspaceId: 'ws', cwd: '/project' });
  const oldNativeWithDocs = await f.createLiveAgent('old-native-with-docs', {
    toolHistory: () => ({ tools: [{ name: 'clutch_span_worktree' }], updates: [] }),
    deriveMessages: () => [
      {
        role: 'system',
        content: [{ type: 'text', text: 'Project AGENTS.md notes: clutch_worktree_create replaces clutch_new_worktree.' }],
      },
    ],
  });
  assert.equal(detectSessionToolGeneration(oldNativeWithDocs), 'legacy');
  assert.deepEqual(
    f.ctx.tools.schemas(oldNativeWithDocs).map((tool) => tool.name).sort(),
    [...LEGACY_WORKTREE_TOOL_IDS].sort(),
  );

  // 3. Resumed Session with assistant legacy tool-call gets legacy tools.
  f.headers.set('old-call', { sessionId: 'old-call', workspaceId: 'ws', cwd: '/project' });
  const oldCall = await f.createLiveAgent('old-call', {
    deriveMessages: () => [
      {
        role: 'assistant',
        content: [{ type: 'tool-call', id: 'tc-1', name: 'clutch_report_result', arguments: '{}' }],
      },
    ],
  });
  assert.deepEqual(
    f.ctx.tools.schemas(oldCall).map((tool) => tool.name).sort(),
    [...LEGACY_WORKTREE_TOOL_IDS].sort(),
  );

  // 4. Brand-new Session where the USER mentions legacy tool names in prose STILL uses new tools!
  f.headers.set('dev-chat', { sessionId: 'dev-chat', workspaceId: 'ws', cwd: '/project' });
  const devChat = await f.createLiveAgent('dev-chat', {
    deriveMessages: () => [
      {
        role: 'user',
        content: [{ type: 'text', text: 'Please refactor clutch_span_worktree and clutch_report_result in this repo.' }],
      },
    ],
  });
  assert.deepEqual(
    f.ctx.tools.schemas(devChat).map((tool) => tool.name).sort(),
    [...WORKTREE_TOOL_IDS].sort(),
  );

  // 5. Legacy Session spawning a child via deprecated clutch_span_worktree keeps child on legacy tools (not mixed with new tools).
  const legacyWt = await f.run('clutch_new_worktree', { name: 'feat/legacy-child' }, oldNative);
  const legacySpan = await f.run(
    'clutch_span_worktree',
    { worktreeId: legacyWt.worktreeId, prompt: 'Legacy work' },
    oldNative,
  );
  assert.equal(legacySpan.status, 'dispatched');
  const legacyChild = f.liveAgents.get(legacySpan.sessionId);
  const legacyChildTools = f.ctx.tools.schemas(legacyChild).map((tool) => tool.name).sort();
  assert.ok(legacyChildTools.includes('clutch_report_result'));
  for (const newName of WORKTREE_TOOL_IDS) {
    assert.equal(legacyChildTools.includes(newName), false, `legacy child must not mix in ${newName}`);
  }
});

test('PTC mode exposes concrete TypeScript SDK for all six new Worktree tools by default', async (t) => {
  const f = await v2Fixture(t, { toolMode: 'ptc', samePhysicalPath });
  const assembled = await f.ctx.systemPrompt.assemble({ agent: f.main, scope: f.main, signal: f.signal });
  assert.deepEqual(assembled.tools.map((tool) => tool.name), ['run_code']);
  const sdk = assembled.sections.find((s) => s.name === 'tools:sdk').text;
  for (const name of WORKTREE_TOOL_IDS) {
    assert.ok(sdk.includes(name), `PTC SDK should include ${name}`);
  }
  for (const legacy of [...LEGACY_WORKTREE_TOOL_IDS, 'clutch_report_result']) {
    assert.equal(sdk.includes(legacy), false, `PTC SDK for new Session must omit deprecated ${legacy}`);
  }
  assert.doesNotMatch(renderToolsSdk(f.ctx.tools.schemas(f.main)), /clutch_worktree_\w+: unknown;/);
});

test('disabling preferences turns off default injection without probing Worktree Git state', async (t) => {
  let gitReads = 0;
  const root = await mkdtemp(path.join(tmpdir(), 'clutch-worktree-v2-off-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const settings = new WorktreeToolSettings(root);
  const localScope = { kind: 'local', workspaceId: 'ws' };
  await settings.update(localScope, { enabled: false, tools: [] }, await settings.read(localScope));
  const f = await v2Fixture(t, {
    settings,
    manager: {
      listWorktrees: async () => {
        gitReads++;
        return [];
      },
    },
  });
  assert.deepEqual(f.ctx.tools.schemas(f.main), []);
  assert.equal(gitReads, 0);
});

test('spawned Sessions always receive clutch_worktree_send even when the target Worktree disables or narrows auto-injection', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'clutch-worktree-spawn-send-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const settings = new WorktreeToolSettings(root);
  const f = await v2Fixture(t, { settings });
  const wtDisabled = await f.run('clutch_worktree_create', { name: 'feat/disabled-auto' });
  const disabledScope = { kind: 'worktree', workspaceId: 'ws', worktreeId: wtDisabled.worktreeId };
  await settings.update(disabledScope, { enabled: false, tools: [] }, await settings.read(disabledScope));

  const spawnedDisabled = await f.run('clutch_worktree_spawn', {
    worktreeId: wtDisabled.worktreeId,
    prompt: 'Do work and reply back.',
  });
  assert.equal(spawnedDisabled.status, 'dispatched');
  const childDisabled = f.liveAgents.get(spawnedDisabled.sessionId);
  assert.deepEqual(
    f.ctx.tools.schemas(childDisabled).map((tool) => tool.name),
    ['clutch_worktree_send'],
    'spawned child must keep clutch_worktree_send even when Worktree auto-inject is disabled',
  );
  // Subsequent sessionBound refresh must not strip the explicit clutch_worktree_send grant.
  await sessionBound(childDisabled, f.signal, { workspaceId: 'ws', worktreeId: wtDisabled.worktreeId });
  assert.deepEqual(
    f.ctx.tools.schemas(childDisabled).map((tool) => tool.name),
    ['clutch_worktree_send'],
  );
  const reply = await f.run(
    'clutch_worktree_send',
    { sessionId: 'main', prompt: 'Completed even with auto-inject disabled.' },
    childDisabled,
  );
  assert.equal(reply.status, 'admitted');

  // Worktree selecting only a subset without clutch_worktree_send still grants clutch_worktree_send + subset.
  const wtSubset = await f.run('clutch_worktree_create', { name: 'feat/subset-auto' });
  const subsetScope = { kind: 'worktree', workspaceId: 'ws', worktreeId: wtSubset.worktreeId };
  await settings.update(
    subsetScope,
    { enabled: true, tools: ['clutch_worktree_list'] },
    await settings.read(subsetScope),
  );
  const spawnedSubset = await f.run('clutch_worktree_spawn', {
    worktreeId: wtSubset.worktreeId,
    prompt: 'Inspect and reply.',
  });
  const childSubset = f.liveAgents.get(spawnedSubset.sessionId);
  assert.deepEqual(
    f.ctx.tools.schemas(childSubset).map((tool) => tool.name).sort(),
    ['clutch_worktree_list', 'clutch_worktree_send'],
  );
});

test('new tools preserve partial failures, enforce model/lifecycle/input gates, and support archived follow-ups', async (t) => {
  let failInstructions = true;
  let failSend = false;
  const f = await v2Fixture(t, {
    manager: {
      async updateWorktreeInstructions(input) {
        if (failInstructions) throw new Error('Sidecar busy');
        return input.instructions;
      },
    },
    sessions: {
      validateModel: async (model) => {
        if (model.model === 'missing') throw new Error('Requested model is unavailable');
        return model;
      },
      sendAgentMessage: async (input) => {
        if (failSend) throw new Error('Target inbox busy');
        const msg = agentRelayMessage(input);
        return { accepted: true, msg };
      },
    },
  });

  // Instruction failure retains created Worktree.
  const created = await f.run('clutch_worktree_create', {
    name: 'feat/partial',
    instructions: 'Run lint',
  });
  assert.equal(created.instructionsSaved, false);
  assert.match(created.error, /Sidecar busy/);
  assert.match(created.correction, /already exists/);
  failInstructions = false;

  // Unavailable model fails before creating a Session.
  const beforeInvalidModel = f.calls.length;
  const badModel = await f.ctx.tools.execute({
    name: 'clutch_worktree_spawn',
    arguments: {
      worktreeId: created.worktreeId,
      prompt: 'Do work',
      model: { provider: 'provider', model: 'missing' },
    },
    agent: f.main,
    callId: 'bad-model',
    signal: f.signal,
  });
  assert.equal(badModel.isError, true);
  assert.match(JSON.stringify(badModel.content), /unavailable/);
  assert.equal(f.calls.length, beforeInvalidModel);

  // Prompt admission failure on spawn retains Session and guides toward clutch_worktree_send.
  failSend = true;
  const partialSpawn = await f.run('clutch_worktree_spawn', {
    worktreeId: created.worktreeId,
    prompt: 'Do work',
  });
  assert.equal(partialSpawn.status, 'prompt-failed');
  assert.match(partialSpawn.correction, /clutch_worktree_send/);

  // Delivery failure on send returns prompt-failed cleanly.
  const failedSend = await f.run('clutch_worktree_send', {
    sessionId: partialSpawn.sessionId,
    prompt: 'Retry message',
  });
  assert.equal(failedSend.status, 'prompt-failed');
  assert.match(failedSend.correction, /clutch_worktree_sessions/);
  failSend = false;

  // Archiving Worktree blocks fresh spawn but preserves messaging to its healthy bound Session.
  f.records[0].status = 'removed';
  const archivedSpawn = await f.ctx.tools.execute({
    name: 'clutch_worktree_spawn',
    arguments: { worktreeId: created.worktreeId, prompt: 'New task' },
    agent: f.main,
    callId: 'archived-spawn',
    signal: f.signal,
  });
  assert.equal(archivedSpawn.isError, true);
  const archivedSend = await f.run('clutch_worktree_send', {
    sessionId: partialSpawn.sessionId,
    prompt: 'Continue on archived Worktree',
  });
  assert.equal(archivedSend.status, 'admitted');

  // Input boundaries and unknown fields (e.g. legacy requestId on new send) fail before side effects.
  for (const [name, args] of [
    ['clutch_worktree_create', { name: 'feat/too-long', instructions: 'x'.repeat(32001) }],
    ['clutch_worktree_spawn', { worktreeId: created.worktreeId, prompt: 'Task', title: 'x'.repeat(201) }],
    ['clutch_worktree_spawn', { worktreeId: '', prompt: 'Task' }],
    ['clutch_worktree_spawn', { worktreeId: created.worktreeId, prompt: '   ' }],
    ['clutch_worktree_send', { sessionId: partialSpawn.sessionId, prompt: 'Hi', mode: 'interrupt' }],
    ['clutch_worktree_send', { sessionId: partialSpawn.sessionId, prompt: 'Hi', requestId: 'legacy-key' }],
  ]) {
    const res = await f.ctx.tools.execute({ name, arguments: args, agent: f.main, callId: name, signal: f.signal });
    assert.equal(res.isError, true, `${name} should reject ${JSON.stringify(args)}`);
    assert.match(JSON.stringify(res.content), /INVALID_ARGUMENTS/);
  }
});

test('clutch_worktree_list skips branch scans by default, filters archived entries, and bounds large branch catalogs', async (t) => {
  let branchCalls = 0;
  let failBranches = false;
  const manyBranches = [
    ...Array.from({ length: 120 }, (_, i) => ({
      name: `origin/remote-${String(i).padStart(3, '0')}`,
      ref: `refs/remotes/origin/remote-${String(i).padStart(3, '0')}`,
      kind: 'remote',
      remote: 'origin',
      isCurrent: false,
      checkedOut: false,
    })),
    { name: 'local/alpha', ref: 'refs/heads/local/alpha', kind: 'local', isCurrent: false, checkedOut: false },
    { name: 'main', ref: 'refs/heads/main', kind: 'local', isCurrent: true, checkedOut: true },
  ];
  const f = await v2Fixture(t, {
    manager: {
      listBranches: async () => {
        branchCalls++;
        if (failBranches) throw new Error('git branch failed');
        return manyBranches;
      },
    },
  });
  await f.run('clutch_worktree_create', { name: 'feat/active-a', baseBranch: 'main' });
  await f.run('clutch_worktree_create', { name: 'feat/active-b', baseBranch: 'main' });
  const archived = await f.run('clutch_worktree_create', { name: 'feat/archived-c', baseBranch: 'main' });
  f.records.find((r) => r.worktreeId === archived.worktreeId).status = 'removed';

  // Default call: skips listBranches entirely and excludes archived Worktrees.
  const compact = await f.run('clutch_worktree_list', {});
  assert.equal(branchCalls, 0, 'default clutch_worktree_list must not scan Git branches');
  assert.equal(compact.branches, undefined);
  assert.equal(compact.totalWorktrees, 2);
  assert.equal(compact.truncated, false);
  assert.deepEqual(compact.worktrees.map((w) => w.branch), ['feat/active-a', 'feat/active-b']);

  // includeArchived + query + limit.
  const withArchived = await f.run('clutch_worktree_list', { includeArchived: true, limit: 2 });
  assert.equal(withArchived.totalWorktrees, 3);
  assert.equal(withArchived.truncated, true);
  assert.equal(withArchived.worktrees.length, 2);

  // includeBranches prioritizes current + local branches before remotes and respects limit/query.
  const withBranches = await f.run('clutch_worktree_list', { includeBranches: true, limit: 5 });
  assert.equal(branchCalls, 1);
  assert.equal(withBranches.totalBranches, manyBranches.length);
  assert.equal(withBranches.branchesTruncated, true);
  assert.equal(withBranches.branches.length, 5);
  assert.equal(withBranches.branches[0].name, 'main');
  assert.equal(withBranches.branches[1].name, 'local/alpha');

  const queried = await f.run('clutch_worktree_list', {
    includeBranches: true,
    query: 'remote-042',
    limit: 10,
  });
  assert.equal(queried.worktrees.length, 0);
  assert.equal(queried.branches.length, 1);
  assert.equal(queried.branches[0].name, 'origin/remote-042');
  assert.equal(queried.branchesTruncated, false);

  // Git branch failure preserves Worktree records with branchesUnavailable.
  failBranches = true;
  const degraded = await f.run('clutch_worktree_list', { includeBranches: true });
  assert.equal(degraded.worktrees.length, 2);
  assert.match(degraded.branchesUnavailable, /git branch failed/);

  // Models discovery and unknown provider validation.
  const models = await f.run('clutch_worktree_models', {});
  assert.equal(models.groups.length, 1);
  assert.equal(models.default.model, 'default');
  const unknownProvider = await f.ctx.tools.execute({
    name: 'clutch_worktree_models',
    arguments: { provider: 'unknown' },
    agent: f.main,
    callId: 'bad-provider',
    signal: f.signal,
  });
  assert.equal(unknownProvider.isError, true);
  assert.match(JSON.stringify(unknownProvider.content), /Unknown model provider/);
});

test('clutch_worktree_sessions avoids N+1 Worktree/binding reads and bounds snapshot scans', async (t) => {
  let listWorktreesCalls = 0;
  let listBindingsCalls = 0;
  let snapshotCalls = 0;
  const baseRecords = [{
    workspaceId: 'ws',
    worktreeId: 'wt_bulk',
    branch: 'feat/bulk',
    absolutePath: '/worktrees/wt_bulk',
    status: 'active',
    health: 'ready',
    baseBranch: 'main',
    baseCommit: 'a'.repeat(40),
  }];
  const baseBindings = [];
  const f = await v2Fixture(t, {
    manager: {
      listWorktrees: async () => {
        listWorktreesCalls++;
        return baseRecords;
      },
      listBindings: async () => {
        listBindingsCalls++;
        return baseBindings;
      },
    },
    sessions: {
      snapshot: async (id) => {
        snapshotCalls++;
        if (id === 's_broken') throw new Error('corrupt log');
        return { events: [], running: false, values: { title: `Title for ${id}` } };
      },
    },
  });
  for (let i = 0; i < 40; i++) {
    const id = i === 2 ? 's_broken' : `s_${String(i).padStart(2, '0')}`;
    f.headers.set(id, { sessionId: id, workspaceId: 'ws', cwd: '/worktrees/wt_bulk' });
    baseBindings.push({ workspaceId: 'ws', worktreeId: 'wt_bulk', sessionId: id, status: 'active' });
  }
  f.headers.set('s_bad_cwd', { sessionId: 's_bad_cwd', workspaceId: 'ws', cwd: '/wrong' });
  baseBindings.push({ workspaceId: 'ws', worktreeId: 'wt_bulk', sessionId: 's_bad_cwd', status: 'active' });

  listWorktreesCalls = 0;
  listBindingsCalls = 0;
  snapshotCalls = 0;
  const page = await f.run('clutch_worktree_sessions', { limit: 5 });
  assert.equal(listWorktreesCalls, 1, 'must read Worktrees only once, not per Session');
  assert.equal(listBindingsCalls, 1, 'must read bindings only once, not per Session');
  assert.equal(snapshotCalls, 5, 'must only snapshot up to limit when query is omitted');
  assert.equal(page.callerSessionId, 'main');
  assert.equal(page.sessions[0].sessionId, 'main', 'calling Session should be prioritized');
  assert.equal(page.sessions[1].branch, 'feat/bulk');
  assert.equal(page.sessions.find((s) => s.sessionId === 's_broken').status, 'unavailable');
  assert.equal(page.total, 42);
  assert.equal(page.truncated, true);

  // Query filters across title / sessionId / branch without N+1 listWorktrees.
  listWorktreesCalls = 0;
  listBindingsCalls = 0;
  const searched = await f.run('clutch_worktree_sessions', { query: 'Title for s_35', limit: 10 });
  assert.equal(listWorktreesCalls, 1);
  assert.equal(listBindingsCalls, 1);
  assert.equal(searched.total, 1);
  assert.equal(searched.truncated, false);
  assert.equal(searched.sessions[0].sessionId, 's_35');
  assert.equal(searched.sessions[0].branch, 'feat/bulk');

  const badCwdSearch = await f.run('clutch_worktree_sessions', { query: 's_bad_cwd' });
  assert.equal(badCwdSearch.sessions[0].status, 'unavailable');
  assert.match(badCwdSearch.sessions[0].diagnostic, /cwd does not match/);

  // Ambiguous multi-binding Session filtered by its second binding's worktreeId must surface as unavailable.
  baseRecords.push({
    workspaceId: 'ws',
    worktreeId: 'wt_second',
    branch: 'feat/second',
    absolutePath: '/worktrees/wt_second',
    status: 'active',
    health: 'ready',
    baseBranch: 'main',
    baseCommit: 'a'.repeat(40),
  });
  f.headers.set('s_ambiguous', { sessionId: 's_ambiguous', workspaceId: 'ws', cwd: '/worktrees/wt_second' });
  baseBindings.push(
    { workspaceId: 'ws', worktreeId: 'wt_bulk', sessionId: 's_ambiguous', status: 'active' },
    { workspaceId: 'ws', worktreeId: 'wt_second', sessionId: 's_ambiguous', status: 'active' },
  );
  const ambiguousFiltered = await f.run('clutch_worktree_sessions', { worktreeId: 'wt_second' });
  const ambiguousEntry = ambiguousFiltered.sessions.find((s) => s.sessionId === 's_ambiguous');
  assert.ok(ambiguousEntry, 'filtering by second ambiguous binding must still report the Session');
  assert.equal(ambiguousEntry.status, 'unavailable');
  assert.match(ambiguousEntry.diagnostic, /ambiguous Worktree bindings/);
});

test('new tool schemas omit instructions noise on unrelated tools, validate bounds, and preserve minimal-persona loop rules', async (t) => {
  const f = await v2Fixture(t);
  f.ctx.systemPrompt.section({
    name: 'preset:minimal',
    order: 0,
    complete: true,
    text: 'Minimal assistant.',
  });
  const assembly = await f.ctx.systemPrompt.assemble({ agent: f.main, scope: f.main, signal: f.signal });
  assert.deepEqual(assembly.sections.map((section) => section.name), ['preset:minimal']);
  for (const tool of assembly.tools) {
    if (tool.name === 'clutch_worktree_create') {
      assert.match(tool.parameters.description, /Empty instructions are allowed\./);
    } else {
      assert.doesNotMatch(
        tool.parameters.description,
        /Empty instructions are allowed\./,
        `${tool.name} has no instructions field and must not include instructions guidance`,
      );
    }
  }
  for (const name of ['clutch_worktree_spawn', 'clutch_worktree_send']) {
    const desc = assembly.tools.find((tool) => tool.name === name).description;
    assert.match(desc, /Asynchronous admission to an ordinary DSH Session, not a native subagent/);
    assert.match(desc, /Never call wait_agent or list_agents/);
    assert.match(desc, /end the current turn \(stop calling tools\)/);
    assert.match(desc, /do not poll via clutch_worktree_sessions, file reads or shell commands/);
    assert.match(desc, /iterate via clutch_worktree_send until the goal is complete/);
    assert.match(desc, /avoid empty polite replies/);
  }
  const sessionsDesc = assembly.tools.find((tool) => tool.name === 'clutch_worktree_sessions').description;
  assert.match(sessionsDesc, /ordinary DSH Sessions, not native subagents/);
  assert.match(sessionsDesc, /never use wait_agent or list_agents/);
  assert.match(sessionsDesc, /not to poll for replies—end the current turn/);
  // Rejects removed workspaceId and out-of-range/non-integer limits.
  for (const [name, args] of [
    ['clutch_worktree_list', { workspaceId: 'ws' }],
    ['clutch_worktree_list', { limit: 0 }],
    ['clutch_worktree_list', { limit: 201 }],
    ['clutch_worktree_list', { limit: 1.5 }],
    ['clutch_worktree_sessions', { workspaceId: 'ws' }],
    ['clutch_worktree_sessions', { limit: 0 }],
    ['clutch_worktree_sessions', { limit: 101 }],
    ['clutch_worktree_sessions', { limit: 2.5 }],
  ]) {
    const res = await f.ctx.tools.execute({ name, arguments: args, agent: f.main, callId: name, signal: f.signal });
    assert.equal(res.isError, true, `${name} should reject ${JSON.stringify(args)}`);
    assert.match(JSON.stringify(res.content), /INVALID_ARGUMENTS/);
  }
});

test('/cluworktree activates new tools for new Sessions and legacy tools for legacy Sessions', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'clutch-worktree-cmd-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const settings = new WorktreeToolSettings(root);
  const localScope = { kind: 'local', workspaceId: 'ws' };
  await settings.update(localScope, { enabled: false, tools: [] }, await settings.read(localScope));
  const f = await v2Fixture(t, { settings });
  f.headers.set('legacy-main', { sessionId: 'legacy-main', workspaceId: 'ws', cwd: '/project' });
  const legacyMain = await f.createLiveAgent('legacy-main', {
    toolHistory: () => ({ tools: [{ name: 'clutch_send_message' }], updates: [] }),
  });
  assert.deepEqual(f.ctx.tools.schemas(f.main), []);
  assert.deepEqual(f.ctx.tools.schemas(legacyMain), []);

  const cmd = f.ctx.commands.find(f.main, 'cluworktree');
  assert.ok(cmd);
  const newReply = await cmd.handler({ agent: f.main, rawInput: '', signal: f.signal });
  assert.equal(newReply.kind, 'success');
  assert.deepEqual(
    f.ctx.tools.schemas(f.main).map((tool) => tool.name).sort(),
    [...WORKTREE_TOOL_IDS].sort(),
  );

  const legacyReply = await cmd.handler({ agent: legacyMain, rawInput: '', signal: f.signal });
  assert.equal(legacyReply.kind, 'success');
  assert.deepEqual(
    f.ctx.tools.schemas(legacyMain).map((tool) => tool.name).sort(),
    [...LEGACY_WORKTREE_TOOL_IDS].sort(),
  );
});

test('in-flight and completed agent/created Local probes cannot mix generations or leak Local tools into spawned children', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'clutch-worktree-probe-race-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const backing = new WorktreeToolSettings(root);
  let activeGate;
  const settings = {
    async read(scope) {
      if (scope.kind === 'local' && activeGate) {
        const gate = activeGate;
        activeGate = undefined;
        gate.entered.resolve();
        await gate.release.promise;
      }
      return backing.read(scope);
    },
    subscribe: (listener) => backing.subscribe(listener),
  };
  const createdIds = [];
  const pendingCwd = new Map();
  let awaitCreatedBeforeBind = false;
  const f = await v2Fixture(t, {
    settings,
    manager: {
      // Simulate bind path without firing sessionBound (e.g. enterWorkingDirectory + bind).
      async bindSession(input) {
        f.calls.push(['bind', input]);
        const targetCwd = pendingCwd.get(input.sessionId);
        if (targetCwd) f.headers.set(input.sessionId, { sessionId: input.sessionId, workspaceId: 'ws', cwd: targetCwd });
        if (!f.bindings.some((item) => item.sessionId === input.sessionId)) {
          f.bindings.push({ ...input, status: 'active' });
        }
        return { ...input, status: 'active' };
      },
    },
    sessions: {
      async create(input) {
        const id = `race_child_${createdIds.length + 1}`;
        createdIds.push(id);
        pendingCwd.set(id, input.cwd);
        // Real DSH creates the Session at Workspace root before switching cwd and binding.
        f.headers.set(id, { sessionId: id, workspaceId: 'ws', cwd: '/project' });
        const agent = { id, session: { id } };
        await f.ctx.inject(['tools'], (inner) => {
          agent.ctx = createScope(inner, agent).ctx;
        });
        f.liveAgents.set(id, agent);
        const gate = activeGate;
        const created = f.ctx.parallel('agent/created', { agent, signal: f.signal });
        // When testing an in-flight Local probe, wait until the Local probe is actually blocked
        // inside settings.read({ kind: 'local' }) before returning so bind + prepare race against it.
        if (gate) await gate.entered.promise;
        else if (awaitCreatedBeforeBind) await created;
        return { sessionId: id };
      },
    },
  });

  // Case 1: New clutch_worktree_spawn into a Worktree with auto-inject disabled, racing an in-flight Local probe.
  const wtDisabled = await f.run('clutch_worktree_create', { name: 'feat/race-new', baseBranch: 'main' });
  const disabledScope = { kind: 'worktree', workspaceId: 'ws', worktreeId: wtDisabled.worktreeId };
  await backing.update(disabledScope, { enabled: false, tools: [] }, await backing.read(disabledScope));
  const gateNew = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
  activeGate = gateNew;
  const spawnPromise = f.run('clutch_worktree_spawn', {
    worktreeId: wtDisabled.worktreeId,
    prompt: 'Run isolated task.',
  });
  await gateNew.entered.promise;
  // Let bindSession + prepareSpawnedChild enter and await childState.pending, then release the stale Local probe.
  await new Promise((resolve) => globalThis.setTimeout(resolve, 20));
  gateNew.release.resolve();
  const spawned = await spawnPromise;
  const childNew = f.liveAgents.get(spawned.sessionId);
  assert.deepEqual(
    f.ctx.tools.schemas(childNew).map((tool) => tool.name),
    ['clutch_worktree_send'],
    'stale in-flight Local probe must not leak Local tools into a disabled-auto Worktree child',
  );

  // Case 2: Legacy clutch_span_worktree racing an in-flight Local probe must never mix new tools with clutch_report_result.
  f.headers.set('legacy-parent', { sessionId: 'legacy-parent', workspaceId: 'ws', cwd: '/project' });
  const legacyParent = await f.createLiveAgent('legacy-parent', {
    toolHistory: () => ({ tools: [{ name: 'clutch_span_worktree' }], updates: [] }),
  });
  const gateLegacy = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
  activeGate = gateLegacy;
  const legacySpanPromise = f.run(
    'clutch_span_worktree',
    { worktreeId: wtDisabled.worktreeId, prompt: 'Legacy task.' },
    legacyParent,
  );
  await gateLegacy.entered.promise;
  await new Promise((resolve) => globalThis.setTimeout(resolve, 20));
  gateLegacy.release.resolve();
  const legacySpan = await legacySpanPromise;
  const childLegacy = f.liveAgents.get(legacySpan.sessionId);
  assert.deepEqual(
    f.ctx.tools.schemas(childLegacy).map((tool) => tool.name),
    ['clutch_report_result'],
    'stale in-flight Local probe must never mix new clutch_worktree_* tools into a legacy child',
  );

  // Case 3: Provisional Local probe already completed BEFORE prepareSpawnedChild / enableChild ran.
  awaitCreatedBeforeBind = true;
  const spawnedAfterLocal = await f.run('clutch_worktree_spawn', {
    worktreeId: wtDisabled.worktreeId,
    prompt: 'After provisional Local probe.',
  });
  assert.deepEqual(
    f.ctx.tools.schemas(f.liveAgents.get(spawnedAfterLocal.sessionId)).map((tool) => tool.name),
    ['clutch_worktree_send'],
    'provisional Local tools must be cleared before Worktree child setup',
  );
  const legacyAfterLocal = await f.run(
    'clutch_span_worktree',
    { worktreeId: wtDisabled.worktreeId, prompt: 'Legacy after provisional Local probe.' },
    legacyParent,
  );
  assert.deepEqual(
    f.ctx.tools.schemas(f.liveAgents.get(legacyAfterLocal.sessionId)).map((tool) => tool.name),
    ['clutch_report_result'],
    'provisional new Local tools must be cleared before legacy child setup',
  );
});

test('clutch_worktree_create uses lightweight getWorkspaceGitState instead of listBranches on Local/Main', async (t) => {
  let branchListCalls = 0;
  let gitStateCalls = 0;
  let currentBranch = 'main';
  const f = await v2Fixture(t, {
    manager: {
      getWorkspaceGitState: async () => {
        gitStateCalls++;
        return { currentBranch };
      },
      listBranches: async () => {
        branchListCalls++;
        throw new Error('must not call full listBranches from defaultBase');
      },
    },
  });
  const attached = await f.run('clutch_worktree_create', { name: 'feat/from-attached' });
  assert.equal(attached.baseBranch, 'main');
  assert.equal(gitStateCalls, 1);
  assert.equal(branchListCalls, 0);

  currentBranch = null;
  const detached = await f.run('clutch_worktree_create', { name: 'feat/from-detached' });
  assert.equal(detached.baseBranch, undefined);
  assert.equal(gitStateCalls, 2);
  assert.equal(branchListCalls, 0);
});

test('new guidance omits disabled clutch_worktree_send and clutch_worktree_models instructions', async (t) => {
  const f = await v2Fixture(t, {
    settings: {
      read: async () => ({ enabled: true, tools: ['clutch_worktree_spawn'] }),
      subscribe: () => () => {},
    },
  });
  const assembly = await f.ctx.systemPrompt.assemble({ agent: f.main, scope: f.main, signal: f.signal });
  const guidance = assembly.sections.find((s) => s.name === 'clutch-worktree:delegation').text;
  assert.match(guidance, /clutch_worktree_spawn/);
  assert.match(guidance, /ordinary DSH Sessions, not native subagents/);
  assert.match(guidance, /NEVER call wait_agent or list_agents/);
  assert.match(guidance, /end the current turn \(stop calling tools\)/);
  assert.doesNotMatch(
    guidance,
    /with clutch_worktree_send|and clutch_worktree_send|call clutch_worktree_models|via clutch_worktree_sessions/,
  );
  assert.match(guidance, /Model discovery is not enabled/);
  assert.match(guidance, /messaging existing Sessions is not enabled/);
});
