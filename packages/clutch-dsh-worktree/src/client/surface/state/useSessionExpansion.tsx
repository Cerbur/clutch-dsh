import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  allowsMultipleWorkspaces,
  isMainExpanded,
  isWorkspaceExpanded,
  isWorktreeExpanded,
  resolveOpenWorkspaceId,
} from '../../view/worktree-expand-state.js';
import { scrollCurrentSessionIntoView } from '../../session/worktree-session-position.js';
import {
  clearSessionGroupExpansion,
  currentSessionRevealKeys,
  isCompleteWorktreeWorkspaceSnapshot,
  isPendingListPhase,
  resolveCurrentSessionLocation,
} from '../selectors.js';
import { CurrentSessionRevealState, ExpandedSessionGroups } from '../shared.js';
import type { WorktreeSurfaceProps } from '../types.js';
import type { useSurfaceRefresh } from './useSurfaceRefresh.js';
import type { useSurfaceSources } from './useSurfaceSources.js';

type Input = {
  read: Pick<ReturnType<typeof useSurfaceRefresh>, 'readState' | 'viewByWorkspace'>;
  source: Pick<
    ReturnType<typeof useSurfaceSources>,
    'currentSessionId' | 'workspaces' | 'mode' | 'expandSnapshot' | 'workspaceIds'
  >;
  props: Pick<WorktreeSurfaceProps, 'expandState'>;
};

