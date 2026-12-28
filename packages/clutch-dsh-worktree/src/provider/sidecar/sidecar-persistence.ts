import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { CrossProcessMutationLock } from './mutation-lock.js';
import {
  type LockedSidecarStore,
  type SidecarMutation,
  type SidecarSnapshot,
  SIDECAR_SCHEMA_VERSION,
  WorktreeProviderError,
  providerError,
} from '../types.js';
import { corrupt, emptySnapshot, validateSidecarSnapshot } from './sidecar-schema.js';
import { syncDirectory, syncFile } from './sidecar-durability.js';

interface ReadSnapshot {
  readonly snapshot: SidecarSnapshot;
  readonly needsMigration: boolean;
}

/** Owns sidecar file paths, cross-process serialization, schema migration, and atomic disk I/O. */
export class SidecarPersistence {
  readonly pluginRoot: string;
  readonly worktreeRoot: string;
  readonly workspaceRoot: string;
  readonly lockRoot: string;
  readonly quarantineRoot: string;
  readonly createQuarantineRoot: string;

  private readonly dshHome: string;
  private readonly mutationLock: CrossProcessMutationLock;
  private readonly trustedWorktreeRoots?: () => Promise<readonly string[]>;

  constructor({ dshHome, signal, trustedWorktreeRoots }: {
    readonly dshHome: string;
    readonly signal?: AbortSignal;
    readonly trustedWorktreeRoots?: () => Promise<readonly string[]>;
  }) {
    if (!path.isAbsolute(dshHome)) {
      throw providerError('SIDECAR_UNAVAILABLE', 'DSH Home must be an absolute path', { dshHome });
    }
    this.dshHome = path.resolve(dshHome);
    this.pluginRoot = path.join(this.dshHome, 'clutch-dsh-worktree');
    this.worktreeRoot = path.join(this.pluginRoot, 'worktree');
    this.workspaceRoot = path.join(this.pluginRoot, 'workspaces');
    this.lockRoot = path.join(this.pluginRoot, 'locks');
    this.quarantineRoot = path.join(this.pluginRoot, 'cleanup-quarantine');
    this.createQuarantineRoot = path.join(this.pluginRoot, 'create-quarantine');
    this.mutationLock = new CrossProcessMutationLock({ lockRoot: this.lockRoot, signal });
    this.trustedWorktreeRoots = trustedWorktreeRoots;
  }

  private async trustedRoots(): Promise<readonly string[]> {
    return await this.trustedWorktreeRoots?.() ?? [];
  }

  getShardPath(workspaceId: string): string {
    return path.join(this.workspaceRoot, `${encodeURIComponent(workspaceId)}.json`);
  }

  async read(workspaceId: string): Promise<SidecarSnapshot> {
    return (await this.readSnapshot(workspaceId)).snapshot;
  }

  async runExclusive<T>(
    workspaceId: string,
    operation: (locked: LockedSidecarStore) => Promise<T>,
  ): Promise<T> {
    // Validate the lock/storage boundary before creating a lock directory. A
    // symlinked lock root must not become an alternate write location.
    await this.assertStorageBoundary();
    return this.mutationLock.run(`workspace:${workspaceId}`, async (lock) => {
      lock.assertHeld();
      const locked: LockedSidecarStore = {
        quarantinePendingCleanup: (operationId) => this.quarantinePending(workspaceId, operationId, 'clean-worktree', lock),
        quarantinePendingCreate: (operationId, confirmed) => {
          if (confirmed !== true) throw providerError('WORKTREE_RECOVERY_REQUIRED', 'Confirm that files and branch will be retained before cancelling creation', { workspaceId, operationId });
          return this.quarantinePending(workspaceId, operationId, 'create-worktree', lock);
        },
        read: async () => {
          lock.assertHeld();
          return (await this.readSnapshot(workspaceId)).snapshot;
        },
        mutate: async <Value>(mutation: (snapshot: SidecarSnapshot) => SidecarMutation<Value> | Promise<SidecarMutation<Value>>) => {
          lock.assertHeld();
          return this.mutateLocked(workspaceId, mutation, lock);
        },
      };
      return operation(locked);
    });
  }

