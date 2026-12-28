import { readBranchFacts, localBranchExists } from '../../git/branches.js';
import type { GitBranchWorktreeInfo } from '../../types.js';
import { isWorktreeGitCommit, type WorktreeRecord } from '../../../contract/index.js';
import { createRepositoryFingerprint } from '../../git/repository-fingerprint.js';
import type { GitWorktreeInfo, LockedSidecarStore } from '../../types.js';
import type { RecoverWorktreesInput } from '../types.js';
import { pathExists } from '../support/paths.js';
import { recoveryError, failureDetails } from '../support/journal.js';
import { withShardLock } from '../support/locking.js';
import { resolveRepository, findExactWorktree } from '../support/inspection.js';
import { cleanLegacyObservations, assertRepositoryCompatible } from '../support/admission.js';
import { assertRecoverableCreatePath } from '../support/path-safety.js';
import { publishCreated, publishCleaned, clearPending, markRecovery } from '../support/publication.js';
import type { TransactionDependencies } from '../dependencies.js';
import { WorktreeProviderError, providerError } from '../../types.js';

type RecoveryDependencies = Pick<TransactionDependencies, 'dshHome' | 'git' | 'repositoryLock' | 'sidecar' | 'trustedWorktreeRoots'>;

export async function recoverWorktreeTransaction(
  dependencies: RecoveryDependencies,
  input: RecoverWorktreesInput,
): Promise<void> {
  return withShardLock(dependencies, input.workspaceId, async (locked) => {
    try {
      await recoverLocked(dependencies, input, locked);
    } catch (error) {
      // Offer explicit cancellation using facts from the same lock epoch.
      if (input.quarantineOperationId === undefined && error instanceof WorktreeProviderError) {
        const pending = (await locked.read()).pendingOperation;
        if ((pending?.type === 'clean-worktree' || pending?.type === 'create-worktree') && pending.phase === 'recovery-needed') {
          throw providerError(error.code, error.message, {
            ...error.details, workspaceId: input.workspaceId, quarantineOperationId: pending.id,
            quarantineOperationType: pending.type, targetPath: pending.targetPath, branch: pending.branch,
          });
        }
      }
      throw error;
    }
  });
}

