import type { createSnapshotStore, ObservableSnapshot } from '@deepseek-ai/dsh-client-store';

/** Browser-local preference, independent of DSH's panel layout and collapse state. */
export const SESSION_PANEL_PREFERENCE_KEY = 'clutch-dsh-worktree.session-panel-visible';

export interface SessionPanelPreference extends ObservableSnapshot<boolean> {
  readonly setVisible: (visible: boolean) => void;
}

export function createSessionPanelPreference(factory: typeof createSnapshotStore): SessionPanelPreference {
  const store = factory<unknown>(true, { persist: { name: SESSION_PANEL_PREFERENCE_KEY } });
  return {
    // Only an explicit false opts out; absent or malformed legacy values default on.
    getSnapshot: () => store.getSnapshot() !== false,
    subscribe: store.subscribe,
    setVisible: visible => store.set(visible),
  };
}
