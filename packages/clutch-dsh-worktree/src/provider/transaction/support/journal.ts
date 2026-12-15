import { gitWorktreeRoot } from '../../../contract/index.js';
import { randomUUID } from 'node:crypto';
import type { WorktreeRecord, WorktreeErrorDetails } from '../../../contract/index.js';
import { createRepositoryFingerprint } from '../../git/repository-fingerprint.js';
import type {
  CleanWorktreePendingOperation,
  PendingOperation,
  RecoveryIssue,
  RepositoryIdentity,
} from '../../types.js';
import type {
  CreateWorktreeTransactionInput,
  RemoveWorktreeTransactionInput,
  CleanWorktreeTransactionInput,
} from '../types.js';
import { WorktreeProviderError, providerError } from '../../types.js';

export function removeRecoveryIssue(
  issues: readonly RecoveryIssue[] | undefined,
  operationId: string,
  worktreeId?: string,
): readonly RecoveryIssue[] {
  return (issues ?? []).filter(
    (issue) =>
      issue.operationId !== operationId &&
      (worktreeId === undefined || issue.worktreeId !== worktreeId),
  );
}

export function recoveryError(
  message: string,
  details: WorktreeErrorDetails = {},
): WorktreeProviderError {
  return providerError('WORKTREE_RECOVERY_REQUIRED', message, details);
}

/** Preserve the first failure while a secondary reconciliation probe may also fail. */
export function failureDetails(error: unknown, stage: string): WorktreeErrorDetails {
  const code = error !== null && typeof error === 'object' && 'code' in error ? error.code : undefined;
  const details = error instanceof WorktreeProviderError ? error.details : {};
  return {
    ...details,
    cause: String(error).slice(0, 4096),
    causeCode: details.causeCode ?? (typeof code === 'string' ? code : 'GIT_OPERATION_FAILED'),
    stage,
  };
}

export function normalizeGitError(
  operation: string,
  workspaceRoot: string,
  targetPath: string,
  error: unknown,
): WorktreeProviderError {
  if (error instanceof WorktreeProviderError) return error;
  return providerError('GIT_OPERATION_FAILED', `Git ${operation} failed: ${String(error)}`, {
    operation,
    workspaceRoot,
    targetPath,
  });
}

export function recordForCreate(input: CreateWorktreeTransactionInput): WorktreeRecord {
  return {
    worktreeId: input.worktreeId,
    workspaceId: input.workspaceId,
    absolutePath: input.workspacePath ?? input.targetPath,
    ...(input.workspacePath === undefined || input.workspacePath === input.targetPath ? {} : { gitRootPath: input.targetPath }),
    branch: input.targetBranch,
    createdAt: new Date().toISOString(),
    ...(input.baseBranch === undefined ? {} : { baseBranch: input.baseBranch }),
    ...(input.baseCommit !== undefined ? { baseCommit: input.baseCommit } : {}),
    source: 'plugin',
    status: 'active',
  };
}

export function pendingCreate(
  input: CreateWorktreeTransactionInput,
  repository: RepositoryIdentity,
): PendingOperation {
  return {
    id: randomUUID(),
    type: 'create-worktree',
    phase: 'executing',
    workspaceId: input.workspaceId,
    worktreeId: input.worktreeId,
    targetPath: input.targetPath,
    ...(input.workspacePath === undefined ? {} : { workspacePath: input.workspacePath }),
    branch: input.targetBranch,
    ...(input.baseBranch !== undefined ? { baseBranch: input.baseBranch } : {}),
    ...(input.newBranch !== undefined ? { baseRef: input.baseBranch ?? `${input.baseCommit}^{commit}` } : {}),
    ...(input.baseCommit !== undefined ? { baseCommit: input.baseCommit } : {}),
    repositoryFingerprint: createRepositoryFingerprint(repository),
    startedAt: new Date().toISOString(),
  };
}

export function pendingRemove(
  input: RemoveWorktreeTransactionInput,
  record: WorktreeRecord,
  repository: RepositoryIdentity,
): PendingOperation {
  return {
    id: randomUUID(),
    type: 'remove-worktree',
    phase: 'executing',
    workspaceId: input.workspaceId,
    worktreeId: input.worktreeId,
    targetPath: gitWorktreeRoot(record),
    branch: record.branch,
    source: record.source,
    repositoryFingerprint: createRepositoryFingerprint(repository),
    startedAt: new Date().toISOString(),
  };
}

export function pendingClean(
  input: CleanWorktreeTransactionInput,
  record: WorktreeRecord,
  repository: RepositoryIdentity,
): CleanWorktreePendingOperation {
  return {
    id: randomUUID(),
    type: 'clean-worktree',
    phase: 'executing',
    workspaceId: input.workspaceId,
    worktreeId: input.worktreeId,
    targetPath: gitWorktreeRoot(record),
    branch: record.branch,
    source: record.source,
    repositoryFingerprint: createRepositoryFingerprint(repository),
    startedAt: new Date().toISOString(),
  };
}
