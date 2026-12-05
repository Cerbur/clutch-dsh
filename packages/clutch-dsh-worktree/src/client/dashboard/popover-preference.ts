/**
 * Browser-local preferences for the Session header Worktree panel.
 *
 * The panel is a client-only surface, so its default visibility and the
 * per-Session overrides live in localStorage instead of the Host
 * configuration. Both defaults preserve the shipped behavior: every Session
 * opens the panel until the user changes the preference or the Session marker.
 */

/** Legacy storage key for Session overrides, read only until migration. */
export const POPOVER_SESSION_MARKERS_KEY = 'clutch-dsh-worktree.popover-closed-sessions';

/** Legacy storage key holding the auto-open preference, read only until migration. */
export const POPOVER_AUTO_OPEN_KEY = 'clutch-dsh-worktree.popover-auto-open';

/** Atomic default-plus-markers record; the older keys are read-only migration inputs. */
export const POPOVER_PREFERENCE_KEY = 'clutch-dsh-worktree.popover-preference';

const MAX_SESSION_MARKERS = 10;

const listeners = new Set<() => void>();

interface PopoverPreference {
  readonly autoOpen: boolean;
  readonly markers: readonly string[];
}

let owner: Window | undefined;
let snapshot: PopoverPreference | undefined;
let memoryOnly = false;
let ignoredMarkers: string | null | undefined;

function currentWindow(): Window | undefined {
  const current = typeof window === 'undefined' ? undefined : window;
  if (owner !== current) {
    owner = current;
    snapshot = undefined;
    memoryOnly = false;
    ignoredMarkers = undefined;
  }
  return current;
}

function normalizeMarkers(markers: readonly string[]): string[] {
  return [...new Set(markers)].slice(-MAX_SESSION_MARKERS);
}

function parseMarkers(raw: string | null): unknown {
  try {
    return JSON.parse(raw ?? '[]');
  } catch {
    // Invalid marker data is recoverable independently of storage availability.
    return [];
  }
}

function committedPreference(raw: string | null): PopoverPreference | undefined {
  const value = parseMarkers(raw);
  if (value === null || typeof value !== 'object' || !('autoOpen' in value) ||
      typeof value.autoOpen !== 'boolean' || !('markers' in value)) return undefined;
  return { autoOpen: value.autoOpen, markers: Array.isArray(value.markers)
    ? normalizeMarkers(value.markers.filter((id): id is string => typeof id === 'string')) : [] };
}

function readPreference(fallback: readonly string[] = []): PopoverPreference {
  const current = currentWindow();
  if (!memoryOnly && current) {
    try {
      const storage = current.localStorage;
      let next = committedPreference(storage.getItem(POPOVER_PREFERENCE_KEY));
      if (!next) {
        const autoOpen = storage.getItem(POPOVER_AUTO_OPEN_KEY) !== 'false';
        const raw = storage.getItem(POPOVER_SESSION_MARKERS_KEY);
        // A legacy default change must never reinterpret its old markers.
        // Keep ignoring those bytes until that window clears/replaces them.
        if (snapshot && snapshot.autoOpen !== autoOpen) ignoredMarkers = raw;
        else if (ignoredMarkers !== raw) ignoredMarkers = undefined;
        const value = parseMarkers(raw);
        // Also accept tagged markers written by the earlier two-key format.
        const stored = value !== null && typeof value === 'object' && 'autoOpen' in value && 'markers' in value
          ? value : undefined;
        const candidates: unknown = stored ? (stored.autoOpen === autoOpen ? stored.markers : [])
          : ignoredMarkers !== undefined ? [] : value;
        const markers = Array.isArray(candidates)
          ? normalizeMarkers(candidates.filter((id): id is string => typeof id === 'string')) : [];
        // A writer may publish while the legacy keys are being read. Its single
        // complete record takes precedence over every part of that legacy read.
        next = committedPreference(storage.getItem(POPOVER_PREFERENCE_KEY)) ?? { autoOpen, markers };
      }
      if (!snapshot || snapshot.autoOpen !== next.autoOpen ||
          JSON.stringify(snapshot.markers) !== JSON.stringify(next.markers)) snapshot = next;
    } catch {
      // Once storage fails, the whole pair stays page-local. Reading a partially
      // persisted pair later could apply markers under the wrong default.
      memoryOnly = true;
    }
  }
  return snapshot ??= { autoOpen: true, markers: normalizeMarkers(fallback) };
}

/** Stable, consistent default-plus-markers snapshot for mounted surfaces. */
export function readPopoverPreference(): PopoverPreference {
  return readPreference();
}

function notify(): void {
  for (const listener of [...listeners]) listener();
}

function persistPreference(): void {
  try {
    if (!memoryOnly) owner?.localStorage.setItem(POPOVER_PREFERENCE_KEY, JSON.stringify(snapshot));
  } catch {
    memoryOnly = true;
  }
  notify();
}

/**
 * Read the auto-open preference.
 * @returns the page's current default, initially on unless storage says `false`.
 */
export function readPopoverAutoOpen(): boolean {
  return readPreference().autoOpen;
}

/**
 * Read the Sessions whose panel state differs from the current default.
 * @param fallback - value used when storage cannot be read.
 * @returns unique Session ids, most recent last.
 */
export function readSessionMarkers(fallback: readonly string[] = []): string[] {
  return [...readPreference(fallback).markers];
}

/**
 * Save a Session's target visibility as one complete preference operation.
 * @param sessionId - Session to update.
 * @param opened - requested visibility, independent of any caller's old snapshot.
 */
export function setPopoverSessionOpened(sessionId: string, opened: boolean): void {
  const current = readPreference();
  snapshot = { autoOpen: current.autoOpen,
    markers: updateSessionMarkers(current.markers, sessionId, opened === current.autoOpen) };
  ignoredMarkers = undefined;
  persistPreference();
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
 * Subscribe to the pair's local writes and other windows' storage changes.
 * @param listener - called after a local write or relevant storage event.
 * @returns unsubscribe handle.
 */
export function subscribePopoverAutoOpen(listener: () => void): () => void {
  const current = currentWindow();
  const sync = (event: StorageEvent) => {
    if (event.key === POPOVER_PREFERENCE_KEY || event.key === POPOVER_AUTO_OPEN_KEY ||
        event.key === POPOVER_SESSION_MARKERS_KEY || event.key === null) {
      try {
        if (event.storageArea && event.storageArea !== current?.localStorage) return;
      } catch {
        return;
      }
      listener();
    }
  };
  listeners.add(listener);
  current?.addEventListener('storage', sync);
  return () => {
    listeners.delete(listener);
    current?.removeEventListener('storage', sync);
  };
}

/**
 * Persist the auto-open preference and notify mounted surfaces.
 * Markers describe the previous default, so they are dropped here.
 * @param open - whether the panel opens by default for unmarked Sessions.
 */
export function setPopoverAutoOpen(open: boolean): void {
  readPreference();
  snapshot = { autoOpen: open, markers: [] };
  ignoredMarkers = undefined;
  persistPreference();
}
