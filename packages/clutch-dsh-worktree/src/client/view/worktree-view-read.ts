import { worktreeNotifications } from '../surface/notification-center.js';
import type {
  BranchRecord,
  SessionBinding,
  WorktreeManager,
  WorktreeRecord,
  WorkspaceCheckout,
  WorktreeSessionState,
} from '../../contract/index.js';
import { toWorktreeViewError, type ReportId, type WorktreeViewError } from './worktree-view-errors.js';

export type WorktreeGitReadiness =
  | { readonly status: 'ready' }
  | { readonly status: 'workspaceMissing'; readonly error: WorktreeViewError }
  | { readonly status: 'gitNotInstalled'; readonly error: WorktreeViewError }
  | { readonly status: 'noRepository'; readonly error: WorktreeViewError }
  | { readonly status: 'noInitialCommit'; readonly error: WorktreeViewError }
  | { readonly status: 'noLocalBranch' };

export interface WorktreeViewData {
  readonly checkout?: WorkspaceCheckout;
  readonly worktrees: readonly WorktreeRecord[];
  readonly branches: readonly BranchRecord[];
  readonly currentBranch?: string | null;
  readonly bindings: readonly SessionBinding[];
  /** Shared instructions for the browser-local Main projection. */
  readonly mainInstructions: string;
  readonly readiness: WorktreeGitReadiness;
}

export interface WorktreeWorkspaceView extends WorktreeViewData {
  readonly workspaceId: string;
  /** Browser-only membership covered when this Surface read started. */
  readonly knownSessionIds?: readonly string[];
}

export interface WorktreeViewReader {
  /** Correlate one admission with its notification; false requests an authoritative fallback. */
  beginSessionChange?(workspaceId: string, changeId: string):
    (state?: WorktreeSessionState, minimumRevision?: string) => boolean;
  /** Begin a new notification replay boundary without clearing ready Workspace caches. */
  resetChangeIds(): void;

  /** Mark one Workspace stale for the next generation. */
  invalidate(workspaceId: string, options?: {
    readonly reuseInFlight?: boolean;
    readonly changeId?: string;
  }): void;

  /** Return one complete Workspace view, sharing its current generation. */
  read(workspaceId: string, options?: { readonly current?: boolean; readonly signal?: AbortSignal }): Promise<WorktreeWorkspaceView>;

  /** Read exactly this ordered set; duplicate IDs share one read. */
  readMany(workspaceIds: readonly string[]): Promise<readonly WorktreeWorkspaceView[]>;

  /**
   * Return the last complete projection for immediate presentation. It may be
   * stale, so callers must still revalidate it in the background.
   */
  peek?(workspaceId: string): WorktreeWorkspaceView | undefined;

  /** True when a complete non-stale projection was loaded within `maxAgeMs`. */
  isFresh?(workspaceId: string, maxAgeMs: number): boolean;

  /** Make cache entries and late callbacks inert. */
  dispose(): void;
}

interface WorktreeViewReaderEntry {
  generation: number;
  knownSessionIds?: readonly string[];
  readonly changeIds: Set<string>;
  stale: boolean;
  view?: WorktreeWorkspaceView;
  /** Full projection read time; partial Session updates must not renew it. */
  loadedAt?: number;
  sessionRevision?: string;
  sessionChanges?: Map<string, { generation: number; base?: WorktreeWorkspaceView }>;
  missingReportIds?: ReportId[];
  inFlight?: {
    generation: number;
    promise: Promise<WorktreeWorkspaceView>;
  };
}

/** Merge one freshly read Workspace projection without clearing other ready views. */
export function mergeWorktreeView(
  views: readonly WorktreeWorkspaceView[],
  nextView: WorktreeWorkspaceView,
): readonly WorktreeWorkspaceView[] {
  const index = views.findIndex((view) => view.workspaceId === nextView.workspaceId);
  if (index === -1) return [...views, nextView];
  const merged = [...views];
  merged[index] = nextView;
  return merged;
}

