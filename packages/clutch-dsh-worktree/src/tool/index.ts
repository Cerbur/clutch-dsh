import { AgentToolRegistry } from '@deepseek-ai/dsh-tools/pipeline';
import { onSessionBound } from '../host/session-tools.js';
import { CommandDefinitionId } from '@deepseek-ai/dsh-commands';
import {
  LEGACY_REPORT_TOOL_ID,
  WORKTREE_TOOL_IDS,
  type WorktreeToolId,
  type WorktreeToolSettingsScope,
} from '../contract/tool-settings.js';
import { authorize, available, ToolAuthorizationError } from './context.js';
import type { Context, Fiber } from '@deepseek-ai/cordis';
import type { z } from 'zod';
import type { CallingAgent, Execution, ToolDefinition, Options } from './types.js';
import { toolWorkspace, createToolContext } from './context.js';
import { registerWorktreeCreate } from './worktree-create.js';
import { registerWorktreeList } from './worktree-list.js';
import { registerWorktreeSpawn } from './worktree-spawn.js';
import { registerWorktreeModels } from './worktree-models.js';
import { registerWorktreeSessions } from './worktree-sessions.js';
import { registerWorktreeSend } from './worktree-send.js';
import { registerNewWorktree } from './new-worktree.js';
import { registerListWorktrees } from './list-worktrees.js';
import { registerSpanWorktree } from './span-worktree.js';
import { registerListModels } from './list-models.js';
import { registerListSessions } from './list-sessions.js';
import { registerSendMessage } from './send-message.js';
import { registerReportResult } from './report-result.js';
import { registerToolGuidance } from './guidance.js';
import { actionableError } from './errors.js';
import { normalizeOptionalNulls, toolParameters } from './schema.js';
import { DelegationControl } from './delegation.js';
import { nullableToolParameters } from './wire-schema.js';
import { isWorktreeProviderError } from '../provider/types.js';
import {
  LEGACY_WORKTREE_TOOL_NAME_SET,
  NEW_WORKTREE_TOOL_NAME_SET,
  detectSessionToolGeneration,
  mapSelectionForGeneration,
} from './session-mode.js';

const authorizationDenied = (error: unknown) => error instanceof ToolAuthorizationError ||
  (isWorktreeProviderError(error) && error.code === 'SESSION_CWD_MISMATCH');
const jsonProjection = (value: unknown): Record<string, unknown> =>
  JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
export { createWorktreeToolSessionPort } from './native-session.js';
export { readToolSession } from './history.js';
export type { Options } from './types.js';