  /** No Git/path probes: cancelling intent never attests to the checkout's identity or cleanup. */
  private async quarantinePending(
    workspaceId: string,
    operationId: string,
    kind: 'clean-worktree' | 'create-worktree',
    lock: { assertHeld(): void },
  ): Promise<void> {
    lock.assertHeld();
    if (typeof operationId !== 'string' || operationId.trim() === '') {
      throw providerError('WORKTREE_RECOVERY_REQUIRED', 'An exact pending operation ID is required', { workspaceId });
    }
    const current = await this.read(workspaceId);
    const pending = current.pendingOperation;
    const quarantineRoot = kind === 'create-worktree' ? this.createQuarantineRoot : this.quarantineRoot;
    const key = createHash('sha256').update(JSON.stringify([workspaceId, operationId])).digest('hex');
    const backupPath = path.join(quarantineRoot, `${key}.json`);
    let backup: SidecarSnapshot | undefined;
    try {
      if (!(await lstat(backupPath)).isFile()) throw new Error('Backup must be a regular file');
      backup = validateSidecarSnapshot(
        JSON.parse(await readFile(backupPath, 'utf8')),
        backupPath,
        this.worktreeRoot,
        SIDECAR_SCHEMA_VERSION,
        await this.trustedRoots(),
      );
      if (backup.workspaceId !== workspaceId || backup.pendingOperation?.id !== operationId ||
          backup.pendingOperation.type !== kind || backup.pendingOperation.phase !== 'recovery-needed') throw new Error('Backup identity mismatch');
    } catch (error) {
      if ((error as { code?: string }).code !== 'ENOENT') {
        throw providerError('SIDECAR_UNAVAILABLE', 'Unable to verify pending-operation quarantine backup', { workspaceId, operationId, backupPath, cause: String(error) });
      }
    }
    if (!pending && backup) {
      if (kind === 'create-worktree' && (current.repositoryFingerprint !== backup.repositoryFingerprint ||
          current.worktrees.some(item => item.worktreeId === backup.pendingOperation?.worktreeId) ||
          current.bindings.some(item => item.worktreeId === backup.pendingOperation?.worktreeId))) {
        throw providerError('WORKTREE_IDENTITY_CHANGED', 'Workspace identity changed after create quarantine', { workspaceId, operationId });
      }
      return; // A completed cancellation is safe to retry after restart.
    }
    const record = current.worktrees.find((item) => item.worktreeId === pending?.worktreeId);
    if (!pending || pending.id !== operationId || pending.type !== kind || pending.workspaceId !== workspaceId ||
        pending.phase !== 'recovery-needed' ||
        (kind === 'clean-worktree' && (!record || record.status !== 'removed' || record.diskCleanup === 'completed')) ||
        (kind === 'create-worktree' && (record || current.bindings.some(item => item.worktreeId === pending.worktreeId) ||
          current.worktrees.some(item => item.absolutePath === pending.targetPath || item.gitRootPath === pending.targetPath || (pending.type === 'create-worktree' && item.absolutePath === pending.workspacePath))))) {
      throw providerError('WORKTREE_RECOVERY_REQUIRED', 'Only the exact unresolved unrecorded create or archived cleanup intent can be cancelled', { workspaceId, operationId });
    }
    if (kind === 'create-worktree' && (!pending.repositoryFingerprint || pending.repositoryFingerprint !== current.repositoryFingerprint)) {
      throw providerError('WORKTREE_IDENTITY_CHANGED', 'Create journal and Workspace repository identities differ', { workspaceId, operationId });
    }
    if (backup && (backup.pendingOperation?.targetPath !== pending.targetPath ||
        backup.pendingOperation.worktreeId !== pending.worktreeId ||
        backup.pendingOperation.repositoryFingerprint !== pending.repositoryFingerprint)) {
      throw providerError('WORKTREE_IDENTITY_CHANGED', 'Quarantine backup does not match the pending operation', { workspaceId, operationId, backupPath });
    }
    if (kind === 'create-worktree' && backup && (backup.repositoryFingerprint !== current.repositoryFingerprint ||
        JSON.stringify(backup.pendingOperation) !== JSON.stringify(pending))) {
      throw providerError('WORKTREE_IDENTITY_CHANGED', 'Create quarantine backup does not match the exact intent', { workspaceId, operationId, backupPath });
    }
    if (backup) {
      // A prior rename may have succeeded before a directory-sync failure.
      try {
        await syncFile(backupPath);
        await syncDirectory(quarantineRoot);
        await syncDirectory(this.pluginRoot);
      } catch (error) {
        throw providerError('SIDECAR_UNAVAILABLE', 'Unable to sync quarantine backup', { workspaceId, operationId, backupPath, cause: String(error) });
      }
    }
    if (!backup) {
      // Preserve the complete original shard, including acquisition facts and bindings.
      // File fsync must succeed before retiring the journal; directory sync uses platform fallback.
      const temporaryPath = `${backupPath}.${randomUUID()}.tmp`;
      try {
        await mkdir(quarantineRoot, { recursive: true });
        await syncDirectory(this.pluginRoot);
        const raw = await readFile(this.getShardPath(workspaceId), 'utf8');
        await writeFile(temporaryPath, raw, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
        await syncFile(temporaryPath);
        lock.assertHeld();
        await rename(temporaryPath, backupPath);
        await syncDirectory(quarantineRoot);
      } catch (error) {
        throw providerError('SIDECAR_UNAVAILABLE', 'Unable to persist pending-operation quarantine backup', { workspaceId, operationId, backupPath, cause: String(error) });
      } finally {
        await unlink(temporaryPath).catch(() => undefined);
      }
    }
    await this.mutateLocked(workspaceId, (snapshot) => {
      if (snapshot.pendingOperation?.id !== operationId ||
          (kind === 'create-worktree' && (JSON.stringify(snapshot.pendingOperation) !== JSON.stringify(pending) ||
            snapshot.repositoryFingerprint !== current.repositoryFingerprint))) {
        throw providerError('WORKTREE_RECOVERY_REQUIRED', 'Pending intent changed during quarantine', { workspaceId, operationId });
      }
      const { pendingOperation: _pending, recoveryIssues, ...rest } = snapshot;
      void _pending;
      const remaining = recoveryIssues?.filter((issue) =>
        issue.operationId !== operationId || issue.worktreeId !== pending.worktreeId);
      return { snapshot: { ...rest, ...(remaining?.length ? { recoveryIssues: remaining } : {}) }, result: undefined };
    }, lock);
  }

  private async readSnapshot(workspaceId: string): Promise<ReadSnapshot> {
    await this.assertStorageBoundary();
    const shardPath = this.getShardPath(workspaceId);
    let text: string;
    try {
      text = await readFile(shardPath, 'utf8');
    } catch (error) {
      // ENOENT is an uninitialized state; other filesystem failures remain unavailable.
      if ((error as { readonly code?: string }).code === 'ENOENT') {
        return { snapshot: emptySnapshot(workspaceId), needsMigration: false };
      }
      throw providerError('SIDECAR_UNAVAILABLE', `Unable to read sidecar shard: ${shardPath}`, {
        path: shardPath,
        cause: String(error),
      });
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw providerError('SIDECAR_CORRUPT', `Unable to parse sidecar shard: ${shardPath}`, {
        path: shardPath,
        cause: String(error),
      });
    }
    const snapshot = validateSidecarSnapshot(
      parsed,
      shardPath,
      this.worktreeRoot,
      SIDECAR_SCHEMA_VERSION,
      await this.trustedRoots(),
    );
    if (snapshot.workspaceId !== workspaceId) {
      throw corrupt(shardPath, 'sidecar shard Workspace identity does not match its filename');
    }
    const parsedObject = parsed !== null && typeof parsed === 'object'
      ? parsed as { readonly repository?: unknown; readonly pendingOperation?: unknown }
      : undefined;
    const legacyRepositoryField = parsedObject?.repository !== undefined ||
      (parsedObject?.pendingOperation !== null &&
        typeof parsedObject?.pendingOperation === 'object' &&
        parsedObject.pendingOperation !== undefined &&
        'repository' in parsedObject.pendingOperation);
    return {
      snapshot,
      needsMigration: (parsed !== null && typeof parsed === 'object' &&
        (parsed as { readonly schemaVersion?: unknown }).schemaVersion !== snapshot.schemaVersion) ||
        legacyRepositoryField,
    };
  }

  async mutate<T>(
    workspaceId: string,
    mutation: (snapshot: SidecarSnapshot) => SidecarMutation<T> | Promise<SidecarMutation<T>>,
  ): Promise<T> {
    return this.runExclusive(workspaceId, async (locked) => {
      let current = await locked.read();
      if (current.pendingOperation === undefined && current.recoveryIssues && current.recoveryIssues.length > 0) {
        const remaining = current.recoveryIssues.filter((issue) => {
          const record = current.worktrees.find((w) => w.worktreeId === issue.worktreeId);
          const removable =
            issue.operationId === undefined &&
            issue.code === 'WORKTREE_RECOVERY_REQUIRED' &&
            record !== undefined &&
            record.diskCleanup !== 'completed' &&
            issue.worktreeId === record.worktreeId;
          return !removable;
        });
        if (remaining.length !== current.recoveryIssues.length) {
          await locked.mutate((snapshot) => {
            const { repository: _repository, recoveryIssues: _oldRecovery, ...stableFields } = snapshot;
            void _repository;
            void _oldRecovery;
            return {
              result: undefined,
              changed: true,
              snapshot: {
                ...stableFields,
                ...(remaining.length > 0 ? { recoveryIssues: remaining } : {}),
              },
            };
          });
          current = await locked.read();
        }
      }
      if (current.pendingOperation !== undefined || (current.recoveryIssues?.length ?? 0) > 0) {
        const operationId = current.pendingOperation?.id;
        throw providerError(
          'WORKTREE_RECOVERY_REQUIRED',
          operationId
            ? `Workspace has a pending Worktree operation: ${operationId}`
            : `Workspace has unresolved Worktree recovery issues: ${workspaceId}`,
          {
            workspaceId,
            ...(operationId ? { operationId } : {}),
            ...(current.recoveryIssues ? { recoveryCodes: current.recoveryIssues.map((issue) => issue.code) } : {}),
          },
        );
      }
      return locked.mutate(mutation);
    });
  }

  private async mutateLocked<T>(
    workspaceId: string,
    mutation: (snapshot: SidecarSnapshot) => SidecarMutation<T> | Promise<SidecarMutation<T>>,
    lock: { assertHeld(): void },
  ): Promise<T> {
    const current = await this.readSnapshot(workspaceId);
    const result = await mutation(current.snapshot);
    lock.assertHeld();
    const next = stripLegacyRepositoryFields(
      validateSidecarSnapshot(
        result.snapshot,
        this.getShardPath(workspaceId),
        this.worktreeRoot,
        SIDECAR_SCHEMA_VERSION,
        await this.trustedRoots(),
      ),
    );
    if (next.workspaceId !== workspaceId) {
      throw corrupt(this.getShardPath(workspaceId), 'sidecar mutation changed the Workspace identity');
    }
    const shouldWrite = result.changed !== false || current.needsMigration;
    if (shouldWrite) {
      await this.write({ ...next, revision: nextRevision(current.snapshot.revision, result.changed !== false) });
    }
    return result.result;
  }

  private async write(snapshot: SidecarSnapshot): Promise<void> {
    await this.assertStorageBoundary();
    const shardPath = this.getShardPath(snapshot.workspaceId);
    // 临时文件与目标 shard 位于同一目录，从而避免跨文件系统 rename；随机后缀防止并发残留碰撞。
    // The temporary file shares the shard directory to avoid a cross-filesystem
    // rename, and its random suffix prevents collisions with concurrent debris.
    const temporaryPath = `${shardPath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await mkdir(this.workspaceRoot, { recursive: true });
      await writeFile(temporaryPath, `${JSON.stringify(snapshot, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });
      await syncFile(temporaryPath);
      // Readers observe either the complete old file or complete new file.
      await rename(temporaryPath, shardPath);
      await syncDirectory(this.workspaceRoot);
    } catch (error) {
      throw providerError('SIDECAR_UNAVAILABLE', `Unable to atomically write sidecar shard: ${shardPath}`, {
        path: shardPath,
        temporaryPath,
        cause: String(error),
      });
    } finally {
      try {
        await unlink(temporaryPath);
      } catch (error) {
        if ((error as { readonly code?: string }).code !== 'ENOENT') {
          // Best-effort cleanup must not replace the original write result.
          void error;
        }
      }
    }
  }

