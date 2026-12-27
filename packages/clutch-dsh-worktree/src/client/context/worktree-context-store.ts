import type {
  ObservableSnapshot,
  SnapshotStore,
} from '@deepseek-ai/dsh-client-store';
import type { SessionId } from '@deepseek-ai/dsh-session/types';
import { currentSessionIdFromList, type SessionSelectionListLike } from '../session/session-selection.js';
import type { WorkspaceSnapshot as DshWorkspaceSnapshot } from '@deepseek-ai/dsh-api-workspace-controller/client';

import {
  resolveWorktreeSessionContext,
  type WorktreeSessionContext,
} from './worktree-context.js';
import { deriveRecentWorkspaceId, type SessionLike } from '../view/view-mode.js';
import { isPendingListPhase } from '../surface/selectors.js';
import {
  type WorktreeViewReader,
  toWorktreeViewError,
  workspacePathChangeId,
  type WorktreeViewData,
  type WorktreeViewError,
} from '../view/worktree-view.js';

type SessionSnapshot = SessionSelectionListLike<SessionId>;

type WorkspaceSnapshot = Pick<
  DshWorkspaceSnapshot,
  'items' | 'archivedSessionIds' | 'state' | 'phase' | 'error'
>;

interface CurrentIdentity {
  readonly sessionId?: string;
  readonly workspaceId?: string;
}

interface ContextRequest {
  readonly sessionId?: string;
  readonly workspaceId: string;
}

export interface WorktreeContextState {
  readonly checkout?: WorktreeViewData['checkout'];
  readonly status: 'idle' | 'loading' | 'ready' | 'error';
  readonly sessionId?: string;
  readonly workspaceId?: string;
  readonly workspaceTitle?: string;
  readonly value: WorktreeSessionContext;
  readonly error?: WorktreeViewError;
}

export interface WorktreeContextProjection {
  readonly store: SnapshotStore<WorktreeContextState>;
  refresh(): Promise<void>;
  invalidate(workspaceId?: string, options?: { readonly alreadyInvalidated?: boolean }): Promise<void>;
  dispose(): void;
}

/** Browser composition supplies DSH's React-free snapshot-store primitive. */
export type WorktreeContextStoreFactory = <State>(initial: State) => SnapshotStore<State>;

export interface WorktreeContextProjectionInput {
  readonly sessions: ObservableSnapshot<SessionSnapshot>;
  readonly workspaces: ObservableSnapshot<WorkspaceSnapshot>;
  readonly viewReader: WorktreeViewReader;
  readonly storeFactory: WorktreeContextStoreFactory;
  readonly onWorkspacePathChange?: (workspaceId: string, changeId: string) => void;
}

const notReady = (): WorktreeSessionContext => ({ kind: 'none', reason: 'not-ready' });

interface ScheduledRefresh {
  readonly promise: Promise<void>;
  resolve(): void;
}

