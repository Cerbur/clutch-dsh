import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { ToolContext } from './context.js';
import { text, prompt } from './inputs.js';
import * as output from './outputs.js';
import { authorize, errorText } from './context.js';
import { worktreeCollaborationContract } from './guidance.js';

const sendArgs = z
  .object({
    sessionId: text.describe(
      'Target Session id in this Workspace from clutch_worktree_spawn, clutch_worktree_sessions or an incoming Agent relay. Requires native membership and valid binding/cwd (healthy archived Worktrees allowed); cannot target the calling Session itself.',
    ),
    prompt: prompt.describe(
      'Nonblank message text delivered verbatim to the target Session—task instructions, review feedback, clarifying questions, progress updates, or final results with verification evidence.',
    ),
    mode: z
      .enum(['queue', 'steer'])
      .default('queue')
      .describe(
        'Delivery timing: queue starts or queues the next turn; steer injects at the nearest step boundary. Omitted/null defaults to queue.',
      ),
  })
  .strict();

export function registerWorktreeSend(context: ToolContext): void {
  const { add, agent, options, check, scope } = context;
  add(
    'clutch_worktree_send',
    `Send an Agent relay message to another Session in the calling Workspace for open bidirectional multi-turn collaboration with no per-task message limit. Returns workspaceId, sessionId, requestId, mode and status (admitted or prompt-failed) after admission, not a reply or task completion. Use clutch_worktree_spawn to start a new Session in a Worktree. ${worktreeCollaborationContract}`,
    sendArgs,
    output.object(
      {
        workspaceId: output.string,
        sessionId: output.string,
        requestId: output.string,
        accepted: { const: true, type: 'boolean' },
        status: { type: 'string', enum: ['admitted', 'prompt-failed'] },
        error: output.string,
        correction: output.string,
        mode: { type: 'string', enum: ['queue', 'steer'] },
      },
      ['workspaceId', 'sessionId', 'requestId', 'status', 'mode'],
    ),
    async (args, exec) => {
      if (args.sessionId === agent.session.id) {
        throw Object.assign(
          new Error('Cannot send a message to the calling Session itself'),
          { code: 'SELF_MESSAGE_FORBIDDEN' },
        );
      }
      const workspaceId = await scope();
      await authorize(args.sessionId, workspaceId, options, true);
      check(exec);
      const requestId = `clutch-worktree:${randomUUID()}`;
      const identity = { workspaceId, sessionId: args.sessionId, requestId, mode: args.mode };
      try {
        await options.sessions.sendAgentMessage(
          {
            sender: agent,
            sessionId: args.sessionId,
            requestId,
            mode: args.mode,
            content: [{ type: 'text', text: args.prompt }],
          },
          exec.signal,
        );
        return { ...identity, status: 'admitted', accepted: true };
      } catch (error) {
        exec.signal.throwIfAborted();
        return {
          ...identity,
          status: 'prompt-failed',
          error: errorText(error).slice(0, 700),
          correction:
            'Verify the target Session status with clutch_worktree_sessions before sending again so you do not duplicate already-queued work.',
        };
      }
    },
  );
}
