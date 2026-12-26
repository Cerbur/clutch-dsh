import type {
  createSnapshotStore as dshCreateSnapshotStore,
  SnapshotStore,
} from '@deepseek-ai/dsh-client-store';

/** Browser-local storage identity; never sent to DSH or the plugin sidecar. */
export const WORKTREE_EXPAND_STATE_STORAGE_KEY = 'clutch-dsh-worktree.expand-state';

/** Persisted structural exceptions and workspace expansion mode; absent IDs are expanded. */
export interface WorktreeExpandState {
  collapsedWorkspaceIds: Record<string, true>;
  collapsedMainWorkspaceIds: Record<string, true>;
  collapsedWorktreeIds: Record<string, true>;
  /** Allow keeping multiple Workspaces expanded at once; omitted defaults to single-Workspace mode. */
  allowMultipleWorkspaces?: true;
}

/** The browser-facing mutation set for the expand-state store. */
export interface WorktreeExpandStateActions {
  toggleWorkspace: (workspaceId: string) => void;
  /** Open one Workspace and collapse every other known Workspace. */
  openWorkspaceExclusive: (workspaceId: string, workspaceIds: readonly string[]) => void;
  /** Toggle whether multiple Workspaces may stay expanded simultaneously. */
  setAllowMultipleWorkspaces: (allow: boolean) => void;
  toggleMain: (workspaceId: string) => void;
  toggleWorktree: (worktreeId: string) => void;
  collapseAll: (
    workspaceIds: readonly string[],
    worktreeIds?: readonly string[],
    mainWorkspaceIds?: readonly string[],
  ) => void;
  retain: (workspaceIds: readonly string[], worktreeIds: readonly string[]) => void;
}

/** Observable expand state plus browser-facing actions. */
export interface WorktreeExpandStateStore extends SnapshotStore<WorktreeExpandState> {
  readonly actions: WorktreeExpandStateActions;
}

/**
 * The public rc.1 SnapshotStore factory consumed by this browser-local state.
 * Client entry passes DSH's `createSnapshotStore` here so this state remains
 * independent from the concrete DSH UI runtime.
 */
export type SnapshotStoreFactory = typeof dshCreateSnapshotStore;