export function useSessionExpansion({ read, source, props }: Input) {
  const { readState, viewByWorkspace } = read;
  const { currentSessionId, workspaces, mode, expandSnapshot, workspaceIds } = source;
  const { expandState } = props;
  const [searchQuery, setSearchQuery] = useState('');
  const [searchExpanded, setSearchExpanded] = useState(false);
  const searchRoot = useRef<HTMLDivElement | null>(null);
  const searchInput = useRef<HTMLInputElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const [currentSessionReveal, setCurrentSessionReveal] = useState<CurrentSessionRevealState>();
  const revealSessionIdRef = useRef<string | undefined>(Symbol('initial') as unknown as string);
  const revealModeRef = useRef<typeof mode | undefined>(Symbol('initial') as unknown as typeof mode);
  // The Workspace already forced open for the current Session. It prevents the reveal
  // from overriding a newer explicit tab click before suppression state commits.
  const appliedRevealRef = useRef<{ sessionId: string | undefined; workspaceId: string }>();

  let activeReveal = currentSessionReveal;
  if (currentSessionId !== revealSessionIdRef.current || mode !== revealModeRef.current) {
    revealSessionIdRef.current = currentSessionId;
    revealModeRef.current = mode;
    activeReveal =
      currentSessionId === undefined || mode !== 'worktree'
        ? undefined
        : { sessionId: currentSessionId, suppressedKeys: {} };
    setCurrentSessionReveal(activeReveal);
  }

  const searchQueryRef = useRef(searchQuery);
  searchQueryRef.current = searchQuery;
  useEffect(() => {
    if (mode !== 'worktree') appliedRevealRef.current = undefined;
  }, [mode]);
  useEffect(() => {
    if (!searchExpanded) return;
    const onClick = (event: MouseEvent): void => {
      if (!(event.target instanceof Node) || searchRoot.current?.contains(event.target) === true)
        return;
      searchInput.current?.blur();
      if (searchQuery.trim() !== '') return;
      setSearchExpanded(false);
    };
    document.addEventListener('click', onClick);
    return () => {
      document.removeEventListener('click', onClick);
    };
  }, [searchExpanded, searchQuery]);
  useEffect(() => {
    if (searchExpanded) {
      searchInput.current?.focus({ preventScroll: true });
    }
  }, [searchExpanded]);
  const locateGenerationRef = useRef(0);
  const positionedLocateGenerationRef = useRef<number>();
  const [expandedArchivedWorkspaces, setExpandedArchivedWorkspaces] = useState<
    Readonly<Record<string, boolean>>
  >({});
  const [expandedSessionGroups, setExpandedSessionGroups] = useState<ExpandedSessionGroups>({});
  const query = searchQuery.trim().toLocaleLowerCase();
  const currentSessionLocation = useMemo(
    () =>
      readState.status === 'ready'
        ? resolveCurrentSessionLocation(currentSessionId, workspaces.items, readState.views)
        : undefined,
    [currentSessionId, readState.status, readState.views, workspaces.items],
  );
  const currentRevealKeys = useMemo(
    () => new Set(currentSessionRevealKeys(currentSessionLocation)),
    [currentSessionLocation],
  );
  const isCurrentSessionReveal = (key: string): boolean =>
    activeReveal !== undefined &&
    activeReveal.sessionId === currentSessionId &&
    currentRevealKeys.has(key) &&
    activeReveal.suppressedKeys[key] !== true;
  const allowMultiple = allowsMultipleWorkspaces(expandSnapshot);
  // By default only one Workspace is open at a time: exactly one owns the tree body.
  // A temporary current-Session reveal is the immediate choice; the store write below
  // settles it. When multi-Workspace expansion is enabled, each Workspace tracks its
  // own expanded state and current-Session reveal adds visibility without collapsing others.
  const revealedWorkspaceId =
    currentSessionLocation?.workspaceId !== undefined &&
    workspaceIds.includes(currentSessionLocation.workspaceId) &&
    isCurrentSessionReveal('workspace:' + currentSessionLocation.workspaceId)
      ? currentSessionLocation.workspaceId
      : undefined;
  const openWorkspaceId = resolveOpenWorkspaceId(
    expandSnapshot,
    workspaceIds,
    revealedWorkspaceId,
  );
  const isWorkspaceOpen = (workspaceId: string): boolean =>
    allowMultiple
      ? isWorkspaceExpanded(expandSnapshot, workspaceId) ||
        isCurrentSessionReveal('workspace:' + workspaceId)
      : workspaceId === openWorkspaceId;
  const clearSessionGroups = (groupKeys: readonly string[]): void => {
    if (groupKeys.length === 0) return;
    setExpandedSessionGroups((current) =>
      groupKeys.some((key) => key in current)
        ? clearSessionGroupExpansion(current, groupKeys)
        : current,
    );
  };
  const workspaceGroupKeys = (workspaceId: string): string[] => [
    'main:' + workspaceId,
    ...(viewByWorkspace.get(workspaceId)?.worktrees.map((record) => record.worktreeId) ?? []).map(
      (worktreeId) => 'worktree:' + worktreeId,
    ),
  ];
  useLayoutEffect(() => {
    locateGenerationRef.current += 1;
    positionedLocateGenerationRef.current = undefined;
    if (mode !== 'worktree') {
      setSearchExpanded(false);
      return;
    }
    if (searchQueryRef.current.trim().length > 0) {
      setSearchQuery('');
      setSearchExpanded(false);
    }
  }, [currentSessionId, mode]);
  useLayoutEffect(() => {
    if (
      mode !== 'worktree' ||
      currentSessionId === undefined ||
      currentSessionLocation === undefined
    ) {
      return;
    }
    const generation = locateGenerationRef.current;
    if (positionedLocateGenerationRef.current === generation) return;
    let cancelled = false;
    const frame = requestAnimationFrame(() => {
      if (cancelled || generation !== locateGenerationRef.current) return;
      if (!scrollCurrentSessionIntoView(contentRef.current, currentSessionId)) return;
      positionedLocateGenerationRef.current = generation;
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
    };
  }, [
    currentSessionId,
    currentSessionLocation,
    activeReveal,
    expandSnapshot,
    mode,
    query,
    readState.status,
  ]);
  // Navigation can close a temporary reveal without changing the persisted collapse map.
  // Remember its groups even if unrelated views are missing or its own view later drops out.
  const temporaryWorkspaceRef = useRef<{ workspaceId: string; groupKeys: string[] }>();
  useLayoutEffect(() => {
    if (
      mode !== 'worktree' ||
      readState.status !== 'ready' ||
      isPendingListPhase(workspaces.phase) ||
      workspaceIds.length === 0
    ) {
      return;
    }

    const previous = temporaryWorkspaceRef.current;
    const staysInPreviousWorkspaceWithMissingView =
      currentSessionId !== undefined &&
      currentSessionLocation === undefined &&
      previous !== undefined &&
      (workspaces.items
        .find((item) => item.workspaceId === previous.workspaceId)
        ?.sessionIds.includes(currentSessionId) ?? false);
    if (staysInPreviousWorkspaceWithMissingView) {
      return;
    }

    if (previous !== undefined && !isWorkspaceOpen(previous.workspaceId)) {
      clearSessionGroups(previous.groupKeys);
    }
    temporaryWorkspaceRef.current =
      allowMultiple &&
      revealedWorkspaceId !== undefined &&
      !isWorkspaceExpanded(expandSnapshot, revealedWorkspaceId)
        ? { workspaceId: revealedWorkspaceId, groupKeys: workspaceGroupKeys(revealedWorkspaceId) }
        : undefined;
  }, [
    mode,
    readState.status,
    workspaces.phase,
    workspaces.items,
    workspaceIds,
    currentSessionId,
    currentSessionLocation,
    allowMultiple,
    revealedWorkspaceId,
    expandSnapshot,
    openWorkspaceId,
    viewByWorkspace,
  ]);

  // Keep the tab choice as one persisted value while multi-Workspace expansion is off.
  // A revealed current-Session Workspace wins immediately; multi-open records settle on
  // the current Session's Workspace (when active) or the first open choice.
  useLayoutEffect(() => {
    if (allowMultiple) {
      appliedRevealRef.current = undefined;
      return;
    }
    if (
      mode !== 'worktree' ||
      readState.status !== 'ready' ||
      isPendingListPhase(workspaces.phase) ||
      workspaceIds.length === 0
    ) {
      return;
    }
    const expandedIds = workspaceIds.filter((workspaceId) =>
      isWorkspaceExpanded(expandSnapshot, workspaceId),
    );
    if (revealedWorkspaceId !== undefined) {
      const applied = appliedRevealRef.current;
      if (
        applied !== undefined &&
        applied.sessionId === currentSessionId &&
        applied.workspaceId === revealedWorkspaceId &&
        expandedIds.length <= 1
      ) {
        return;
      }
      const collapsedIds = expandedIds.filter((id) => id !== revealedWorkspaceId);
      if (collapsedIds.length > 0) {
        clearSessionGroups(collapsedIds.flatMap(workspaceGroupKeys));
      }
      if (expandedIds.length !== 1 || expandedIds[0] !== revealedWorkspaceId) {
        expandState.actions.openWorkspaceExclusive(revealedWorkspaceId, workspaceIds);
      }
      appliedRevealRef.current = {
        sessionId: currentSessionId,
        workspaceId: revealedWorkspaceId,
      };
      return;
    }
    if (expandedIds.length > 1 && openWorkspaceId !== undefined) {
      const collapsedIds = expandedIds.filter((id) => id !== openWorkspaceId);
      if (collapsedIds.length > 0) {
        clearSessionGroups(collapsedIds.flatMap(workspaceGroupKeys));
      }
      expandState.actions.openWorkspaceExclusive(openWorkspaceId, workspaceIds);
    }
  }, [
    allowMultiple,
    currentSessionId,
    mode,
    readState.status,
    workspaces.phase,
    workspaceIds,
    expandSnapshot,
    revealedWorkspaceId,
    openWorkspaceId,
    expandState,
    viewByWorkspace,
  ]);
  useEffect(() => {
    // Pruning is destructive: require a confirmed Workspace list whose projections all
    // arrived. A pending or partial read means "nothing arrived yet", not "nothing exists".
    if (
      readState.status !== 'ready' ||
      isPendingListPhase(workspaces.phase) ||
      !isCompleteWorktreeWorkspaceSnapshot(workspaceIds, readState.views)
    )
      return;
    expandState.actions.retain(
      workspaceIds,
      readState.views.flatMap((view) => view.worktrees.map((record) => record.worktreeId)),
    );
  }, [expandState, readState.status, readState.views, workspaceIds, workspaces.phase]);
  const suppressCurrentSessionReveal = (key: string): boolean => {
    if (!isCurrentSessionReveal(key)) return false;
    setCurrentSessionReveal((current) => {
      if (current === undefined || current.sessionId !== currentSessionId) return current;
      return {
        ...current,
        suppressedKeys: { ...current.suppressedKeys, [key]: true },
      };
    });
    return true;
  };
  const unsuppressCurrentSessionReveal = (key: string): void => {
    setCurrentSessionReveal((current) => {
      if (current === undefined || current.sessionId !== currentSessionId) return current;
      if (current.suppressedKeys[key] !== true) return current;
      const suppressedKeys = { ...current.suppressedKeys };
      delete suppressedKeys[key];
      return { ...current, suppressedKeys };
    });
  };
  const toggleWorkspace = (workspaceId: string): void => {
    if (allowMultiple) {
      const persistedExpanded = isWorkspaceExpanded(expandSnapshot, workspaceId);
      const autoExpanded = isCurrentSessionReveal('workspace:' + workspaceId);
      const visuallyExpanded = persistedExpanded || autoExpanded;
      if (visuallyExpanded && autoExpanded) {
        suppressCurrentSessionReveal('workspace:' + workspaceId);
      } else if (!visuallyExpanded) {
        unsuppressCurrentSessionReveal('workspace:' + workspaceId);
      }
      if (visuallyExpanded && !persistedExpanded) {
        clearSessionGroups(workspaceGroupKeys(workspaceId));
        return;
      }
      expandState.actions.toggleWorkspace(workspaceId);
      if (visuallyExpanded) clearSessionGroups(workspaceGroupKeys(workspaceId));
      return;
    }
    // The active tab closes on a second activation; an inactive tab replaces the
    // active one, so the tree body never shows two Workspaces at once.
    if (openWorkspaceId === workspaceId) {
      suppressCurrentSessionReveal('workspace:' + workspaceId);
      if (isWorkspaceExpanded(expandSnapshot, workspaceId)) {
        expandState.actions.toggleWorkspace(workspaceId);
      }
      clearSessionGroups(workspaceGroupKeys(workspaceId));
      return;
    }
    const currentWorkspaceId = currentSessionLocation?.workspaceId;
    if (currentWorkspaceId !== undefined && currentWorkspaceId !== workspaceId) {
      // Explicit tab selection outranks the automatic reveal of the Workspace that
      // owns the current Session until navigation changes.
      suppressCurrentSessionReveal('workspace:' + currentWorkspaceId);
    } else if (currentWorkspaceId === workspaceId) {
      unsuppressCurrentSessionReveal('workspace:' + workspaceId);
    }
    if (openWorkspaceId !== undefined) clearSessionGroups(workspaceGroupKeys(openWorkspaceId));
    expandState.actions.openWorkspaceExclusive(workspaceId, workspaceIds);
  };
  const toggleMain = (workspaceId: string): void => {
    const persistedExpanded = isMainExpanded(expandSnapshot, workspaceId);
    const autoExpanded = isCurrentSessionReveal('main:' + workspaceId);
    const visuallyExpanded = persistedExpanded || autoExpanded;
    if (visuallyExpanded && autoExpanded) {
      suppressCurrentSessionReveal('main:' + workspaceId);
    }
    if (visuallyExpanded && !persistedExpanded) {
      clearSessionGroups(['main:' + workspaceId]);
      return;
    }
    expandState.actions.toggleMain(workspaceId);
    if (visuallyExpanded) clearSessionGroups(['main:' + workspaceId]);
  };
  const toggleWorktree = (worktreeId: string): void => {
    const persistedExpanded = isWorktreeExpanded(expandSnapshot, worktreeId);
    const autoExpanded = isCurrentSessionReveal('worktree:' + worktreeId);
    const visuallyExpanded = persistedExpanded || autoExpanded;
    if (visuallyExpanded && autoExpanded) {
      suppressCurrentSessionReveal('worktree:' + worktreeId);
    }
    if (visuallyExpanded && !persistedExpanded) {
      clearSessionGroups(['worktree:' + worktreeId]);
      return;
    }
    expandState.actions.toggleWorktree(worktreeId);
    if (visuallyExpanded) clearSessionGroups(['worktree:' + worktreeId]);
  };
  const toggleArchivedWorkspace = (workspaceId: string): void => {
    const archivedKey = 'archived:' + workspaceId;
    const autoExpanded = isCurrentSessionReveal(archivedKey);
    const persistedExpanded = expandedArchivedWorkspaces[workspaceId] === true;
    const visuallyExpanded = persistedExpanded || autoExpanded;
    if (visuallyExpanded && autoExpanded) {
      suppressCurrentSessionReveal(archivedKey);
    }
    setExpandedArchivedWorkspaces((current) => ({
      ...current,
      [workspaceId]: !visuallyExpanded,
    }));
  };
  const toggleSessionGroup = (groupKey: string, autoExpanded: boolean): void => {
    const transientExpanded = expandedSessionGroups[groupKey] === true;
    if (autoExpanded) {
      suppressCurrentSessionReveal('session-group:' + groupKey);
      setExpandedSessionGroups((current) => {
        const next = { ...current };
        delete next[groupKey];
        return next;
      });
      return;
    }
    setExpandedSessionGroups((current) => ({
      ...current,
      [groupKey]: !transientExpanded,
    }));
  };
  return {
    searchQuery,
    setSearchQuery,
    searchExpanded,
    setSearchExpanded,
    searchRoot,
    searchInput,
    contentRef,
    currentSessionReveal: activeReveal,
    setCurrentSessionReveal,
    searchQueryRef,
    locateGenerationRef,
    positionedLocateGenerationRef,
    expandedArchivedWorkspaces,
    setExpandedArchivedWorkspaces,
    expandedSessionGroups,
    setExpandedSessionGroups,
    query,
    currentSessionLocation,
    currentRevealKeys,
    isCurrentSessionReveal,
    openWorkspaceId,
    isWorkspaceOpen,
    clearSessionGroups,
    suppressCurrentSessionReveal,
    toggleWorkspace,
    toggleMain,
    toggleWorktree,
    toggleArchivedWorkspace,
    toggleSessionGroup,
  };
}
