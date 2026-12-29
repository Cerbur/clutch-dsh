import { z } from 'zod';
import type { ToolContext } from './context.js';
import { maxUtf16, text, prompt, worktreeModel } from './inputs.js';
import * as output from './outputs.js';
import { available } from './context.js';
import { worktreeCollaborationContract } from './guidance.js';
import { dispatchWorktreeSession } from '../host/dispatch-session.js';

const spawnArgs = z
  .object({
    worktreeId: text.describe(
      'Active, healthy managed Worktree id from clutch_worktree_create or clutch_worktree_list.',
    ),
    prompt: prompt.describe(
      'Self-contained task prompt with goal, context, acceptance criteria, checks, and what to report back via clutch_worktree_send (the spawned Session sees your Session id automatically); delivered verbatim as an Agent relay.',
    ),
    model: worktreeModel.optional(),
    title: maxUtf16(text, 200)
      .optional()
      .describe('Optional title for the new Session; omitted/null keeps the native title.'),
  })
  .strict();

export function registerWorktreeSpawn(context: ToolContext): void {
  const { add, agent, options, check, scope } = context;
  add(
    'clutch_worktree_spawn',
    `Create, bind and start a new Session in an active healthy managed Worktree in this Workspace, delivering the initial task as an Agent relay. Returns workspaceId, worktreeId, branch, absolutePath, sessionId, status, model and requestId after admission, not task completion. Validates the inherited or overridden model before creation; the spawned Session receives this Worktree’s enabled tools and can message back freely via clutch_worktree_send. Partial failures retain the Session: repair its stage or continue with clutch_worktree_send instead of spawning duplicates. ${worktreeCollaborationContract}`,
    spawnArgs,
    output.object(
      {
        workspaceId: output.string,
        worktreeId: output.string,
        branch: output.string,
        absolutePath: output.string,
        sessionId: output.string,
        status: {
          type: 'string',
          enum: [
            'dispatched',
            'binding-failed',
            'model-failed',
            'title-failed',
            'prompt-failed',
            'reporting-failed',
          ],
        },
        model: output.model,
        requestId: output.string,
        error: output.string,
        correction: output.string,
      },
      ['workspaceId', 'worktreeId', 'branch', 'absolutePath', 'sessionId', 'status', 'model', 'requestId'],
    ),
    async (args, exec) => {
      const workspaceId = await scope();
      const matches = (await options.manager.listWorktrees({ workspaceId })).filter(
        (record) => record.status === 'active' && record.worktreeId === args.worktreeId,
      );
      if (matches.length !== 1 || !available(matches[0]))
        throw new Error('Worktree must identify one active, healthy managed Worktree');
      const record = matches[0];
      const selected = await options.sessions.validateModel(
        args.model ?? (await options.sessions.currentModel(agent.session.id, exec.signal)),
        exec.signal,
      );
      check(exec);
      const result = await dispatchWorktreeSession({
        record,
        manager: options.manager,
        sessions: options.sessions,
        model: selected,
        prompt: args.prompt,
        sender: agent,
        title: args.title,
        signal: exec.signal,
        check: () => check(exec),
        prepare: async (sessionId) => {
          if (!context.prepareSpawnedChild)
            throw new Error('Spawned Session tool preparation is unavailable');
          await context.prepareSpawnedChild(sessionId, exec);
        },
      });
      const { sessionId, requestId, status, error } = result;
      options.changed(workspaceId, record.worktreeId);
      return {
        workspaceId,
        worktreeId: record.worktreeId,
        branch: record.branch,
        absolutePath: record.absolutePath,
        sessionId,
        status,
        model: selected,
        requestId,
        ...(error === undefined
          ? {}
          : {
              error,
              correction: `Session ${sessionId} already exists (${status}). Repair that stage or message it with clutch_worktree_send instead of spawning another duplicate Session.`,
            }),
      };
    },
  );
}