function emptyState(): WorktreeExpandState {
  return {
    collapsedWorkspaceIds: {},
    collapsedMainWorkspaceIds: {},
    collapsedWorktreeIds: {},
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeIds(value: unknown): Record<string, true> {
  if (!isRecord(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter(([id, collapsed]) => id.length > 0 && collapsed === true),
  ) as Record<string, true>;
}

/** Turn any persisted JSON value into the current state shape. */
export function normalizeWorktreeExpandState(value: unknown): WorktreeExpandState {
  const source = isRecord(value) ? value : {};
  return {
    collapsedWorkspaceIds: normalizeIds(source.collapsedWorkspaceIds),
    collapsedMainWorkspaceIds: normalizeIds(source.collapsedMainWorkspaceIds),
    collapsedWorktreeIds: normalizeIds(source.collapsedWorktreeIds),
    ...(source.allowMultipleWorkspaces === true ? { allowMultipleWorkspaces: true as const } : {}),
  };
}

export function allowsMultipleWorkspaces(
  state: Pick<WorktreeExpandState, 'allowMultipleWorkspaces'> | undefined,
): boolean {
  return state?.allowMultipleWorkspaces === true;
}

export function isWorkspaceExpanded(state: WorktreeExpandState, workspaceId: string): boolean {
  return state.collapsedWorkspaceIds[workspaceId] !== true;
}

/**
 * The one open Workspace that owns the tree body.
 *
 * A temporary current-Session reveal wins over the persisted choice so navigation
 * never waits for the store write. Otherwise the first uncollapsed Workspace is the
 * open one; legacy records with several uncollapsed IDs render one Workspace and are
 * normalized by the caller.
 */
export function resolveOpenWorkspaceId(
  state: WorktreeExpandState,
  workspaceIds: readonly string[],
  revealedWorkspaceId?: string,
): string | undefined {
  if (revealedWorkspaceId !== undefined && workspaceIds.includes(revealedWorkspaceId)) {
    return revealedWorkspaceId;
  }
  return workspaceIds.find((workspaceId) => isWorkspaceExpanded(state, workspaceId));
}

export function isMainExpanded(state: WorktreeExpandState, workspaceId: string): boolean {
  return state.collapsedMainWorkspaceIds[workspaceId] !== true;
}

export function isWorktreeExpanded(state: WorktreeExpandState, worktreeId: string): boolean {
  return state.collapsedWorktreeIds[worktreeId] !== true;
}

function toggle(record: Record<string, true>, id: string): void {
  if (record[id] === true) delete record[id];
  else record[id] = true;
}

function retain(record: Record<string, true>, ids: readonly string[]): void {
  const allowed = new Set(ids);
  for (const id of Object.keys(record)) {
    if (!allowed.has(id)) delete record[id];
  }
}

/** Create one apply-scoped store; component remounts share this instance. */
export function createWorktreeExpandStateStore(
  snapshotStoreFactory: SnapshotStoreFactory,
): WorktreeExpandStateStore {
  let store: SnapshotStore<WorktreeExpandState>;
  try {
    store = snapshotStoreFactory<WorktreeExpandState>(emptyState(), {
      persist: { name: WORKTREE_EXPAND_STATE_STORAGE_KEY },
    });
  } catch {
    // A throwing browser storage getter can fail before runtime persistence's own guard.
    store = snapshotStoreFactory<WorktreeExpandState>(emptyState());
  }

  // Runtime persistence handles invalid JSON; normalize valid but wrong-shaped JSON.
  store.set(normalizeWorktreeExpandState(store.getSnapshot()));

  const actions: WorktreeExpandStateActions = {
    toggleWorkspace: (workspaceId) => {
      store.update((draft) => { toggle(draft.collapsedWorkspaceIds, workspaceId); });
    },
    openWorkspaceExclusive: (workspaceId, workspaceIds) => {
      if (!workspaceIds.includes(workspaceId)) return;
      store.update((draft) => {
        for (const id of workspaceIds) {
          if (id === workspaceId) delete draft.collapsedWorkspaceIds[id];
          else draft.collapsedWorkspaceIds[id] = true;
        }
      });
    },
    setAllowMultipleWorkspaces: (allow) => {
      const next = allow === true;
      if (allowsMultipleWorkspaces(store.getSnapshot()) === next) return;
      store.update((draft) => {
        if (next) draft.allowMultipleWorkspaces = true;
        else delete draft.allowMultipleWorkspaces;
      });
    },
    toggleMain: (workspaceId) => {
      store.update((draft) => { toggle(draft.collapsedMainWorkspaceIds, workspaceId); });
    },
    toggleWorktree: (worktreeId) => {
      store.update((draft) => { toggle(draft.collapsedWorktreeIds, worktreeId); });
    },
    collapseAll: (workspaceIds, worktreeIds = [], mainWorkspaceIds = workspaceIds) => {
      store.update((draft) => {
        for (const id of workspaceIds) {
          draft.collapsedWorkspaceIds[id] = true;
        }
        for (const id of mainWorkspaceIds) {
          draft.collapsedMainWorkspaceIds[id] = true;
        }
        for (const id of worktreeIds) {
          draft.collapsedWorktreeIds[id] = true;
        }
      });
    },
    retain: (workspaceIds, worktreeIds) => {
      // No Workspace IDs means the Workspace list has not arrived yet. Pruning from that
      // read would delete every stored preference, so refuse it outright: only a caller
      // holding a complete, non-empty snapshot may prune.
      if (workspaceIds.length === 0) return;
      store.update((draft) => {
        retain(draft.collapsedWorkspaceIds, workspaceIds);
        retain(draft.collapsedMainWorkspaceIds, workspaceIds);
        retain(draft.collapsedWorktreeIds, worktreeIds);
      });
    },
  };

  return Object.assign(store, { actions });
}
