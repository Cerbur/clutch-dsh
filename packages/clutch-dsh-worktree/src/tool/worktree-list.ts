import { z } from 'zod';
import type { ToolContext } from './context.js';
import { boundedInt, text } from './inputs.js';
import * as output from './outputs.js';
import { errorText } from './context.js';

const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 200;

const listArgs = z
  .object({
    includeBranches: z
      .boolean()
      .default(false)
      .describe(
        'Include local and fetched remote branch candidates (read-only, no fetch). Omitted/null defaults to false so listing stays fast and compact.',
      ),
    includeArchived: z
      .boolean()
      .default(false)
      .describe(
        'Include archived or removed Worktrees in addition to active ones. Omitted/null defaults to false.',
      ),
    query: text
      .optional()
      .describe(
        'Optional case-insensitive substring filter matching Worktree branch/worktreeId (and branch names/refs when includeBranches is true). Omitted/null returns unfiltered matches up to limit.',
      ),
    limit: boundedInt(1, MAX_LIST_LIMIT)
      .default(DEFAULT_LIST_LIMIT)
      .describe(
        `Maximum number of Worktrees (and branches when includeBranches is true) to return; integer from 1 to ${MAX_LIST_LIMIT}. Omitted/null defaults to ${DEFAULT_LIST_LIMIT}.`,
      ),
  })
  .strict();

function branchRank(branch: { readonly isCurrent: boolean; readonly kind?: 'local' | 'remote' }): number {
  if (branch.isCurrent) return 0;
  if (branch.kind !== 'remote') return 1;
  return 2;
}

export function registerWorktreeList(context: ToolContext): void {
  const { add, options, check, scope } = context;
  add(
    'clutch_worktree_list',
    'List managed Worktrees in the calling Workspace (active only by default) with optional branch discovery. Returns workspaceId, bounded worktrees, totalWorktrees and truncated, plus local-first branches, totalBranches and branchesTruncated only when includeBranches is true (Git failures retain Worktrees with branchesUnavailable). Read-only; never fetches remotes. Use query or limit to narrow large repositories.',
    listArgs,
    output.object(
      {
        workspaceId: output.string,
        worktrees: output.array(output.worktree),
        totalWorktrees: output.integer,
        truncated: output.boolean,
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
        totalBranches: output.integer,
        branchesTruncated: output.boolean,
        branchesUnavailable: output.string,
      },
      ['workspaceId', 'worktrees', 'totalWorktrees', 'truncated'],
    ),
    async (args, exec) => {
      const workspaceId = await scope();
      const needle = args.query?.toLowerCase();
      const records = await options.manager.listWorktrees({ workspaceId });
      check(exec);
      const filteredWorktrees = records.filter((record) => {
        if (!args.includeArchived && record.status !== 'active') return false;
        if (needle === undefined) return true;
        return (
          record.branch.toLowerCase().includes(needle) ||
          record.worktreeId.toLowerCase().includes(needle)
        );
      });
      const visibleWorktrees = filteredWorktrees.slice(0, args.limit);
      let branchFacts: Record<string, unknown> = {};
      if (args.includeBranches) {
        try {
          const branches = await options.manager.listBranches({ workspaceId });
          check(exec);
          const matchedBranches = branches
            .filter(
              (branch) =>
                needle === undefined ||
                branch.name.toLowerCase().includes(needle) ||
                branch.ref?.toLowerCase().includes(needle) === true,
            )
            .sort((left, right) => branchRank(left) - branchRank(right));
          branchFacts = {
            branches: matchedBranches.slice(0, args.limit),
            totalBranches: matchedBranches.length,
            branchesTruncated: matchedBranches.length > args.limit,
          };
        } catch (error) {
          check(exec);
          branchFacts = { branchesUnavailable: errorText(error) };
        }
      }
      return {
        workspaceId,
        worktrees: visibleWorktrees.map((record) => ({
          worktreeId: record.worktreeId,
          branch: record.branch,
          absolutePath: record.absolutePath,
          status: record.status,
          health: record.health,
          diskCleanup: record.diskCleanup,
          baseBranch: record.baseBranch,
          baseCommit: record.baseCommit,
        })),
        totalWorktrees: filteredWorktrees.length,
        truncated: filteredWorktrees.length > args.limit,
        ...branchFacts,
      };
    },
  );
}