function scheduledRefresh(): ScheduledRefresh {
  let resolve!: () => void;
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

interface ResolvedIdentity {
  readonly identity: CurrentIdentity;
  readonly workspaces: WorkspaceSnapshot['items'];
  readonly pending: boolean;
}

function resolveCurrentIdentity(
  sessions: ObservableSnapshot<SessionSnapshot>,
  workspaces: ObservableSnapshot<WorkspaceSnapshot>,
): ResolvedIdentity {
  const sessionSnapshot = sessions.getSnapshot();
  const workspaceSnapshot = workspaces.getSnapshot();
  const pending = isPendingListPhase(workspaceSnapshot.phase);
  const sessionId = currentSessionIdFromList(sessionSnapshot);
  if (sessionId === undefined) {
    const workspaceId = deriveRecentWorkspaceId(
      { items: workspaceSnapshot.items },
      sessionSnapshot.byId as Readonly<Record<string, SessionLike | undefined>>,
    );
    return {
      identity: { workspaceId },
      workspaces: workspaceSnapshot.items,
      pending,
    };
  }
  const workspace = workspaceSnapshot.items.find(
    (candidate) => candidate.sessionIds.includes(sessionId),
  );
  return {
    identity: {
      sessionId,
      workspaceId: workspace?.workspaceId,
    },
    workspaces: workspaceSnapshot.items,
    pending,
  };
}

function identityFrom(
  sessions: ObservableSnapshot<SessionSnapshot>,
  workspaces: ObservableSnapshot<WorkspaceSnapshot>,
): CurrentIdentity {
  return resolveCurrentIdentity(sessions, workspaces).identity;
}

/**
 * Build one browser-local current-Session projection shared by the header
 * consumer. Superseded requests may still finish on the transport, but their
 * results never become visible in the current snapshot.
 */
export function createWorktreeContextProjection(
  input: WorktreeContextProjectionInput,
): WorktreeContextProjection {
  const store = input.storeFactory<WorktreeContextState>({
    status: 'idle',
    value: notReady(),
  });
  let disposed = false;
  let generation = 0;
  let scheduled = false;
  let scheduleTicket = 0;
  let scheduledCompletion: ScheduledRefresh | undefined;
  let latestRefresh: Promise<void> = Promise.resolve();
  let lastObservedOwner: CurrentIdentity | undefined;
  let knownWorkspacePaths = new Map<string, string | undefined>();

  const recordKnownWorkspacePaths = (
    items: WorkspaceSnapshot['items'],
    pending: boolean,
  ): void => {
    if (pending) {
      for (const workspace of items) {
        if (!knownWorkspacePaths.has(workspace.workspaceId)) {
          knownWorkspacePaths.set(workspace.workspaceId, workspace.path);
        }
      }
      return;
    }
    knownWorkspacePaths = new Map(items.map((workspace) => [workspace.workspaceId, workspace.path]));
  };

  const workspaceTitleFor = (workspaceId: string): string | undefined =>
    input.workspaces.getSnapshot().items.find((candidate) => candidate.workspaceId === workspaceId)
      ?.title;

  const valueFrom = (identity: CurrentIdentity, data: WorktreeViewData): WorktreeSessionContext =>
    resolveWorktreeSessionContext({
      currentSessionId: identity.sessionId,
      currentWorkspaceId: identity.workspaceId,
      workspaces: input.workspaces.getSnapshot().items,
      branches: data.branches,
      checkout: data.checkout,
      worktrees: data.worktrees,
      bindings: data.bindings,
    });

  const syncWorkspaceTitle = (identity: CurrentIdentity): void => {
    const current = store.getSnapshot();
    if (
      current.sessionId !== identity.sessionId ||
      current.workspaceId !== identity.workspaceId ||
      identity.workspaceId === undefined
    )
      return;
    const workspaceTitle = workspaceTitleFor(identity.workspaceId);
    if (current.workspaceTitle === workspaceTitle) return;
    store.set({ ...current, workspaceTitle });
  };

  const setPending = (identity: CurrentIdentity): void => {
    if (identity.workspaceId === undefined) {
      store.set({
        status: 'ready',
        value: resolveWorktreeSessionContext({
          currentSessionId: identity.sessionId,
          currentWorkspaceId: identity.workspaceId,
          workspaces: input.workspaces.getSnapshot().items,
          branches: [],
          worktrees: [],
          bindings: [],
        }),
      });
      return;
    }
    const current = store.getSnapshot();
    if (current.status === 'ready' && current.workspaceId !== identity.workspaceId) {
      // Keep the last valid context visible until the new Workspace facts arrive.
      return;
    }
    if (current.status === 'ready' && current.workspaceId === identity.workspaceId) {
      store.set({
        ...(current.checkout === undefined ? {} : { checkout: current.checkout }),
        status: 'ready',
        ...(identity.sessionId === undefined ? {} : { sessionId: identity.sessionId }),
        workspaceId: identity.workspaceId,
        workspaceTitle: workspaceTitleFor(identity.workspaceId),
        value: current.value,
      });
      return;
    }
    store.set({
      status: 'loading',
      ...(identity.sessionId === undefined ? {} : { sessionId: identity.sessionId }),
      workspaceId: identity.workspaceId,
      workspaceTitle: workspaceTitleFor(identity.workspaceId),
      value: notReady(),
    });
  };

  const matchesCurrent = (
    request: ContextRequest,
    requestGeneration: number,
  ): boolean => {
    if (disposed || generation !== requestGeneration) return false;
    const current = identityFrom(input.sessions, input.workspaces);
    return current.sessionId === request.sessionId && current.workspaceId === request.workspaceId;
  };

  const runRefresh = async (): Promise<void> => {
    if (disposed) return;
    const requestGeneration = ++generation;
    const { identity, workspaces, pending } = resolveCurrentIdentity(input.sessions, input.workspaces);
    lastObservedOwner = identity;
    recordKnownWorkspacePaths(workspaces, pending);
    setPending(identity);
    if (identity.workspaceId === undefined) return;

    const request: ContextRequest = {
      sessionId: identity.sessionId,
      workspaceId: identity.workspaceId,
    };
    try {
      const data = await input.viewReader.read(request.workspaceId);
      if (!matchesCurrent(request, requestGeneration)) return;
      const workspace = input.workspaces.getSnapshot().items.find(
        (candidate) => candidate.workspaceId === request.workspaceId,
      );
      if ('error' in data.readiness) {
        store.set({
          status: 'error',
          ...(request.sessionId === undefined ? {} : { sessionId: request.sessionId }),
          workspaceId: request.workspaceId,
          workspaceTitle: workspace?.title,
          value: notReady(),
          error: data.readiness.error,
        });
        return;
      }
      store.set({
        status: 'ready',
        ...(request.sessionId === undefined ? {} : { sessionId: request.sessionId }),
        workspaceId: request.workspaceId,
        workspaceTitle: workspace?.title,
        ...(data.checkout === undefined ? {} : { checkout: data.checkout }),
        value: valueFrom(request, data),
      });
    } catch (error) {
      if (!matchesCurrent(request, requestGeneration)) return;
      store.set({
        status: 'error',
        ...(request.sessionId === undefined ? {} : { sessionId: request.sessionId }),
        workspaceId: request.workspaceId,
        workspaceTitle: input.workspaces.getSnapshot().items.find(
          (candidate) => candidate.workspaceId === request.workspaceId,
        )?.title,
        value: notReady(),
        error: toWorktreeViewError(error),
      });
    }
  };

  const cancelScheduledRefresh = (): void => {
    scheduleTicket += 1;
    scheduled = false;
    const completion = scheduledCompletion;
    scheduledCompletion = undefined;
    completion?.resolve();
  };

  const refresh = (): Promise<void> => {
    cancelScheduledRefresh();
    const completion = runRefresh();
    latestRefresh = completion;
    return completion;
  };

  const scheduleRefresh = (): void => {
    if (disposed) return;
    const { identity, workspaces, pending } = resolveCurrentIdentity(input.sessions, input.workspaces);
    const sameOwner =
      lastObservedOwner?.sessionId === identity.sessionId
      && lastObservedOwner?.workspaceId === identity.workspaceId;
    const changedWorkspaces = pending
      ? []
      : workspaces.filter(
        (workspace) =>
          knownWorkspacePaths.has(workspace.workspaceId)
          && knownWorkspacePaths.get(workspace.workspaceId) !== workspace.path,
      );
    recordKnownWorkspacePaths(workspaces, pending);
    for (const workspace of changedWorkspaces) {
      const changeId = workspacePathChangeId(workspace, workspace.workspaceId);
      input.viewReader.invalidate(workspace.workspaceId, { changeId });
      input.onWorkspacePathChange?.(workspace.workspaceId, changeId);
    }
    const currentPathChanged =
      identity.workspaceId !== undefined
      && changedWorkspaces.some((workspace) => workspace.workspaceId === identity.workspaceId);
    if (sameOwner && !currentPathChanged) {
      syncWorkspaceTitle(identity);
      return;
    }
    lastObservedOwner = identity;
    generation += 1;
    setPending(identity);
    if (scheduled) return;
    scheduled = true;
    const ticket = ++scheduleTicket;
    const completion = scheduledRefresh();
    scheduledCompletion = completion;
    latestRefresh = completion.promise;
    queueMicrotask(() => {
      if (disposed || ticket !== scheduleTicket) {
        completion.resolve();
        return;
      }
      scheduled = false;
      void runRefresh().finally(() => {
        if (scheduledCompletion === completion) scheduledCompletion = undefined;
        completion.resolve();
      });
    });
  };

  const waitForLatestRefresh = async (workspaceId: string | undefined): Promise<void> => {
    let observed: Promise<void> | undefined;
    while (!disposed) {
      if (
        workspaceId !== undefined
        && identityFrom(input.sessions, input.workspaces).workspaceId !== workspaceId
      ) {
        return;
      }
      const completion = latestRefresh;
      if (completion === observed) return;
      observed = completion;
      await completion;
    }
  };

  const unsubscribeSessions = input.sessions.subscribe(scheduleRefresh);
  const unsubscribeWorkspaces = input.workspaces.subscribe(scheduleRefresh);

  return {
    store,
    refresh,
    async invalidate(workspaceId, options): Promise<void> {
      if (disposed) return;
      const identity = identityFrom(input.sessions, input.workspaces);
      if (workspaceId !== undefined && workspaceId !== identity.workspaceId) return;
      if (identity.workspaceId === undefined) return;
      if (!options?.alreadyInvalidated) input.viewReader.invalidate(identity.workspaceId);
      await refresh();
      await waitForLatestRefresh(workspaceId ?? identity.workspaceId);
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      generation += 1;
      cancelScheduledRefresh();
      unsubscribeSessions();
      unsubscribeWorkspaces();
      store.set({ status: 'idle', value: notReady() });
    },
  };
}
