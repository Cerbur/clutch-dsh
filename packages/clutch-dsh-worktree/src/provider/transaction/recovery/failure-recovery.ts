import { readBranchFacts, localBranchExists } from '../../git/branches.js';
import type { GitBranchWorktreeInfo } from '../../types.js';
import { gitWorktreeRoot } from '../../../contract/index.js';
import type { WorktreeRecord } from '../../../contract/index.js';
import type {
  GitWorktreeInfo,
  LockedSidecarStore,
  PendingOperation,
  RepositoryIdentity,
} from '../../types.js';
import type {
  CreateWorktreeTransactionInput,
  RemoveWorktreeTransactionInput,
  CleanWorktreeTransactionInput,
} from '../types.js';
import { pathExists } from '../support/paths.js';
import { recoveryError, normalizeGitError, failureDetails } from '../support/journal.js';
import { findExactWorktree } from '../support/inspection.js';
import {
  publishCreated,
  publishCleaned,
  publishRemoved,
  clearPending,
  markRecovery,
} from '../support/publication.js';
import type { TransactionDependencies } from '../dependencies.js';

export async function reconcileCreateFailure(
  dependencies: Pick<TransactionDependencies, 'git'>,
  options: {
    readonly locked: LockedSidecarStore;
    readonly input: CreateWorktreeTransactionInput;
    readonly record: WorktreeRecord;
    readonly pending: PendingOperation;
    readonly repository: RepositoryIdentity;
    readonly gitRoot: string;
    readonly error: unknown;
  },
): Promise<WorktreeRecord> {
  const originalFailure = { ...failureDetails(options.error, 'reconcile-create-failure'), phase: options.pending.phase, operation: 'create-worktree' };
  let exact: GitWorktreeInfo | undefined;
  try {
    const live = await dependencies.git.listWorktrees(options.gitRoot);
    exact = await findExactWorktree(live, options.input.targetPath, options.input.targetBranch);
  } catch (inspectionError) {
    await markRecovery(options.locked, options.pending, 'WORKTREE_RECOVERY_REQUIRED');
    throw recoveryError(`Unable to inspect Git after create failure: ${options.input.targetPath}`, {
      workspaceId: options.input.workspaceId,
      operationId: options.pending.id,
      targetPath: options.input.targetPath,
      ...originalFailure,
      inspectionCause: String(inspectionError).slice(0, 4096),
      inspectionStage: 'reconcile-create-inspection',
    });
  }
  if (exact && exact.detached !== true) {
    // A captured acquisition commit is never replaced. Only a record that could
    // not capture one (adapter without resolveCommit) adopts the live HEAD from
    // this same failure window.
    const record = options.record.baseCommit !== undefined || exact.headCommit === undefined
      ? options.record
      : { ...options.record, baseCommit: exact.headCommit };
    await publishCreated(
      dependencies,
      options.locked,
      options.pending.id,
      record,
      options.repository,
    );
    return record;
  }
  let branches: readonly GitBranchWorktreeInfo[];
  try {
    branches = await readBranchFacts(dependencies.git, options.gitRoot);
  } catch (inspectionError) {
    await markRecovery(options.locked, options.pending, 'WORKTREE_RECOVERY_REQUIRED');
    throw recoveryError(
      `Unable to inspect branches after create failure: ${options.input.targetPath}`,
      {
        workspaceId: options.input.workspaceId,
        operationId: options.pending.id,
        targetPath: options.input.targetPath,
        ...originalFailure,
        inspectionCause: String(inspectionError).slice(0, 4096),
        inspectionStage: 'reconcile-create-inspection',
      },
    );
  }
  const branchAmbiguous =
    options.pending.type === 'create-worktree' &&
    options.pending.baseRef !== undefined &&
    localBranchExists(branches, options.pending.branch);
  let targetExists: boolean;
  try {
    targetExists = await pathExists(options.input.targetPath);
  } catch (inspectionError) {
    await markRecovery(options.locked, options.pending, 'WORKTREE_RECOVERY_REQUIRED');
    throw recoveryError(
      `Unable to inspect the Worktree path after create failure: ${options.input.targetPath}`,
      {
        workspaceId: options.input.workspaceId,
        operationId: options.pending.id,
        targetPath: options.input.targetPath,
        ...originalFailure,
        inspectionCause: String(inspectionError).slice(0, 4096),
        inspectionStage: 'reconcile-create-inspection',
      },
    );
  }
  if (!branchAmbiguous && !targetExists) {
    await clearPending(options.locked, options.pending.id);
    throw normalizeGitError(
      'create worktree',
      options.input.workspaceRoot,
      options.input.targetPath,
      options.error,
    );
  }
  await markRecovery(options.locked, options.pending, 'WORKTREE_RECOVERY_REQUIRED');
  throw recoveryError(
    `Git create failed with an unreconciled Worktree: ${options.input.targetPath}`,
    {
      workspaceId: options.input.workspaceId,
      operationId: options.pending.id,
      targetPath: options.input.targetPath,
      ...originalFailure,
      targetExists,
      branchAmbiguous,
      branch: options.pending.branch,
    },
  );
}