/** Merge explicit Workspace updates while preserving current order and ready references. */
export function mergeWorktreeViews(
  existing: readonly WorktreeWorkspaceView[],
  workspaceIds: readonly string[],
  updates: readonly WorktreeWorkspaceView[],
): readonly WorktreeWorkspaceView[] {
  const byWorkspaceId = new Map(existing.map((view) => [view.workspaceId, view]));
  for (const update of updates) byWorkspaceId.set(update.workspaceId, update);
  return [...new Set(workspaceIds)].flatMap((workspaceId) => {
    const view = byWorkspaceId.get(workspaceId);
    return view === undefined ? [] : [view];
  });
}

export interface WorktreeModalViewLoader {
  invalidate(): void;
  load(
    workspaceId: string,
    onSuccess: (view: WorktreeWorkspaceView) => void,
    onError: (error: WorktreeViewError) => void,
    onRetiredError?: (error: WorktreeViewError) => void,
  ): Promise<void>;
}

const workspacePathChangeSequences = new WeakMap<object, number>();
let nextWorkspacePathChangeSequence = 0;

/**
 * Return a deterministic change id tied to one published Workspace snapshot object.
 * Multiple subscribers observing the same store emission compute the same id so
 * `viewReader.invalidate` deduplicates cleanly while later edits (including round-trips)
 * produce a fresh object and sequence number.
 */
export function workspacePathChangeId(workspace: object, workspaceId: string): string {
  let sequence = workspacePathChangeSequences.get(workspace);
  if (sequence === undefined) {
    nextWorkspacePathChangeSequence += 1;
    sequence = nextWorkspacePathChangeSequence;
    workspacePathChangeSequences.set(workspace, sequence);
  }
  return `workspace-path:${workspaceId}:${sequence}`;
}

/** Reuse the previous ID snapshot when DSH republishes equivalent Workspace items. */
export function stableWorkspaceIds(
  previous: readonly string[],
  next: readonly string[],
): readonly string[] {
  if (previous.length !== next.length) return next;
  for (let index = 0; index < previous.length; index += 1) {
    if (previous[index] !== next[index]) return next;
  }
  return previous;
}

/** Keep only the most recently started Worktree surface refresh authoritative. */
export function createWorktreeRefreshGuard() {
  let latestGeneration = 0;
  const begin = (): number => {
    latestGeneration += 1;
    return latestGeneration;
  };
  const isCurrent = (generation: number): boolean => generation === latestGeneration;
  const invalidate = (): void => {
    latestGeneration += 1;
  };

  return {
    begin,
    isCurrent,
    invalidate,
    async run<T>(
      load: () => Promise<T>,
      onSuccess: (value: T) => void,
      onError: (error: unknown) => void,
      onRetiredError?: (error: unknown) => void,
    ): Promise<void> {
      const generation = begin();
      let value: T;
      try {
        value = await load();
      } catch (error) {
        if (!isCurrent(generation)) {
          onRetiredError?.(error);
          return;
        }
        onError(error);
        return;
      }
      if (!isCurrent(generation)) return;
      onSuccess(value);
    },
  };
}

/** Prefer the branch checked out by the DSH Workspace, then fall back to any local branch. */
export function selectDefaultBaseBranch(branches: readonly BranchRecord[]): string {
  const branch = branches.find((branch) => branch.kind !== 'remote' && branch.isCurrent)
    ?? branches.find((branch) => branch.kind !== 'remote') ?? branches[0];
  return branch?.ref ?? branch?.name ?? '';
}

