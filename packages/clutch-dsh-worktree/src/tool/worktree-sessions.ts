import path from 'node:path';
import { z } from 'zod';
import type { SessionBinding, WorktreeRecord } from '../contract/index.js';
import type { DshSessionSummary, DshWorkspaceSummary } from '../provider/types.js';
import { boundSessionCwdMatchesWorktree } from '../provider/worktree-path.js';
import type { ToolContext } from './context.js';
import { ToolAuthorizationError, errorText } from './context.js';
import { boundedInt, text } from './inputs.js';
import * as output from './outputs.js';
import { latestToolSessionCursor, readToolSession } from './history.js';

const DEFAULT_SESSION_LIMIT = 30;
const MAX_SESSION_LIMIT = 100;
const SNAPSHOT_CONCURRENCY = 4;

const sessionsArgs = z
  .object({
    worktreeId: text
      .optional()
      .describe(
        'Filter to Sessions bound to this Worktree id from clutch_worktree_create or clutch_worktree_list. Omitted/null includes Local/Main and all bound Sessions.',
      ),
    query: text
      .optional()
      .describe(
        'Optional case-insensitive substring filter matching sessionId, worktreeId, branch or title. Omitted/null returns matches up to limit.',
      ),
    limit: boundedInt(1, MAX_SESSION_LIMIT)
      .default(DEFAULT_SESSION_LIMIT)
      .describe(
        `Maximum number of Sessions to return; integer from 1 to ${MAX_SESSION_LIMIT}. Omitted/null defaults to ${DEFAULT_SESSION_LIMIT}.`,
      ),
  })
  .strict();

async function authorizeCandidate(
  session: DshSessionSummary,
  workspaceId: string,
  sessionBindings: readonly SessionBinding[],
  worktreesById: ReadonlyMap<string, WorktreeRecord>,
  root: DshWorkspaceSummary | undefined,
  samePhysicalPath: ToolContext['options']['samePhysicalPath'],
): Promise<WorktreeRecord | undefined> {
  if (session.workspaceId !== undefined && session.workspaceId !== workspaceId)
    throw new ToolAuthorizationError('Session is outside the calling Workspace or unavailable');
  if (sessionBindings.length > 1)
    throw new ToolAuthorizationError('Session has ambiguous Worktree bindings');
  const binding = sessionBindings[0];
  if (binding) {
    if (binding.status !== 'active')
      throw new ToolAuthorizationError(
        'Session binding is detached; repair it before using Session tools',
      );
    const record = worktreesById.get(binding.worktreeId);
    if (!record) throw new Error('Session Worktree is unavailable or needs repair');
    if (!(await boundSessionCwdMatchesWorktree(session.cwd, record, samePhysicalPath)))
      throw new ToolAuthorizationError('Session cwd does not match its Worktree');
    return record;
  }
  if (session.workspaceId !== workspaceId)
    throw new ToolAuthorizationError('Session is outside the calling Workspace or unavailable');
  if (!root || typeof root.rootPath !== 'string' || !path.isAbsolute(root.rootPath))
    throw new Error('Session cwd does not match the Workspace root');
  if (
    typeof session.cwd !== 'string' ||
    !path.isAbsolute(session.cwd) ||
    !(await samePhysicalPath(session.cwd, root.rootPath))
  )
    throw new ToolAuthorizationError('Session cwd does not match the Workspace root');
  return undefined;
}