export async function reconcileRemoveFailure(
  dependencies: Pick<TransactionDependencies, 'git'>,
  options: {
    readonly locked: LockedSidecarStore;
    readonly input: RemoveWorktreeTransactionInput;
    readonly record: WorktreeRecord;
    readonly pending: PendingOperation;
    readonly repository: RepositoryIdentity;
    readonly gitRoot: string;
    readonly error: unknown;
  },
): Promise<void> {
  let live: readonly GitWorktreeInfo[];
  try {
    live = await dependencies.git.listWorktrees(options.gitRoot);
  } catch (inspectionError) {
    await markRecovery(options.locked, options.pending, 'WORKTREE_RECOVERY_REQUIRED');
    throw recoveryError(
      `Unable to inspect Git after remove failure: ${gitWorktreeRoot(options.record)}`,
      {
        workspaceId: options.input.workspaceId,
        operationId: options.pending.id,
        targetPath: gitWorktreeRoot(options.record),
        cause: String(inspectionError),
      },
    );
  }
  if (await findExactWorktree(live, gitWorktreeRoot(options.record), options.record.branch)) {
    await clearPending(options.locked, options.pending.id);
    throw normalizeGitError(
      'remove worktree',
      options.input.workspaceRoot,
      gitWorktreeRoot(options.record),
      options.error,
    );
  }
  let targetExists: boolean;
  try {
    targetExists = await pathExists(gitWorktreeRoot(options.record));
  } catch (inspectionError) {
    await markRecovery(options.locked, options.pending, 'WORKTREE_RECOVERY_REQUIRED');
    throw recoveryError(
      `Unable to inspect the Worktree path after remove failure: ${gitWorktreeRoot(options.record)}`,
      {
        workspaceId: options.input.workspaceId,
        operationId: options.pending.id,
        targetPath: gitWorktreeRoot(options.record),
        cause: String(inspectionError),
      },
    );
  }
  if (!targetExists) {
    await publishRemoved(
      options.locked,
      options.pending.id,
      options.record.worktreeId,
      options.repository,
    );
    return;
  }
  await markRecovery(options.locked, options.pending, 'WORKTREE_IDENTITY_CHANGED');
  throw recoveryError(
    `Git remove failed with an unreconciled Worktree: ${gitWorktreeRoot(options.record)}`,
    {
      workspaceId: options.input.workspaceId,
      operationId: options.pending.id,
      targetPath: gitWorktreeRoot(options.record),
    },
  );
}

export async function reconcileCleanFailure(
  dependencies: Pick<TransactionDependencies, 'git'>,
  options: {
    readonly locked: LockedSidecarStore;
    readonly input: CleanWorktreeTransactionInput;
    readonly record: WorktreeRecord;
    readonly pending: PendingOperation;
    readonly repository: RepositoryIdentity;
    readonly gitRoot: string;
    readonly error: unknown;
  },
): Promise<void> {
  let live: readonly GitWorktreeInfo[];
  try {
    live = await dependencies.git.listWorktrees(options.gitRoot);
  } catch (inspectionError) {
    await markRecovery(options.locked, options.pending, 'WORKTREE_RECOVERY_REQUIRED');
    throw recoveryError(
      `Unable to inspect Git after clean failure: ${gitWorktreeRoot(options.record)}`,
      {
        workspaceId: options.input.workspaceId,
        operationId: options.pending.id,
        targetPath: gitWorktreeRoot(options.record),
        cause: String(inspectionError),
      },
    );
  }
  if (await findExactWorktree(live, gitWorktreeRoot(options.record), options.record.branch)) {
    await clearPending(options.locked, options.pending.id);
    throw normalizeGitError(
      'clean worktree',
      options.input.workspaceRoot,
      gitWorktreeRoot(options.record),
      options.error,
    );
  }
  let targetExists: boolean;
  try {
    targetExists = await pathExists(gitWorktreeRoot(options.record));
  } catch (inspectionError) {
    await markRecovery(options.locked, options.pending, 'WORKTREE_RECOVERY_REQUIRED');
    throw recoveryError(
      `Unable to inspect the Worktree path after clean failure: ${gitWorktreeRoot(options.record)}`,
      {
        workspaceId: options.input.workspaceId,
        operationId: options.pending.id,
        targetPath: gitWorktreeRoot(options.record),
        cause: String(inspectionError),
      },
    );
  }
  if (!targetExists) {
    await publishCleaned(
      options.locked,
      options.pending.id,
      options.input.worktreeId,
      options.repository,
    );
    return;
  }
  await markRecovery(options.locked, options.pending, 'WORKTREE_IDENTITY_CHANGED');
  throw recoveryError(
    `Git clean failed with an unreconciled Worktree: ${gitWorktreeRoot(options.record)}`,
    {
      workspaceId: options.input.workspaceId,
      operationId: options.pending.id,
      targetPath: gitWorktreeRoot(options.record),
    },
  );
}