/** Keep a valid user choice across branch-list refreshes, otherwise choose the current branch. */
export function reconcileBaseBranchSelection(
  selectedBranch: string,
  branches: readonly BranchRecord[],
): string {
  if (branches.some((branch) => (branch.ref ?? branch.name) === selectedBranch)) return selectedBranch;
  // The picker resolves unique legacy aliases for presentation. An ambiguous name
  // remains unselected until the user explicitly chooses a complete ref.
  if (branches.some((branch) => branch.name === selectedBranch ||
      (branch.kind === 'remote' && 'remotes/' + branch.name === selectedBranch))) return selectedBranch;
  return selectDefaultBaseBranch(branches);
}

/** Return copyable, read-only setup commands for a Git readiness state. */
export function worktreeSetupCommands(
  status: WorktreeGitReadiness['status'],
): readonly string[] {
  switch (status) {
    case 'workspaceMissing':
      return [];
    case 'gitNotInstalled':
      return [];
    case 'noRepository':
      return [
        'git init',
        'printf "# README\\n" > README.md',
        'git add README.md',
        'git commit -m "Initial commit"',
      ];
    case 'noInitialCommit':
      return [
        'printf "# README\\n" > README.md',
        'git add README.md',
        'git commit -m "Initial commit"',
      ];
    case 'noLocalBranch':
      return ['git switch -c main'];
    case 'ready':
      return [];
  }
}

function readinessFromBranchError(error: unknown): WorktreeGitReadiness | undefined {
  const viewError = toWorktreeViewError(error);
  // 只有确认根目录缺失才降级为 workspaceMissing；未知 Workspace、无效或无法解析的
  // root 继续以自身错误语义上抛，不被误报成目录缺失。
  // Only a confirmed-missing root degrades to workspaceMissing; an unknown Workspace and an
  // invalid or unresolvable root keep their own error semantics instead of being misreported.
  if (viewError.code === 'WORKSPACE_ROOT_MISSING') {
    return { status: 'workspaceMissing', error: viewError };
  }
  if (viewError.code === 'GIT_NOT_INSTALLED') {
    return { status: 'gitNotInstalled', error: viewError };
  }
  if (viewError.code === 'WORKSPACE_NOT_GIT_REPOSITORY') {
    return { status: 'noRepository', error: viewError };
  }
  if (viewError.code === 'WORKTREE_REQUIRES_INITIAL_COMMIT') {
    return { status: 'noInitialCommit', error: viewError };
  }
  return undefined;
}

