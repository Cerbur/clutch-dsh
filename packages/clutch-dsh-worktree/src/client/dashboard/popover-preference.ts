/**
 * Browser-local preferences for the Session header Worktree panel.
 *
 * The panel is a client-only surface, so its default visibility and the
 * per-Session overrides live in localStorage instead of the Host
 * configuration. Both defaults preserve the shipped behavior: every Session
 * opens the panel until the user changes the preference or the Session marker.
 */

/** Storage key for the Sessions whose panel state differs from the default. */
export const POPOVER_SESSION_MARKERS_KEY = 'clutch-dsh-worktree.popover-closed-sessions';

/** Storage key holding the auto-open preference. */
export const POPOVER_AUTO_OPEN_KEY = 'clutch-dsh-worktree.popover-auto-open';

const MAX_SESSION_MARKERS = 10;

const listeners = new Set<() => void>();

function storage(): Storage | undefined {
  try {
    return typeof window === 'undefined' ? undefined : window.localStorage;
  } catch {
    return undefined;
  }
}

/**
 * Read the auto-open preference.
 * @returns `false` only when the stored value is the string `false`.
 */
export function readPopoverAutoOpen(): boolean {
  try {
    return storage()?.getItem(POPOVER_AUTO_OPEN_KEY) !== 'false';
  } catch {
    return true;
  }
}

/**
 * Read the Sessions whose panel state differs from the current default.
 * @param fallback - value used when storage cannot be read.
 * @returns unique Session ids, most recent last.
 */
export function readSessionMarkers(fallback: readonly string[] = []): string[] {
  try {
    const value: unknown = JSON.parse(storage()?.getItem(POPOVER_SESSION_MARKERS_KEY) ?? '[]');
    return Array.isArray(value)
      ? [...new Set(value.filter((id): id is string => typeof id === 'string'))].slice(-MAX_SESSION_MARKERS)
      : [];
  } catch {
    return [...fallback];
  }
}

/**
 * Store the Session markers.
 * @param markers - Session ids whose panel state differs from the default.
 */
export function writeSessionMarkers(markers: readonly string[]): void {
  try {
    storage()?.setItem(POPOVER_SESSION_MARKERS_KEY, JSON.stringify(markers));
  } catch {
    /* Keep the in-memory preference. */
  }
}

/**
 * Add or remove one Session marker.
 * @param markers - existing markers.
 * @param sessionId - Session to update.
 * @param matchesDefault - whether the Session now follows the default state.
 * @returns the next marker list, capped to the most recent entries.
 */
export function updateSessionMarkers(
  markers: readonly string[],
  sessionId: string,
  matchesDefault: boolean,
): string[] {
  const remaining = markers.filter((id) => id !== sessionId);
  return [...new Set(matchesDefault ? remaining : [...remaining, sessionId])].slice(-MAX_SESSION_MARKERS);
}

/**
 * Resolve one Session's panel visibility from the default and its marker.
 * @param autoOpen - current auto-open preference.
 * @param markers - Sessions whose state differs from the default.
 * @param sessionId - Session being rendered.
 */
export function isPanelOpened(autoOpen: boolean, markers: readonly string[], sessionId: string): boolean {
  return autoOpen !== markers.includes(sessionId);
}

/**
 * Subscribe to preference changes made in this document.
 * @param listener - called after every successful write.
 * @returns unsubscribe handle.
 */
export function subscribePopoverAutoOpen(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Persist the auto-open preference and notify mounted surfaces.
 * Markers describe the previous default, so they are dropped here.
 * @param open - whether the panel opens by default for unmarked Sessions.
 */
export function setPopoverAutoOpen(open: boolean): void {
  try {
    storage()?.setItem(POPOVER_AUTO_OPEN_KEY, String(open));
    storage()?.removeItem(POPOVER_SESSION_MARKERS_KEY);
  } catch {
    /* Keep the in-memory value; the next read falls back to the default. */
  }
  for (const listener of [...listeners]) listener();
}