async function recoverLocked(
  dependencies: RecoveryDependencies,
  input: RecoverWorktreesInput,
  locked: LockedSidecarStore,
): Promise<void> {
  if (input.quarantineOperationId !== undefined) {
    const pending = (await locked.read()).pendingOperation;
    if (pending?.type === 'create-worktree' || (!pending && input.quarantineConfirmed === true)) {
      if (!locked.quarantinePendingCreate) {
        throw recoveryError('Sidecar does not support durable create quarantine', { workspaceId: input.workspaceId });
      }
      await locked.quarantinePendingCreate(input.quarantineOperationId, input.quarantineConfirmed === true);
    } else {
      if (!locked.quarantinePendingCleanup) {
        throw recoveryError('Sidecar does not support durable cleanup quarantine', { workspaceId: input.workspaceId });
      }
      await locked.quarantinePendingCleanup(input.quarantineOperationId);
    }
    return;
  }
  await cleanLegacyObservations(locked);
  await dependencies.git.validateRepository(input.workspaceRoot);
  const repository = await resolveRepository(dependencies, input.workspaceRoot);
  return dependencies.repositoryLock.run(
    `repository:${createRepositoryFingerprint(repository.identity)}`,
    async (lock) => {
      lock.assertHeld();
      const gitRoot = repository.identity.topLevel;
      const current = await locked.read();
      assertRepositoryCompatible(current, repository.identity, input.workspaceId, true);
      const pending = current.pendingOperation;
      let live: readonly GitWorktreeInfo[];
      try {
        live = await dependencies.git.listWorktrees(gitRoot);
      } catch (inspectionError) {
        if (pending) await markRecovery(locked, pending, 'WORKTREE_RECOVERY_REQUIRED');
        throw recoveryError(`Unable to inspect Git during Worktree recovery`, {
          workspaceId: input.workspaceId,
          ...(pending ? { operationId: pending.id } : {}),
          ...failureDetails(inspectionError, 'recover-inspection'),
        });
      }

      // Without a journal there is no interrupted mutation to recover. Missing
      // registrations remain runtime repair facts, including active records.
      if (!pending) return;
      const pendingFingerprint =
        pending.repositoryFingerprint ??
        (pending.repository ? createRepositoryFingerprint(pending.repository) : undefined);
      if (pendingFingerprint !== createRepositoryFingerprint(repository.identity)) {
        await markRecovery(locked, pending, 'WORKTREE_IDENTITY_CHANGED');
        throw providerError(
          'WORKTREE_IDENTITY_CHANGED',
          'Pending operation belongs to another repository',
          {
            workspaceId: input.workspaceId,
            operationId: pending.id,
          },
        );
      }

      if (pending.type === 'create-worktree') {
        try {
          await assertRecoverableCreatePath(dependencies, pending, input.workspaceRoot, repository.identity.topLevel);
        } catch (error) {
          await markRecovery(locked, pending, 'WORKTREE_IDENTITY_CHANGED');
          if (error instanceof WorktreeProviderError) throw error;
          throw recoveryError(
            `Unable to validate the pending Worktree path: ${pending.targetPath}`,
            {
              workspaceId: input.workspaceId,
              operationId: pending.id,
              targetPath: pending.targetPath,
              ...failureDetails(error, 'recover-create-path'),
            },
          );
        }
        const exact = await findExactWorktree(live, pending.targetPath, pending.branch);
        if (exact && exact.detached !== true) {
          const record: WorktreeRecord = {
            worktreeId: pending.worktreeId,
            workspaceId: input.workspaceId,
            absolutePath: pending.workspacePath ?? pending.targetPath,
            ...(pending.workspacePath === undefined || pending.workspacePath === pending.targetPath ? {} : { gitRootPath: pending.targetPath }),
            branch: pending.branch,
            createdAt: pending.startedAt,
            ...(pending.baseBranch !== undefined
              ? { baseBranch: pending.baseBranch }
              : pending.baseRef?.endsWith('^{commit}') && isWorktreeGitCommit(pending.baseRef.slice(0, -9))
              ? {}
              : { baseBranch: pending.baseRef ?? pending.branch }),
            // The journaled acquisition commit is immutable and always wins.
            // Recovery may run long after the interrupted create, so the live
            // Worktree HEAD can already have advanced past the acquisition point.
            ...(pending.baseCommit ?? exact.headCommit
              ? { baseCommit: pending.baseCommit ?? exact.headCommit }
              : {}),
            source: 'plugin',
            status: 'active',
          };
          await publishCreated(dependencies, locked, pending.id, record, repository.identity);
          return;
        }
        let branches: readonly GitBranchWorktreeInfo[];
        try {
          branches = await readBranchFacts(dependencies.git, gitRoot);
        } catch (inspectionError) {
          await markRecovery(locked, pending, 'WORKTREE_RECOVERY_REQUIRED');
          throw recoveryError(`Unable to inspect branches during pending create recovery`, {
            workspaceId: input.workspaceId,
            operationId: pending.id,
            targetPath: pending.targetPath,
            ...failureDetails(inspectionError, 'recover-inspection'),
          });
        }
        const ambiguousNewBranch =
          pending.baseRef !== undefined && localBranchExists(branches, pending.branch);
        let pendingTargetExists: boolean;
        try {
          pendingTargetExists = await pathExists(pending.targetPath);
        } catch (inspectionError) {
          await markRecovery(locked, pending, 'WORKTREE_RECOVERY_REQUIRED');
          throw recoveryError(
            `Unable to inspect the pending Worktree path: ${pending.targetPath}`,
            {
              workspaceId: input.workspaceId,
              operationId: pending.id,
              targetPath: pending.targetPath,
              ...failureDetails(inspectionError, 'recover-inspection'),
            },
          );
        }
        if (!ambiguousNewBranch && !pendingTargetExists) {
          await clearPending(locked, pending.id);
          return;
        }
        await markRecovery(locked, pending, 'WORKTREE_RECOVERY_REQUIRED');
        throw recoveryError(`Unable to reconcile pending create: ${pending.targetPath}`, {
          workspaceId: input.workspaceId,
          operationId: pending.id,
          targetPath: pending.targetPath,
          branch: pending.branch,
          stage: 'recover-create',
          phase: pending.phase,
          targetExists: pendingTargetExists,
          branchAmbiguous: ambiguousNewBranch,
        });
      }

      const exact = await findExactWorktree(live, pending.targetPath, pending.branch);
      let pendingTargetExists: boolean;
      try {
        pendingTargetExists = await pathExists(pending.targetPath);
      } catch (inspectionError) {
        await markRecovery(locked, pending, 'WORKTREE_RECOVERY_REQUIRED');
        throw recoveryError(
          `Unable to inspect the pending Worktree path: ${pending.targetPath}`,
          {
            workspaceId: input.workspaceId,
            operationId: pending.id,
            targetPath: pending.targetPath,
            ...failureDetails(inspectionError, 'recover-inspection'),
          },
        );
      }
      if (
        pending.type === 'clean-worktree' &&
        pending.phase === 'recovery-needed' &&
        !exact &&
        !pendingTargetExists
      ) {
        throw recoveryError('Clean operation lacks sufficient completion evidence', {
          workspaceId: input.workspaceId,
          operationId: pending.id,
          worktreeId: pending.worktreeId,
        });
      }
      if (!exact && !pendingTargetExists) {
        await publishCleaned(locked, pending.id, pending.worktreeId, repository.identity);
        return;
      }
      if (exact) {
        await clearPending(locked, pending.id);
        return;
      }
      await markRecovery(locked, pending, 'WORKTREE_IDENTITY_CHANGED');
      throw providerError(
        'WORKTREE_IDENTITY_CHANGED',
        `Unable to reconcile pending ${pending.type}: ${pending.targetPath}`,
        {
          workspaceId: input.workspaceId,
          operationId: pending.id,
          targetPath: pending.targetPath,
        },
      );
    },
  );
}
