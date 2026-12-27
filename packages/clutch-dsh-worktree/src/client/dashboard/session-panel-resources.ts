import type { WorktreeManager } from '../../contract/index.js';
import type { WorktreeConnectionAdapter } from '../worktree-connection.js';
import type { WorktreeViewReader } from '../view/worktree-view-read.js';
import type { WorktreeToolChange } from '../../contract/worktree-tool-changes.js';

type Manager = WorktreeManager & Partial<Pick<WorktreeConnectionAdapter,
  'startGitWatch' | 'watchGitChanges' | 'stopGitWatch'>>;
export interface SectionHeaderRefreshState {
  readonly visible: boolean;
  readonly disabled: boolean;
  readonly busy: boolean;
  readonly failure: boolean;
  readonly refresh: () => void;
}
export type SessionPanelResources = ReturnType<typeof createSessionPanelResources>;

/** One Client fiber owns shared reads and watches across all Chat views. No transport or cache. */
export function createSessionPanelResources(manager: Manager, reader: WorktreeViewReader,
  subscribeChanges: (listener: (change: WorktreeToolChange) => void) => () => void) {
  let disposed = false;
  const workspaces = new Map<string, { listeners: Map<(poll: boolean) => void, () => boolean>; release: () => void }>();
  const watches = new Map<string, { count: number; restart: () => void; release: () => void }>();
  const reads = new Map<string, Promise<unknown>>();
  const headerStates = new Map<object | string, SectionHeaderRefreshState>();
  const headerListeners = new Set<() => void>();
  const notifyHeaderListeners = () => {
    for (const listener of [...headerListeners]) listener();
  };
  const share = <T>(method: string, input: unknown, read: () => Promise<T>): Promise<T> => {
    const key = JSON.stringify([method, input], (_name, value: unknown) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right))) : value);
    const pending = reads.get(key);
    if (pending) return pending as Promise<T>;
    const promise = read().finally(() => { if (reads.get(key) === promise) reads.delete(key); });
    reads.set(key, promise);
    return promise;
  };
  const notify = (workspaceId: string, invalidate: boolean, poll = false) => {
    if (disposed) return;
    if (invalidate) reader.invalidate(workspaceId);
    for (const listener of workspaces.get(workspaceId)?.listeners.keys() ?? []) listener(poll);
  };
  const sharedManager: Manager = { ...manager,
    listWorktreeCommits: input => share('commits', input, () => manager.listWorktreeCommits(input)),
    listWorktreeCommitFiles: input => share('files', input, () => manager.listWorktreeCommitFiles(input)),
  };
  return {
    manager: sharedManager,
    refresh(workspaceId: string) { notify(workspaceId, true); },
    notifyWorkspacePathChange(workspaceId: string, changeId: string) {
      if (disposed) return;
      reader.invalidate(workspaceId, { changeId });
      watches.get(JSON.stringify([workspaceId, 'main']))?.restart();
      notify(workspaceId, false);
    },
    reset() {
      if (disposed) return;
      for (const watch of watches.values()) watch.restart();
      for (const workspaceId of workspaces.keys()) notify(workspaceId, true);
    },
    observeWorkspace(workspaceId: string | undefined, listener: (poll: boolean) => void, isBusy = () => false) {
      if (disposed || !workspaceId) return () => {};
      let entry = workspaces.get(workspaceId);
      if (!entry) {
        reader.invalidate(workspaceId, { reuseInFlight: true });
        let released = false;
        const timer = setInterval(() => {
          if ([...(workspaces.get(workspaceId)?.listeners.values() ?? [])].some(busy => !busy())) notify(workspaceId, true, true);
        }, 60_000);
        const unsubscribe = subscribeChanges(change => {
          if (change.workspaceId === workspaceId) notify(workspaceId, false);
        });
        entry = {
          listeners: new Map(),
          release: () => {
            if (released) return;
            released = true;
            clearInterval(timer);
            unsubscribe();
          },
        };
        workspaces.set(workspaceId, entry);
      }
      entry.listeners.set(listener, isBusy);
      const owned = entry;
      return () => {
        if (!owned.listeners.delete(listener)) return;
        if (owned.listeners.size === 0) {
          owned.release();
          if (workspaces.get(workspaceId) === owned) workspaces.delete(workspaceId);
        }
      };
    },
    observeGit(input: { workspaceId: string; worktreeId: string }) {
      if (disposed || !manager.startGitWatch || !manager.watchGitChanges || !manager.stopGitWatch) return () => {};
      const key = JSON.stringify([input.workspaceId, input.worktreeId]);
      let entry = watches.get(key);
      if (!entry) {
        let released = false;
        let controller = new AbortController();
        let watchId: string | undefined;
        let retry: ReturnType<typeof setTimeout> | undefined;
        const releaseWatch = (id: string) => { void manager.stopGitWatch!(id).catch(() => {}); };
        const stopCurrent = () => {
          controller.abort();
          clearTimeout(retry);
          retry = undefined;
          const activeId = watchId;
          watchId = undefined;
          if (activeId) releaseWatch(activeId);
        };
        const listen = async (activeController: AbortController) => {
          try {
            const id = await manager.startGitWatch!(input, activeController.signal);
            if (released || activeController.signal.aborted) { releaseWatch(id); return; }
            watchId = id;
            let revision = 0;
            while (!released && !activeController.signal.aborted) {
              const next = await manager.watchGitChanges!(id, revision, activeController.signal);
              if (released || activeController.signal.aborted) return;
              if (next !== revision) notify(input.workspaceId, true);
              revision = next;
            }
          } catch {
            if (!released && !activeController.signal.aborted) {
              const failedId = watchId;
              watchId = undefined;
              if (failedId) releaseWatch(failedId);
              retry = setTimeout(() => {
                retry = undefined;
                if (!released && !activeController.signal.aborted) void listen(activeController);
              }, 60_000);
            }
          }
        };
        entry = {
          count: 0,
          restart: () => {
            if (released) return;
            stopCurrent();
            controller = new AbortController();
            void listen(controller);
          },
          release: () => {
            if (released) return;
            released = true;
            stopCurrent();
          },
        };
        watches.set(key, entry);
        void listen(controller);
      }
      entry.count++;
      const owned = entry;
      let done = false;
      return () => {
        if (done) return;
        done = true;
        if (--owned.count === 0) {
          owned.release();
          if (watches.get(key) === owned) watches.delete(key);
        }
      };
    },
    publishHeaderState(key: object | string, state: SectionHeaderRefreshState | undefined) {
      if (disposed && state !== undefined) return;
      const previous = headerStates.get(key);
      if (state === undefined) {
        if (!headerStates.delete(key)) return;
        notifyHeaderListeners();
        return;
      }
      if (previous && previous.visible === state.visible && previous.disabled === state.disabled &&
          previous.busy === state.busy && previous.failure === state.failure && previous.refresh === state.refresh) {
        return;
      }
      headerStates.set(key, state);
      notifyHeaderListeners();
    },
    getHeaderState(sectionElement: Element | null, sessionId: string): SectionHeaderRefreshState | undefined {
      return headerStates.get(sectionElement ?? sessionId);
    },
    subscribeHeaderState(listener: () => void): () => void {
      if (disposed) return () => {};
      headerListeners.add(listener);
      return () => { headerListeners.delete(listener); };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const entry of workspaces.values()) entry.release();
      for (const entry of watches.values()) entry.release();
      workspaces.clear(); watches.clear(); reads.clear();
      if (headerStates.size > 0) {
        headerStates.clear();
        notifyHeaderListeners();
      }
      headerListeners.clear();
    },
  };
}
