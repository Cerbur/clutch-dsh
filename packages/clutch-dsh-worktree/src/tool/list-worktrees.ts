import type { ToolContext } from './context.js';
import { workspace } from './inputs.js';
import * as output from './outputs.js';
import { errorText } from './context.js';

/** @deprecated Retained for existing Sessions; use `clutch_worktree_list` in new Sessions. */
export function registerListWorktrees(context: ToolContext): void {
  const { add, options, check, scope } = context;
  add(
    'clutch_list_worktrees',
    'Deprecated: use clutch_worktree_list in new Sessions. List managed Worktrees and local/fetched remote branches in the calling Workspace. Returns stable ids, paths, lifecycle and health; Git failures retain Worktrees with branchesUnavailable. Read-only; does not fetch. Use to choose a target or base, not to monitor delegated tasks.',
    workspace,
    output.object(
      {
        workspaceId: output.string,
        worktrees: output.array(output.worktree),
        branches: output.array(
          output.object(
            {
              name: output.string,
              ref: output.string,
              kind: { type: 'string', enum: ['local', 'remote'] },
              remote: output.string,
              isCurrent: output.boolean,
              checkedOut: output.boolean,
            },
            ['name', 'isCurrent', 'checkedOut'],
          ),
        ),
        branchesUnavailable: output.string,
      },
      ['workspaceId', 'worktrees'],
    ),
    async (args, exec) => {
      const workspaceId = await scope(args.workspaceId);
      const records = await options.manager.listWorktrees({ workspaceId });
      let branchFacts;
      try {
        branchFacts = { branches: await options.manager.listBranches({ workspaceId }) };
      } catch (error) {
        check(exec);
        branchFacts = { branchesUnavailable: errorText(error) };
      }
      check(exec);
      return {
        workspaceId,
        ...branchFacts,
        worktrees: records.map((record) => ({
          worktreeId: record.worktreeId,
          branch: record.branch,
          absolutePath: record.absolutePath,
          status: record.status,
          health: record.health,
          diskCleanup: record.diskCleanup,
          baseBranch: record.baseBranch,
          baseCommit: record.baseCommit,
        })),
      };
    },
  );
}