/** Share complete Workspace reads without allowing stale generations to repopulate the cache. */
export function createWorktreeViewReader(
  manager: WorktreeManager,
  sessionIdsForWorkspace?: (workspaceId: string) => readonly string[] | {
    readonly sessionIds: readonly string[];
    readonly pending: boolean;
  },
): WorktreeViewReader {
  const entries = new Map<string, WorktreeViewReaderEntry>();
  let disposed = false;
  let active = 0;
  const queue: Array<() => void> = [];
  const schedule = <T>(operation: () => Promise<T>): Promise<T> => new Promise((resolve, reject) => {
    const start = () => {
      active += 1;
      let result: Promise<T>;
      try { result = operation(); }
      catch (error) { result = Promise.reject(error); }
      result.then(resolve, reject).finally(() => {
        active -= 1;
        queue.shift()?.();
      });
    };
    if (active < 3) start();
    else queue.push(start);
  });

  const entryFor = (workspaceId: string): WorktreeViewReaderEntry => {
    const current = entries.get(workspaceId);
    if (current !== undefined) return current;
    const created: WorktreeViewReaderEntry = { generation: 0, stale: false, changeIds: new Set() };
    entries.set(workspaceId, created);
    return created;
  };

  const read = (workspaceId: string): Promise<WorktreeWorkspaceView> => {
    if (disposed) return Promise.reject(new Error('Worktree view reader disposed'));
    const entry = entryFor(workspaceId);
    if (!entry.stale && entry.view !== undefined) return Promise.resolve(entry.view);
    if (entry.inFlight?.generation === entry.generation) return entry.inFlight.promise;

    const generation = entry.generation;
    let knownSessionIds: readonly string[] | undefined;
    const promise = schedule(() => {
      if (disposed) return Promise.reject(new Error('Worktree view reader disposed'));
      const membership = sessionIdsForWorkspace?.(workspaceId);
      if (membership !== undefined) {
        if ('sessionIds' in membership) {
          // Incomplete native replay cannot retract previously verified coverage.
          // Capture only members present before this binding read starts.
          knownSessionIds = membership.pending
            ? [...new Set([...(entry.knownSessionIds ?? []), ...membership.sessionIds])]
            : membership.sessionIds.slice();
        } else knownSessionIds = membership.slice();
      }
      return loadWorktreeView(manager, workspaceId);
    })
      .then((data) => {
        const isCurrent = !disposed && entries.get(workspaceId) === entry && entry.generation === generation;
        let readiness = data.readiness;
        if (readiness.status === 'workspaceMissing') {
          const reported = worktreeNotifications.reportError(readiness.error, {
            ...(isCurrent ? {} : { origin: 'retired' }),
            context: workspaceId,
          });
          readiness = { status: 'workspaceMissing', error: reported };
          if (isCurrent) (entry.missingReportIds ??= []).push(reported.reportId);
        }
        const view: WorktreeWorkspaceView = {
          workspaceId,
          ...data,
          readiness,
          ...(knownSessionIds === undefined ? {} : { knownSessionIds }),
        };
        if (isCurrent) {
          if (view.readiness.status !== 'workspaceMissing' && entry.missingReportIds?.length) {
            for (const reportId of entry.missingReportIds) worktreeNotifications.resolve(reportId);
            entry.missingReportIds = undefined;
          }
          entry.view = view;
          entry.knownSessionIds = knownSessionIds;
          entry.stale = false;
          entry.loadedAt = Date.now();
        }
        return view;
      })
      .finally(() => {
        if (entry.inFlight?.promise === promise) entry.inFlight = undefined;
      });
    entry.inFlight = { generation, promise };
    return promise;
  };

  return {
    beginSessionChange(workspaceId, changeId) {
      const entry = entryFor(workspaceId);
      const ticket = { generation: entry.generation, base: entry.stale ? undefined : entry.view };
      (entry.sessionChanges ??= new Map()).set(changeId, ticket);
      return (state, minimumRevision = '0') => {
        if (disposed || entry.sessionChanges?.get(changeId) !== ticket) return false;
        entry.sessionChanges.delete(changeId);
        if (!state || !ticket.base || state.workspaceId !== workspaceId ||
            entry.generation !== ticket.generation || !/^\d+$/u.test(state.revision) ||
            BigInt(state.revision) < BigInt(minimumRevision) ||
            BigInt(state.revision) < BigInt(entry.sessionRevision ?? '0')) {
          // An uncertain write or an unrelated notification must never leave a
          // suppressed notification's pre-commit cache authoritative.
          entry.generation += 1;
          entry.stale = true;
          entry.view = undefined;
          entry.loadedAt = undefined;
          return false;
        }
        entry.generation += 1; // Retire reads started before the commit.
        entry.sessionRevision = state.revision;
        entry.changeIds.add(changeId);
        if (entry.changeIds.size > 128) entry.changeIds.delete(entry.changeIds.values().next().value!);
        const target = state.target;
        entry.view = { ...ticket.base, bindings: state.bindings,
          worktrees: target === undefined ? ticket.base.worktrees : [
            ...ticket.base.worktrees.filter((record) => record.worktreeId !== target.worktreeId), target,
          ] };
        // Preserve existing Worktree ordering when replacing its projection.
        if (target && ticket.base.worktrees.some((record) => record.worktreeId === target.worktreeId)) {
          entry.view = { ...entry.view, worktrees: ticket.base.worktrees.map((record) =>
            record.worktreeId === target.worktreeId ? target : record) };
        }
        entry.stale = false;
        // Session state does not refresh Local HEAD or unrelated Worktrees.
        // Keep the full projection's original age for mode-entry revalidation.
        return true;
      };
    },
    resetChangeIds(): void {
      if (disposed) return;
      // Admission identities deduplicate only within one connection. Replayed
      // changes must retire even completed reads from before the reconnect.
      for (const entry of entries.values()) { entry.changeIds.clear(); entry.sessionChanges?.clear(); }
    },
    invalidate(workspaceId, options): void {
      if (disposed) return;
      const entry = entryFor(workspaceId);
      // Interleaved notifications/completions may reuse a newer mutation's read.
      // Bound identities per Workspace to the Host's admission capacity.
      const changeId = options?.changeId;
      if (changeId !== undefined && entry.sessionChanges?.has(changeId)) return;
      if (changeId !== undefined && entry.changeIds.has(changeId)) return;
      // Read-only menu opens may share a current read. Mutations must retire it.
      if (options?.reuseInFlight && entry.inFlight?.generation === entry.generation) return;
      if (changeId === undefined) {
        // Unknown-scope/recovery reads cannot establish that admission finished.
        entry.changeIds.clear();
      } else {
        entry.changeIds.add(changeId);
        if (entry.changeIds.size > 128) entry.changeIds.delete(entry.changeIds.values().next().value!);
      }
      entry.generation += 1;
      entry.stale = true;
      // Keep the retired projection only for `peek`: `read` never serves it
      // while stale, so immediate presentation cannot suppress revalidation.
      entry.loadedAt = undefined;
    },
    read(workspaceId, options) {
      if (!options?.current) return read(workspaceId);
      const followCurrent = async (): Promise<WorktreeWorkspaceView> => {
        for (;;) {
          // Cancel only this consumer's follow-up reads, never another consumer's shared RPC.
          options.signal?.throwIfAborted();
          if (disposed) throw new Error('Worktree view reader disposed');
          const entry = entryFor(workspaceId);
          const generation = entry.generation;
          let view: WorktreeWorkspaceView;
          try {
            view = await read(workspaceId);
          } catch (error) {
            if (disposed || generation === entry.generation) throw error;
            options.signal?.throwIfAborted();
            continue;
          }
          options.signal?.throwIfAborted();
          if (disposed) throw new Error('Worktree view reader disposed');
          if (!entry.stale && entry.view === view) return view;
        }
      };
      return followCurrent();
    },
    readMany(workspaceIds): Promise<readonly WorktreeWorkspaceView[]> {
      const uniqueIds = [...new Set(workspaceIds)];
      return Promise.all(uniqueIds.map((workspaceId) => read(workspaceId)));
    },
    peek(workspaceId) {
      if (disposed) return undefined;
      return entries.get(workspaceId)?.view;
    },
    isFresh(workspaceId, maxAgeMs) {
      if (disposed || !Number.isFinite(maxAgeMs) || maxAgeMs < 0) return false;
      const entry = entries.get(workspaceId);
      if (entry === undefined || entry.view === undefined || entry.stale) return false;
      if (entry.view.readiness.status === 'workspaceMissing') return false;
      if (entry.loadedAt === undefined) return false;
      return Date.now() - entry.loadedAt <= maxAgeMs;
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      entries.clear();
    },
  };
}