  /* Reject critical storage parent directories that are themselves symlinks before every I/O. */
  private async assertStorageBoundary(): Promise<void> {
    for (const [pathname, label] of [
      [this.dshHome, 'DSH Home'],
      [this.pluginRoot, 'plugin sidecar root'],
      [this.worktreeRoot, 'Worktree root'],
      [this.workspaceRoot, 'Workspace shard root'],
      [this.lockRoot, 'Mutation lock root'],
      [this.quarantineRoot, 'Cleanup quarantine root'],
      [this.createQuarantineRoot, 'Create quarantine root'],
    ] as const) {
      try {
        if ((await lstat(pathname)).isSymbolicLink()) {
          throw providerError('SIDECAR_UNAVAILABLE', `${label} must not be a symlink: ${pathname}`, {
            path: pathname,
          });
        }
      } catch (error) {
        if ((error as { readonly code?: string }).code === 'ENOENT') continue;
        if (error instanceof WorktreeProviderError) throw error;
        throw providerError('SIDECAR_UNAVAILABLE', `Unable to inspect ${label}: ${pathname}`, {
          path: pathname,
          cause: String(error),
        });
      }
    }
  }
}

function stripLegacyRepositoryFields(snapshot: SidecarSnapshot): SidecarSnapshot {
  const { repository: _repository, pendingOperation, ...withoutRepository } = snapshot;
  void _repository;
  if (pendingOperation === undefined) return withoutRepository;
  const { repository: _pendingRepository, ...withoutPendingRepository } = pendingOperation;
  void _pendingRepository;
  return {
    ...withoutRepository,
    pendingOperation: withoutPendingRepository,
  };
}

function nextRevision(current: string, changed: boolean): string {
  if (!changed) return current;
  return (BigInt(current) + 1n).toString();
}
