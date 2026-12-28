import { gitWorktreeRoot } from '../../../contract/index.js';
import path from 'node:path';
import { lstat } from 'node:fs/promises';
import type { WorktreeRecord } from '../../../contract/index.js';
import type { PendingOperation } from '../../types.js';
import type { CreateWorktreeTransactionInput } from '../types.js';
import { isMissing } from './paths.js';
import { assertGeneratedPath, generatedPathAncestors } from '../../generated-path.js';
import type { TransactionDependencies } from '../dependencies.js';
import { providerError } from '../../types.js';

export function assertGeneratedTarget(
  dependencies: Pick<TransactionDependencies, 'dshHome' | 'trustedWorktreeRoots'>,
  input: CreateWorktreeTransactionInput,
  repositoryRoot = input.workspaceRoot,
): Promise<void> {
  return assertGeneratedTargetAsync(dependencies, input, repositoryRoot);
}

async function assertGeneratedTargetAsync(
  dependencies: Pick<TransactionDependencies, 'dshHome' | 'trustedWorktreeRoots'>,
  input: CreateWorktreeTransactionInput,
  repositoryRoot: string,
): Promise<void> {
  const trustedRoots = await dependencies.trustedWorktreeRoots?.() ?? [];
  if (
    !path.isAbsolute(input.targetPath) ||
    !generatedPathAncestors(dependencies.dshHome, input.workspaceRoot, input.targetPath, repositoryRoot, trustedRoots)
  ) {
    throw providerError(
      'WORKTREE_STATE_CONFLICT',
      'Generated Worktree path is outside the managed boundary',
      {
        workspaceId: input.workspaceId,
        targetPath: input.targetPath,
      },
    );
  }
}

export async function assertSafeRemovalPath(
  dependencies: Pick<TransactionDependencies, 'dshHome' | 'trustedWorktreeRoots'>,
  record: WorktreeRecord,
  workspaceRoot: string,
  repositoryRoot = workspaceRoot,
): Promise<void> {
  const targetPath = path.resolve(gitWorktreeRoot(record));
  if (record.source === 'plugin') {
    const trustedRoots = await dependencies.trustedWorktreeRoots?.() ?? [];
    await assertGeneratedPath(dependencies.dshHome, workspaceRoot, targetPath, true, repositoryRoot, trustedRoots);
    return;
  }

  // Imported records are canonicalized at registration time. Refusing a
  // symlink here prevents a later path replacement from redirecting Git's
  // destructive command to an unrelated directory.
  await assertNotSymlink(targetPath, record);
}

export async function assertRecoverableCreatePath(
  dependencies: Pick<TransactionDependencies, 'dshHome' | 'trustedWorktreeRoots'>,
  pending: Extract<PendingOperation, { readonly type: 'create-worktree' }>,
  workspaceRoot: string,
  repositoryRoot = workspaceRoot,
): Promise<void> {
  const trustedRoots = await dependencies.trustedWorktreeRoots?.() ?? [];
  await assertGeneratedPath(
    dependencies.dshHome,
    workspaceRoot,
    path.resolve(pending.targetPath),
    true,
    repositoryRoot,
    trustedRoots,
  );
}

export async function assertNotSymlink(pathname: string, record: WorktreeRecord): Promise<void> {
  try {
    if ((await lstat(pathname)).isSymbolicLink()) {
      throw providerError('WORKTREE_IDENTITY_CHANGED', `Worktree path is a symlink: ${pathname}`, {
        worktreeId: record.worktreeId,
        targetPath: gitWorktreeRoot(record),
      });
    }
  } catch (error) {
    if (isMissing(error)) return;
    throw error;
  }
}
