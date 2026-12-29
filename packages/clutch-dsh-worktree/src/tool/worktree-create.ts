import { z } from 'zod';
import type { ToolContext } from './context.js';
import { maxUtf16, text } from './inputs.js';
import * as output from './outputs.js';
import { defaultBase, errorText } from './context.js';

const createArgs = z
  .object({
    name: text.describe(
      'New Git branch name to create, e.g. feature/demo; not a filesystem path or Worktree id.',
    ),
    baseBranch: text
      .optional()
      .describe(
        'Local or fetched remote base branch. Omitted/null captures the caller’s healthy Worktree HEAD or Workspace root HEAD, including detached HEAD; never assumes main.',
      ),
    instructions: maxUtf16(z.string(), 32000)
      .optional()
      .describe('Shared Worktree instructions stored for Sessions in this Worktree; omitted/null/empty saves none.'),
  })
  .strict();

export function registerWorktreeCreate(context: ToolContext): void {
  const { add, agent, options, check, scope } = context;
  add(
    'clutch_worktree_create',
    'Create a managed Git Worktree and branch in the calling Workspace; uncommitted files stay in the source checkout. Returns workspaceId, worktreeId, branch name, absolutePath, baseCommit, optional baseBranch and instructionsSaved. Creates no Session: follow with clutch_worktree_spawn to start work inside it. If instructionsSaved is false, the Worktree still exists; repair its instructions instead of recreating the branch.',
    createArgs,
    output.object(
      {
        workspaceId: output.string,
        worktreeId: output.string,
        name: output.string,
        absolutePath: output.string,
        baseBranch: output.string,
        baseCommit: output.string,
        instructionsSaved: output.boolean,
        error: output.string,
        correction: output.string,
      },
      ['workspaceId', 'worktreeId', 'name', 'absolutePath', 'instructionsSaved'],
    ),
    async ({ name, baseBranch, instructions = '' }, exec) => {
      const workspaceId = await scope();
      const base =
        baseBranch === undefined
          ? await defaultBase(agent.session.id, workspaceId, options)
          : undefined;
      check(exec);
      const record =
        base === undefined
          ? await options.manager.createWorktree({
              workspaceId,
              branch: baseBranch!,
              newBranch: name,
            })
          : await options.manager.createWorktreeAtCommit({
              workspaceId,
              baseBranch: base.branch,
              baseCommit: base.commit,
              newBranch: name,
            });
      let error: string | undefined;
      try {
        check(exec);
        if (instructions)
          await options.manager.updateWorktreeInstructions({
            workspaceId,
            worktreeId: record.worktreeId,
            instructions,
            expectedInstructions: '',
          });
      } catch (cause) {
        exec.signal.throwIfAborted();
        error = errorText(cause).slice(0, 700);
      }
      options.changed(workspaceId, record.worktreeId);
      return {
        workspaceId,
        worktreeId: record.worktreeId,
        name: record.branch,
        absolutePath: record.absolutePath,
        baseBranch: record.baseBranch,
        baseCommit: record.baseCommit,
        instructionsSaved: error === undefined,
        ...(error === undefined
          ? {}
          : {
              error,
              correction:
                'The Worktree already exists. Save its instructions through Worktree management using this worktreeId; do not create the branch again.',
            }),
      };
    },
  );
}