export function registerWorktreeSessions(context: ToolContext): void {
  const { add, agent, options, check, scope } = context;
  add(
    'clutch_worktree_sessions',
    'List ordinary DSH Sessions in the calling Workspace, optionally filtered by worktreeId or query. Returns workspaceId, callerSessionId, bounded sessions (sessionId, worktreeId, branch, bindingStatus, cwd, observed status, title and per-entry diagnostic), total and truncated. Read-only; does not return message transcripts. These are ordinary DSH Sessions, not native subagents: never use wait_agent or list_agents to wait on or enumerate them. Use for discovery or explicit status checks, not to poll for replies—end the current turn so incoming clutch_worktree_send replies wake your next turn.',
    sessionsArgs,
    output.object(
      {
        workspaceId: output.string,
        callerSessionId: output.string,
        sessions: output.array(
          output.object(
            {
              sessionId: output.string,
              worktreeId: output.string,
              branch: output.string,
              bindingStatus: output.string,
              cwd: output.string,
              status: output.string,
              title: output.string,
              diagnostic: output.string,
            },
            ['sessionId', 'bindingStatus', 'status'],
          ),
        ),
        total: output.integer,
        truncated: output.boolean,
      },
      ['workspaceId', 'callerSessionId', 'sessions', 'total', 'truncated'],
    ),
    async (args, exec) => {
      const workspaceId = await scope();
      // Read bindings, Worktrees, Workspace root and Session headers once to avoid O(N*M) Git re-reads.
      const [bindings, worktrees, root, allSessions] = await Promise.all([
        options.manager.listBindings({ workspaceId }),
        options.manager.listWorktrees({ workspaceId }),
        options.dsh.getWorkspace(workspaceId),
        options.dsh.listSessions(),
      ]);
      check(exec);
      const worktreesById = new Map(worktrees.map((record) => [record.worktreeId, record]));
      if (args.worktreeId !== undefined && !worktreesById.has(args.worktreeId))
        throw new Error('Worktree not found in the calling Workspace');
      const bindingsBySession = new Map<string, SessionBinding[]>();
      for (const binding of bindings) {
        const list = bindingsBySession.get(binding.sessionId);
        if (list) list.push(binding);
        else bindingsBySession.set(binding.sessionId, [binding]);
      }
      const candidates = allSessions.filter((session) => {
        const sessionBindings = bindingsBySession.get(session.sessionId) ?? [];
        return (
          (session.workspaceId === workspaceId || sessionBindings.length > 0) &&
          (session.workspaceId === undefined || session.workspaceId === workspaceId) &&
          (args.worktreeId === undefined ||
            sessionBindings.some((item) => item.worktreeId === args.worktreeId))
        );
      });
      // Preserve live-first ordering from DSH while prioritizing the calling Session.
      candidates.sort((left, right) => {
        if (left.sessionId === agent.session.id) return -1;
        if (right.sessionId === agent.session.id) return 1;
        return 0;
      });
      const inspect = async (session: DshSessionSummary) => {
        check(exec);
        const sessionBindings = bindingsBySession.get(session.sessionId) ?? [];
        const binding =
          (args.worktreeId === undefined
            ? undefined
            : sessionBindings.find((item) => item.worktreeId === args.worktreeId)) ??
          sessionBindings[0];
        const fallbackRecord = binding ? worktreesById.get(binding.worktreeId) : undefined;
        try {
          const record = await authorizeCandidate(
            session,
            workspaceId,
            sessionBindings,
            worktreesById,
            root,
            options.samePhysicalPath,
          );
          const snapshot = await options.sessions.snapshot(session.sessionId, exec.signal);
          check(exec);
          const value = readToolSession(
            session.sessionId,
            snapshot,
            latestToolSessionCursor(session.sessionId, snapshot),
          );
          return {
            sessionId: session.sessionId,
            worktreeId: binding?.worktreeId,
            branch: record?.branch,
            bindingStatus: binding?.status ?? 'main',
            cwd: session.cwd,
            status: value.status,
            title: typeof snapshot.values.title === 'string' ? snapshot.values.title : undefined,
          };
        } catch (error) {
          check(exec);
          return {
            sessionId: session.sessionId,
            worktreeId: binding?.worktreeId,
            branch: fallbackRecord?.branch,
            bindingStatus: binding?.status ?? 'main',
            status: 'unavailable',
            diagnostic: `Cannot inspect this Session: ${errorText(error).slice(0, 500)}. Other Sessions remain available.`,
          };
        }
      };

      const needle = args.query?.toLowerCase();
      if (needle === undefined) {
        const selected = candidates.slice(0, args.limit);
        const items = [];
        for (let index = 0; index < selected.length; index += SNAPSHOT_CONCURRENCY) {
          items.push(...await Promise.all(selected.slice(index, index + SNAPSHOT_CONCURRENCY).map(inspect)));
        }
        return {
          workspaceId,
          callerSessionId: agent.session.id,
          sessions: items,
          total: candidates.length,
          truncated: candidates.length > args.limit,
        };
      }

      const matched = [];
      for (let index = 0; index < candidates.length; index += SNAPSHOT_CONCURRENCY) {
        const batch = await Promise.all(candidates.slice(index, index + SNAPSHOT_CONCURRENCY).map(inspect));
        for (const item of batch) {
          if (
            item.sessionId.toLowerCase().includes(needle) ||
            item.worktreeId?.toLowerCase().includes(needle) === true ||
            item.branch?.toLowerCase().includes(needle) === true ||
            item.title?.toLowerCase().includes(needle) === true
          ) {
            matched.push(item);
          }
        }
      }
      return {
        workspaceId,
        callerSessionId: agent.session.id,
        sessions: matched.slice(0, args.limit),
        total: matched.length,
        truncated: matched.length > args.limit,
      };
    },
  );
}