/** Read Worktree, Git readiness/HEAD, binding, and Workspace-root Main projections. */
export async function loadWorktreeView(
  manager: WorktreeManager,
  workspaceId: string,
): Promise<WorktreeViewData> {
  if (manager.readWorkspaceNavigation) {
    let navigation;
    let unsupported = false;
    try {
      navigation = await manager.readWorkspaceNavigation({ workspaceId });
    } catch (error) {
      if (toWorktreeViewError(error).code !== 'WORKTREE_NAVIGATION_UNSUPPORTED') throw error;
      unsupported = true;
    }
    if (!unsupported) {
      const { gitState, ...snapshot } = navigation!;
      if (!gitState.ok) {
        const readiness = readinessFromBranchError(gitState.error);
        if (!readiness) throw gitState.error;
        return { ...snapshot, branches: [], readiness };
      }
      return { ...snapshot, branches: [], currentBranch: gitState.value.currentBranch,
        readiness: snapshot.checkout?.currentHead === undefined
          ? { status: 'noLocalBranch' } : { status: 'ready' } };
    }
  }
  const [worktreesResult, branchesResult, bindingsResult, mainInstructionsResult, checkoutResult] =
    await Promise.allSettled([
      manager.listWorktrees({ workspaceId }),
      typeof manager.getWorkspaceGitState === 'function'
        ? manager.getWorkspaceGitState({ workspaceId })
        : manager.listBranches({ workspaceId }),
      manager.listBindings({ workspaceId }),
      typeof manager.getWorktreeInstructions === 'function'
        ? manager.getWorktreeInstructions({ workspaceId, worktreeId: `main:${workspaceId}` })
        : Promise.resolve(''),
      Promise.resolve().then(() => manager.getWorkspaceCheckout?.({ workspaceId })),
    ]);

  if (worktreesResult.status === 'rejected') throw worktreesResult.reason;
  if (bindingsResult.status === 'rejected') throw bindingsResult.reason;
  if (mainInstructionsResult.status === 'rejected') throw mainInstructionsResult.reason;
  if (branchesResult.status === 'rejected') {
    const readiness = readinessFromBranchError(branchesResult.reason);
    if (readiness === undefined) throw branchesResult.reason;
    return {
      worktrees: worktreesResult.value,
      branches: [],
      bindings: bindingsResult.value,
      mainInstructions: mainInstructionsResult.value,
      readiness,
    };
  }

  const checkout = checkoutResult.status === 'fulfilled' ? checkoutResult.value : undefined;
  const state = branchesResult.status === 'fulfilled' ? branchesResult.value : [];
  const branches = Array.isArray(state) ? state as readonly BranchRecord[] : [];
  const currentBranch = Array.isArray(state)
    ? branches.find((branch) => branch.isCurrent)?.name
    : (state as { currentBranch: string | null }).currentBranch;
  return {
    ...(checkout !== undefined ? { checkout } : {}),
    worktrees: worktreesResult.value,
    branches,
    ...(currentBranch === undefined ? {} : { currentBranch }),
    bindings: bindingsResult.value,
    mainInstructions: mainInstructionsResult.value,
    readiness: branches.length > 0 || checkout?.currentHead !== undefined
      ? { status: 'ready' }
      : { status: 'noLocalBranch' },
  };
}