/** Registrations and reporting destinations are runtime-only and Agent-scoped. */
export async function registerWorktreeTools(ctx: Context, options: Options): Promise<void> {
  // rc.1 captures the selected root synchronously before prompt assembly.
  const stepAdmission = typeof (ctx.get('tools') as { setRoot?: unknown }).setRoot === 'function';
  type Activation = { agent: CallingAgent; signal: AbortSignal };
  type State = {
    fiber: Fiber;
    scope?: WorktreeToolSettingsScope;
    generation: number;
    legacy?: boolean;
    names: Set<string>;
    explicit: Set<string>;
    resetAutomatic?: () => void;
    pending?: Promise<unknown>;
    add?: (names: readonly string[], parentSessionId?: string, automatic?: boolean) => number;
    parentSessionId?: string;
    spawnedBy?: string;
    validators: Map<string, z.ZodType>;
  };
  const track = async (state: State, probe: Promise<unknown>) => {
    state.pending = probe;
    try {
      await probe;
    } finally {
      if (state.pending === probe) state.pending = undefined;
    }
  };
  const enabled = new Map<CallingAgent, State>();
  const delegation = new DelegationControl();
  const lifetime = new AbortController();
  const resolveLegacyMode = (agent: CallingAgent, state?: State): boolean => {
    if (state?.legacy !== undefined) return state.legacy;
    if (state) {
      if ([...state.names].some((name) => NEW_WORKTREE_TOOL_NAME_SET.has(name))) {
        state.legacy = false;
        return false;
      }
      if ([...state.names].some((name) => LEGACY_WORKTREE_TOOL_NAME_SET.has(name))) {
        state.legacy = true;
        return true;
      }
    }
    const detected = detectSessionToolGeneration(agent);
    if (detected !== undefined) {
      const legacy = detected === 'legacy';
      if (state) state.legacy = legacy;
      return legacy;
    }
    return false;
  };
  ctx.effect(
    () => async () => {
      lifetime.abort(new Error('Worktree plugin is disposed'));
      delegation.clear();
      await Promise.all([...enabled.values()].map(({ fiber }) => fiber.dispose()));
      enabled.clear();
    },
    'clutch-dsh-worktree: scoped tool cleanup',
  );
  (
    ctx as unknown as {
      on(event: 'agent/disposed', listener: (input: { agent: CallingAgent }) => void, options: { global: true }): unknown;
    }
  ).on('agent/disposed', async ({ agent }) => {
    const state = enabled.get(agent);
    delegation.dispose(agent);
    enabled.delete(agent);
    await state?.fiber.dispose();
  }, { global: true });
  (ctx as unknown as {
    on(event: 'session/event', listener: (session: { id: string }, event: { type: string; data: unknown; surfaceOp?: string }) => void, options: { global: true }): unknown;
  }).on('session/event', (session, event) => delegation.event(session.id, event), { global: true });

  const enable = async (
    agent: CallingAgent,
    signal: AbortSignal,
    names: readonly string[],
    parentSessionId?: string,
    prepare = false,
  ): Promise<number> => {
    signal.throwIfAborted();
    delegation.assertAlive(agent);
    if (lifetime.signal.aborted || options.isDisposed())
      throw new Error('Worktree plugin is disposed');
    if (!prepare) await toolWorkspace(agent.session.id, options);
    signal.throwIfAborted();
    delegation.assertAlive(agent);
    lifetime.signal.throwIfAborted();
    if (options.isDisposed()) throw new Error('Worktree plugin is disposed');
    const existing = enabled.get(agent);
    if (existing) {
      await existing.fiber;
      signal.throwIfAborted();
      lifetime.signal.throwIfAborted();
      delegation.assertAlive(agent);
      return existing.add!(names, parentSessionId);
    }
    const detected = detectSessionToolGeneration(agent);
    const state = {
      generation: 0,
      ...(detected === undefined ? {} : { legacy: detected === 'legacy' }),
      explicit: new Set<string>(),
      names: new Set<string>(),
      validators: new Map<string, z.ZodType>(),
      parentSessionId,
    } as State;
    const fiber = agent.ctx.inject(['tools', 'systemPrompt'], (scoped) => {
      const scopeLifetime = new AbortController();
      scoped.effect(
        () => () => scopeLifetime.abort(new Error('Calling Agent is disposed')),
        'clutch-dsh-worktree: scoped cancellation',
      );
      const tools = scoped.get('tools') as {
        include(source: AgentToolRegistry): () => void;
      };
      const offers = stepAdmission ? new AgentToolRegistry() : undefined;
      const registry = (offers ?? tools) as unknown as { register(definition: ToolDefinition): () => void };
      const publish = () => offers?.set(agent as Parameters<AgentToolRegistry['set']>[0], [...state.names]);
      const check = (exec: Execution) => {
        exec.signal.throwIfAborted();
        if (lifetime.signal.aborted || scopeLifetime.signal.aborted || options.isDisposed())
          throw new Error('Worktree plugin or calling Agent is disposed');
        if (exec.agent !== agent) throw new Error('Use /cluworktree in the calling Session first');
      };
      let transaction: (() => void)[] = [];
      const add = <Schema extends z.ZodType>(
        name: string,
        description: string,
        schema: Schema,
        outputSchema: unknown,
        execute: (args: z.output<Schema>, exec: Execution) => Promise<unknown>,
      ) => {
        const parameters = jsonProjection(toolParameters(schema));
        const dispose = registry.register({
          name,
          description,
          parameters,
          output: {
            schema: outputSchema,
            render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
          },
          execute: async (args, exec) => {
            const execution = {
              ...exec,
              signal: AbortSignal.any([exec.signal, lifetime.signal, scopeLifetime.signal]),
            };
            try {
              check(execution);
              if (stepAdmission && !state.names.has(name)) throw new Error('This Worktree capability is not enabled for the calling Session');
              return jsonProjection(await execute(schema.parse(normalizeOptionalNulls(args, parameters)), execution));
            } catch (cause) {
              execution.signal.throwIfAborted();
              throw actionableError(name, cause);
            }
          },
        });
        transaction.push(dispose);
        state.validators.set(name, schema);
        return dispose;
      };
      const context = createToolContext(agent, options, check, add, delegation);
      delegation.register(agent);
      scoped.effect(() => () => {
        delegation.release(agent);
        if (enabled.get(agent) === state) enabled.delete(agent);
      }, 'clutch-dsh-worktree: token cleanup');
      context.prepareSpawnedChild = async (sessionId, exec) => {
        check(exec);
        const child = await options.sessions.resolveAgent(sessionId, exec.signal);
        await enable(child, exec.signal, [], undefined, true);
        const childState = enabled.get(child);
        if (childState) {
          childState.generation++;
          const switched = childState.legacy !== false;
          childState.legacy = false;
          childState.spawnedBy = agent.session.id;
          if (switched || childState.scope?.kind !== 'worktree') {
            childState.scope = undefined;
            childState.resetAutomatic?.();
          }
          while (childState.pending) await childState.pending;
          if (switched || childState.scope?.kind !== 'worktree') {
            childState.scope = undefined;
            childState.resetAutomatic?.();
          }
        }
        // Always grant clutch_worktree_send explicitly so a spawned Session can
        // always communicate back even if this Worktree narrowed or disabled auto-injection.
        await enable(child, exec.signal, ['clutch_worktree_send']);
        if (options.settings) {
          await autoEnable(child, exec.signal);
        } else {
          await enable(child, exec.signal, WORKTREE_TOOL_IDS, undefined, true);
        }
        check(exec);
      };
      context.enableChild = async (sessionId, requestId, prompt, mode, exec) => {
        check(exec);
        const child = await options.sessions.resolveAgent(sessionId, exec.signal);
        // Initialize the scope before installing a task-bound reporting handler.
        await enable(child, exec.signal, [], undefined, true);
        const childState = enabled.get(child);
        if (childState) {
          childState.generation++;
          const switched = childState.legacy !== true;
          childState.legacy = true;
          if (switched || childState.scope?.kind !== 'worktree') {
            childState.scope = undefined;
            childState.resetAutomatic?.();
          }
          while (childState.pending) await childState.pending;
          if (switched || childState.scope?.kind !== 'worktree') {
            childState.scope = undefined;
            childState.resetAutomatic?.();
          }
        }
        delegation.prepareTask(agent, child, requestId, prompt, mode);
        await enable(child, exec.signal, [LEGACY_REPORT_TOOL_ID], agent.session.id);
        await autoEnable(child, exec.signal);
        check(exec);
      };
      context.prepareMessage = async (sessionId, requestId, prompt, mode, exec, retry) => {
        delegation.assertDispatch(agent, sessionId);
        if (retry) delegation.assertRetry(requestId);
        if (delegation.child(agent, sessionId))
          await context.enableChild!(sessionId, requestId, prompt, mode, exec);
        else {
          const target = await options.sessions.resolveAgent(sessionId, exec.signal);
          await enable(target, exec.signal, []);
          delegation.trackMessage(agent, sessionId, requestId, prompt, mode);
        }
      };
      const registrations: Record<WorktreeToolId, (input: typeof context) => void> = {
        clutch_worktree_create: registerWorktreeCreate,
        clutch_worktree_list: registerWorktreeList,
        clutch_worktree_spawn: registerWorktreeSpawn,
        clutch_worktree_models: registerWorktreeModels,
        clutch_worktree_sessions: registerWorktreeSessions,
        clutch_worktree_send: registerWorktreeSend,
        clutch_new_worktree: registerNewWorktree,
        clutch_list_worktrees: registerListWorktrees,
        clutch_span_worktree: registerSpanWorktree,
        clutch_list_models: registerListModels,
        clutch_list_sessions: registerListSessions,
        clutch_send_message: registerSendMessage,
      };
      registerToolGuidance(
        scoped,
        () => state.names,
        () => state.parentSessionId,
        () => state.spawnedBy,
      );
      state.add = (requested, parent, automatic = false) => {
        const filtered = state.legacy === undefined
          ? requested
          : requested.filter((name) =>
              state.legacy
                ? LEGACY_WORKTREE_TOOL_NAME_SET.has(name)
                : NEW_WORKTREE_TOOL_NAME_SET.has(name),
            );
        if (state.legacy === undefined) {
          if (filtered.some((name) => LEGACY_WORKTREE_TOOL_NAME_SET.has(name))) {
            state.legacy = true;
          } else if (filtered.some((name) => NEW_WORKTREE_TOOL_NAME_SET.has(name))) {
            state.legacy = false;
          }
        }
        // Explicit grants include reporting and may overlap the Local selection.
        if (offers && !automatic) for (const name of filtered) state.explicit.add(name);
        const missing = filtered.filter((name) => !state.names.has(name));
        if (!missing.length) return 0;
        transaction = [];
        const previousParent = state.parentSessionId;
        try {
          if (parent !== undefined) state.parentSessionId = parent;
          for (const name of stepAdmission ? [] : missing) {
            if (name === LEGACY_REPORT_TOOL_ID) registerReportResult(context);
            else registrations[name as WorktreeToolId](context);
          }
          for (const name of missing) state.names.add(name);
          publish();
          return missing.length;
        } catch (error) {
          for (const dispose of transaction.reverse()) dispose();
          for (const name of missing) state.validators.delete(name);
          state.parentSessionId = previousParent;
          throw error;
        }
      };
      if (offers) {
        for (const register of Object.values(registrations)) register(context);
        registerReportResult(context);
        tools.include(offers);
        state.resetAutomatic = () => {
          state.names = new Set(state.explicit);
          publish();
        };
        scoped.effect(() => onSessionBound(agent, async (signal, target) => {
          signal.throwIfAborted();
          const current = state.scope;
          const same = target && current?.kind === 'worktree' &&
            current.workspaceId === target.workspaceId && current.worktreeId === target.worktreeId;
          state.generation++;
          if (!same) {
            state.scope = target ? { kind: 'worktree', workspaceId: target.workspaceId, worktreeId: target.worktreeId } : undefined;
            state.resetAutomatic!();
          }
          await track(state, autoEnable(agent, signal));
        }, () => state.pending), 'clutch-dsh-worktree: refresh after binding');
      }
    });
    state.fiber = fiber;
    enabled.set(agent, state);
    try {
      await fiber;
      signal.throwIfAborted();
      if (lifetime.signal.aborted || options.isDisposed())
        throw new Error('Worktree plugin is disposed');
      delegation.assertAlive(agent);
      return state.add!(names, parentSessionId);
    } catch (error) {
      enabled.delete(agent);
      delegation.release(agent);
      await fiber.dispose();
      throw error;
    }
  };
  /** Read-only discovery; failures must not take native Session execution down. */
  const automaticTools = async (agent: CallingAgent, state: State | undefined, generation: number | undefined): Promise<readonly string[]> => {
    if (!options.settings) return [];
    const workspaceId = await toolWorkspace(agent.session.id, options);
    const bindings = (await options.manager.listBindings({ workspaceId })).filter(
      (binding) => binding.sessionId === agent.session.id,
    );
    if (bindings.length > 1) return [];
    const binding = bindings[0];
    let scope: WorktreeToolSettingsScope;
    if (binding) {
      if (binding.status !== 'active') return [];
      scope = { kind: 'worktree', workspaceId, worktreeId: binding.worktreeId };
    } else {
      scope = { kind: 'local', workspaceId };
    }
    if (state) {
      if (state.generation !== generation) return [];
      const expected = state.scope;
      if (expected?.kind === 'worktree' && (expected.workspaceId !== workspaceId ||
        expected.worktreeId !== binding?.worktreeId)) return [];
      // A concurrent read may observe the committed binding before its callback.
      if (expected?.kind === 'local' && binding) state.resetAutomatic?.();
      state.scope = scope;
    }
    const selection = await options.settings.read(scope);
    if (!selection.enabled) return [];
    if (binding) {
      const record = (await options.manager.listWorktrees({ workspaceId })).find(
        (item) => item.worktreeId === binding.worktreeId,
      );
      if (!record || !available(record)) return [];
    }
    const authorized = await authorize(agent.session.id, workspaceId, options, true);
    if (authorized !== binding?.worktreeId) return [];
    const legacy = resolveLegacyMode(agent, state);
    return mapSelectionForGeneration(selection.tools, legacy);
  };
  /** Probe before capture. A binding invalidates any pending Local probe. */
  const autoEnable = async (agent: CallingAgent, signal: AbortSignal): Promise<number> => {
    const assertAlive = () => {
      signal.throwIfAborted();
      lifetime.signal.throwIfAborted();
      delegation.assertAlive(agent);
      if (options.isDisposed()) throw new Error('Worktree plugin is disposed');
    };
    assertAlive();
    const state = enabled.get(agent);
    const generation = state?.generation;
    let names: readonly string[];
    try {
      names = await automaticTools(agent, state, generation);
    } catch (error) {
      // No new capabilities on unavailable probe data. Existing
      // registrations (including reporting) retain their lifetime, but their
      // actual executors still validate scope, cwd, writes and report tokens.
      assertAlive();
      // A confirmed authorization denial retains its existing fail-closed
      // contract; only failure to obtain probe data is optional.
      if (authorizationDenied(error)) throw error;
      return 0;
    }
    assertAlive();
    // Registration and explicit operations are outside the recovery boundary.
    if (state && (state.generation !== generation || enabled.get(agent) !== state)) return 0;
    if (state?.add) return state.add(names, undefined, true);
    return names.length ? enable(agent, signal, names, undefined, true) : 0;
  };
  const freshAssembly = Symbol('clutch-worktree: fresh prompt assembly');
  type AssemblyContext = {
    agent?: CallingAgent;
    scope?: unknown;
    signal?: AbortSignal;
    [freshAssembly]?: true;
  };
  (
    ctx as unknown as {
      on(
        event: 'system-prompt/assemble',
        listener: (
          assembly: unknown,
          context: AssemblyContext,
          next: () => Promise<unknown>,
        ) => Promise<unknown>,
        options: { prepend: true },
      ): unknown;
    }
  ).on('system-prompt/assemble', async (_assembly, context, next) => {
    if (stepAdmission || context[freshAssembly] || !options.settings ||
      lifetime.signal.aborted || options.isDisposed()) return next();
    const candidate = context.agent ?? context.scope;
    if (candidate === null || typeof candidate !== 'object' ||
      !('session' in candidate) || !('ctx' in candidate) ||
      context.scope !== candidate) return next();
    const agent = candidate as CallingAgent;
    const before = enabled.get(agent)?.names.size ?? 0;
    const added = await autoEnable(agent, context.signal ?? lifetime.signal);
    if (!added && (enabled.get(agent)?.names.size ?? 0) === before) return next();
    // DSH collects registered providers before this waterfall, and pre-step runs
    // after assemble(). Rebuild once so both the SDK and guidance reach request 1.
    // The marker belongs to this invocation; concurrent assemblies are independent.
    const prompt = ctx.get('systemPrompt') as {
      assemble(context: AssemblyContext): Promise<unknown>;
    };
    return prompt.assemble({ ...context, [freshAssembly]: true });
  }, { prepend: true });
  const nullableProviders = new Set(options.nullableToolProviders ?? []);
  if (nullableProviders.size && !stepAdmission) {
    (ctx as unknown as {
      on(name: string, listener: (assembly: unknown, context: AssemblyContext, next: () => Promise<{
        tools: { name: string; parameters: unknown }[];
        variables: Record<string, unknown>;
      }>) => Promise<unknown>, options: { prepend: true }): unknown;
    }).on('system-prompt/assemble', async (_assembly, context, next) => {
      const assembled = await next();
      if (lifetime.signal.aborted || options.isDisposed()) return assembled;
      if (!nullableProviders.has(String(assembled.variables.provider))) return assembled;
      const agent = (context.agent ?? context.scope) as CallingAgent | undefined;
      if (!agent || context.scope !== agent) return assembled;
      const state = enabled.get(agent);
      if (!state) return assembled;
      return { ...assembled, tools: assembled.tools.map((tool) => {
        const validator = state.validators.get(tool.name);
        if (!validator || !state.names.has(tool.name)) return tool;
        const parameters = nullableToolParameters(validator);
        // The Host owns retry identity. With no uncertain report attempt, only
        // null can start a report; a real attempt restores the nullable retry id.
        if (tool.name === LEGACY_REPORT_TOOL_ID && !delegation.token(agent)?.attempt) {
          const properties = parameters.properties as Record<string, unknown>;
          properties.requestId = { type: 'null', description: 'No uncertain report attempt exists. Use JSON null; the Host generates the id.' };
        }
        return { ...tool, parameters };
      }) };
    }, { prepend: true });
  }
  if (stepAdmission) {
    const events = ctx as unknown as {
      on(name: string, listener: (...args: never[]) => unknown, options: { global: true }): () => void;
    };
    type InputAgent = CallingAgent & {
      runMaintenance(task: (signal: AbortSignal) => Promise<void>): Promise<void>;
    };
    const agents = ctx.get('agents') as { list?(): CallingAgent[]; get?(id: string): InputAgent | undefined } | undefined;
    const probeAgent = async (agent: CallingAgent, signal: AbortSignal) => {
      try {
        await autoEnable(agent, signal);
      } catch (error) {
        signal.throwIfAborted();
        if (!authorizationDenied(error)) throw error;
        ctx.logger.warn('Worktree automatic selection denied for Session %s: %s', agent.session.id, error);
      }
    };
    const waitForSelection = (agent: InputAgent, state: State) => {
      try {
        void agent.runMaintenance(async (signal) => {
          if (!state.pending && !state.scope) await probeAgent(agent, signal);
          while (state.pending) await state.pending;
        }).catch((error) => {
          if (!lifetime.signal.aborted && !options.isDisposed() && !delegation.isDisposed(agent))
            ctx.logger.warn('Worktree input selection failed for Session %s: %s', agent.session.id, error);
        });
      } catch {
        // Forge creation/restoration or an active turn already owns the driver.
      }
    };
    // rc.1 commits the splice, emits each inserted message, then wakes the loop.
    // Append a listener for this insertion only, after all installed inbox owners
    // (including Forge enabled after us). Never claim maintenance at splice time.
    type Splice = {
      type: string;
      data: { target: 'next-turn' | 'next-step'; removedCount?: number; inserted: readonly unknown[] };
    };
    events.on('session/event', (session: CallingAgent['session'], event: Splice) => {
      if (!options.settings || event.type !== 'agent/inbox/spliced') return;
      // next-step includes non-waking notices. Holding one would steal the
      // slot from Forge when a real turn follows in the same synchronous call.
      const { target, removedCount, inserted } = event.data;
      if (target !== 'next-turn' || removedCount || inserted.length !== 1) return;
      const agent = agents?.get?.(session.id);
      if (!agent || agent.session !== session) return;
      const state = enabled.get(agent);
      if (!state || (state.scope && !state.pending)) return;
      const remove = events.on('agent/inbox/inserted', (input: { agent: CallingAgent; message: unknown }) => {
        if (input.agent !== agent || input.message !== inserted[0]) return;
        remove();
        if (enabled.get(agent) === state) waitForSelection(agent, state);
      }, { global: true });
      // A splice without a live notification must not leave a listener behind.
      globalThis.queueMicrotask(remove);
    }, { global: true });
    const prepareAgent = async (agent: CallingAgent, signal = lifetime.signal) => {
      try {
        await enable(agent, signal, [], undefined, true);
        const state = enabled.get(agent);
        if (state) await track(state, probeAgent(agent, signal));
      } catch (error) {
        if (lifetime.signal.aborted || options.isDisposed() || delegation.isDisposed(agent)) return;
        signal.throwIfAborted();
        throw error;
      }
    };
    events.on('agent/created', (async ({ agent, signal }: Activation) => {
      try {
        await prepareAgent(agent, signal);
      } catch (error) {
        signal?.throwIfAborted();
        if (!options.onRegistrationError) throw error;
        options.onRegistrationError('agent/created', error);
      }
    }) as (...args: never[]) => unknown, { global: true });
    await Promise.all((agents?.list?.() ?? []).map((agent) => prepareAgent(agent)));
    // Current DSH owns declarations at the tool provider and freezes loop
    // requests. Its provider adapters own strict wire conversion. The legacy
    // nullable option must neither rewrite that request nor replace an executor.
  }
  const commands = ctx.get('commands') as {
    register(command: {
      definitionId: ReturnType<typeof CommandDefinitionId>;
      name: string;
      description: string;
      handler(input: {
        agent: CallingAgent;
        rawInput: string;
        signal: AbortSignal;
      }): Promise<{ kind: 'error' | 'success'; text: string }>;
    }): () => void;
  };
  let unregister: (() => void) | undefined;
  const syncCommand = (active: boolean) => {
    if (lifetime.signal.aborted || options.isDisposed()) return;
    if (!active) {
      unregister?.();
      unregister = undefined;
      return;
    }
    if (unregister) return;
    unregister = commands.register({
      definitionId: CommandDefinitionId('@cerbur/clutch-dsh-worktree:cluworktree'),
      name: 'cluworktree',
      description: 'Enable the Worktree capabilities selected in Settings for this conversation',
      handler: async ({ agent, rawInput, signal }) => {
        if (rawInput.trim()) return { kind: 'error', text: 'Usage: /cluworktree' };
        const selection = options.settings
          ? await options.settings.read({ kind: 'general' })
          : { enabled: true, tools: WORKTREE_TOOL_IDS };
        if (!selection.enabled || !selection.tools.length)
          return {
            kind: 'error',
            text: 'Enable Worktree tools in Settings → Worktree → General first.',
          };
        await autoEnable(agent, signal);
        const legacy = resolveLegacyMode(agent, enabled.get(agent));
        const resolved = mapSelectionForGeneration(selection.tools, legacy);
        const added = await enable(agent, signal, resolved);
        const count = [...enabled.get(agent)!.names].filter(
          (name) => name !== LEGACY_REPORT_TOOL_ID,
        ).length;
        return {
          kind: 'success',
          text: added
            ? `Worktree tools enabled for this conversation: ${added} added, ${count} available. Describe the task you want to delegate or isolate.`
            : `Worktree tools are already enabled for this conversation: ${count} available.`,
        };
      },
    });
  };
  const applyPreference = (enabled: boolean) => {
    try {
      syncCommand(enabled);
    } catch (error) {
      if (!options.onRegistrationError) throw error;
      options.onRegistrationError('/cluworktree', error);
    }
  };
  ctx.effect(() => () => unregister?.(), 'clutch-dsh-worktree: command cleanup');
  const prepareSelection = async (agent: CallingAgent) => {
    try {
      await autoEnable(agent, lifetime.signal);
    } catch (error) {
      if (!lifetime.signal.aborted && !options.isDisposed() && !delegation.isDisposed(agent))
        ctx.logger.warn('Worktree automatic selection failed: %s', error);
    }
  };
  let preferenceChanged = false;
  if (options.settings) {
    ctx.effect(
      () =>
        options.settings!.subscribe((scope, selection) => {
          if (scope.kind !== 'general') {
            if (stepAdmission && selection.enabled) {
              for (const [agent, state] of enabled) {
                const current = state.scope;
                if (!current || current.kind !== scope.kind || current.workspaceId !== scope.workspaceId ||
                  (scope.kind === 'worktree' && (current.kind !== 'worktree' || current.worktreeId !== scope.worktreeId))) continue;
                void track(state, prepareSelection(agent));
              }
            }
            return;
          }
          preferenceChanged = true;
          applyPreference(selection.enabled);
        }),
      'clutch-dsh-worktree: preferences subscription',
    );
  }
  let active = !options.settings;
  if (options.settings) {
    try {
      active = (await options.settings.read({ kind: 'general' })).enabled;
    } catch {
      /* Keep command unavailable; native Sessions and result reporting stay usable. */
    }
  }
  if (!preferenceChanged) applyPreference(active);
}