/** Isolate modal-target callbacks while sharing the Client Workspace reader. */
export function createWorktreeModalViewLoader(
  reader: WorktreeViewReader,
): WorktreeModalViewLoader {
  const guard = createWorktreeRefreshGuard();
  return {
    invalidate: guard.invalidate,
    load(workspaceId, onSuccess, onError, onRetiredError) {
      return guard.run(
        () => reader.read(workspaceId, { current: true }),
        onSuccess,
        (error) => onError(toWorktreeViewError(error)),
        onRetiredError === undefined ? undefined : (error) => onRetiredError(toWorktreeViewError(error)),
      );
    },
  };
}

/** Load one independent projection per DSH Workspace for the flat sidebar hierarchy. */
export async function loadWorktreeViews(
  manager: WorktreeManager,
  workspaceIds: readonly string[],
): Promise<readonly WorktreeWorkspaceView[]> {
  return Promise.all(workspaceIds.map(async (workspaceId) => ({
    workspaceId,
    ...(await loadWorktreeView(manager, workspaceId)),
  })));
}

/** Hide DSH-archived Sessions from the browser-local Worktree projection. */
export function filterArchivedSessionIds(
  sessionIds: readonly string[],
  archivedSessionIds: readonly string[],
): readonly string[] {
  return sessionIds.filter((sessionId) => !archivedSessionIds.includes(sessionId));
}
