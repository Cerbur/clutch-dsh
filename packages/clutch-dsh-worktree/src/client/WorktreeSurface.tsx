import { LifecycleDialogs } from './surface/components/LifecycleDialogs.js';
import { NativeDialogs } from './surface/components/NativeDialogs.js';
import { RegistrationDialog } from './surface/components/RegistrationDialog.js';
import { SurfaceContent } from './surface/components/SurfaceContent.js';
import { ActivityFilterBar } from './surface/components/ActivityFilterBar.js';
import { SurfaceHeader } from './surface/components/SurfaceHeader.js';
import { useDragActions } from './surface/actions/useDragActions.js';
import { useLifecycleActions } from './surface/actions/useLifecycleActions.js';
import { useDashboardBatchManage } from './surface/actions/useDashboardBatchManage.js';
import { useLifecycleState } from './surface/state/useLifecycleState.js';
import { useNativeActions } from './surface/actions/useNativeActions.js';
import { useRegistrationState } from './surface/state/useRegistrationState.js';
import { useSessionActions } from './surface/actions/useSessionActions.js';
import { useSessionExpansion } from './surface/state/useSessionExpansion.js';
import { useSessionOrdering } from './surface/state/useSessionOrdering.js';
import { useSurfaceMenus } from './surface/state/useSurfaceMenus.js';
import { useSurfaceMutation } from './surface/actions/useSurfaceMutation.js';
import { useSurfaceRefresh } from './surface/state/useSurfaceRefresh.js';
import { useSurfaceSources } from './surface/state/useSurfaceSources.js';
import { useWorktreeRegistration } from './surface/actions/useWorktreeRegistration.js';
import type { WorktreeSurfaceProps } from './surface/types.js';
import styles from './worktree.css';
import { createPortal } from 'react-dom';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { WorktreeDashboard } from './dashboard/WorktreeDashboard.js';
import { DashboardRequest } from './dashboard/DashboardRequest.js';
import {
  createMainWorktreeRecord,
  isMainWorktreeId,
  isManagedDashboardRecord,
  resolveDashboardRecord,
  type DashboardRecord,
  type DashboardSelection,
} from './dashboard/dashboard-selection.js';
import { dashboardSessionIds } from './dashboard/dashboard-sessions.js';
import {
  prepareDashboardNavigation,
  settlePendingDashboardNavigation,
  type PendingDashboardNavigation,
} from './dashboard/dashboard-navigation.js';
import { buildSessionFileAddress, GitFileAddressError } from './dashboard/git/file-address.js';
import { useNativeForgeConfirmation } from './dashboard/git/useNativeForgeConfirmation.js';
import type { NativeChangesResult } from './dashboard/git/native-changes-navigation.js';
import type { WorktreeViewError } from './view/worktree-view-errors.js';
import { sameWindowsPath } from '../contract/windows-path.js';
import { createNumberedWorktreeName } from './view/worktree-view.js';
import { workspaceSessionIds } from './view/view-mode.js';
export type { WorktreeSurfaceInjected, WorktreeSurfaceProps } from './surface/types.js';

function nativeChangesError(result: Exclude<NativeChangesResult, 'opened' | 'stale' | 'cancelled'>): WorktreeViewError {
  return {
    code: 'NATIVE_CHANGES_' + result.replaceAll('-', '_').toUpperCase(),
    message: result,
    messageKey: `dashboard.git.native.${result}`,
    retryable: false,
  };
}

/** Retains shared state/actions and portals navigation into the workspace slot. */
export function WorktreeSurface(inputProps: WorktreeSurfaceProps) {
  const forgeConfirmation = useNativeForgeConfirmation(inputProps.t);
  const [internalDashboard, setInternalDashboard] = useState<DashboardSelection>();
  const pendingDashboard = useRef<PendingDashboardNavigation>();
  const pendingDashboardRecord = useRef<DashboardRecord>();
  const openDashboardRef = useRef<(record: DashboardRecord) => void>();
  const externalDashboard = inputProps.dashboardStore
    ? useSyncExternalStore(
        inputProps.dashboardStore.subscribe,
        inputProps.dashboardStore.getSnapshot,
        () => undefined,
      )
    : undefined;
  const dashboard = inputProps.dashboardStore !== undefined ? externalDashboard : internalDashboard;
  const nativeChangesSelection = useRef(dashboard);
  nativeChangesSelection.current = dashboard;
  useEffect(() => {
    nativeChangesSelection.current = dashboard;
    return () => {
      if (nativeChangesSelection.current === dashboard) nativeChangesSelection.current = undefined;
    };
  }, [dashboard]);
  const setDashboard = useCallback(
    (selection: DashboardSelection | undefined) => {
      nativeChangesSelection.current = selection;
      if (inputProps.dashboardStore !== undefined) {
        inputProps.dashboardStore.set(selection);
      }
      setInternalDashboard(selection);
    },
    [inputProps.dashboardStore],
  );
  const closeDashboard = useCallback(() => {
    pendingDashboard.current = undefined;
    pendingDashboardRecord.current = undefined;
    setDashboard(undefined);
  }, [setDashboard]);
  useEffect(() => {
    const layout = inputProps.dashboardLayout;
    if (layout === undefined) return;
    // Subscribe at the navigation boundary so a late Session/list update cannot
    // settle a pending Dashboard after a native global panel has taken over.
    const sync = () => {
      if (layout.panelInfo.getSnapshot().activePanelId !== null) closeDashboard();
    };
    const unsubscribe = layout.panelInfo.subscribe(sync);
    sync();
    return unsubscribe;
  }, [inputProps.dashboardLayout, closeDashboard]);
  const source = useSurfaceSources({ props: inputProps });
  useEffect(() => {
    if (source.mode !== 'worktree') closeDashboard();
  }, [source.mode, closeDashboard]);
  useEffect(
    () => () => {
      inputProps.dashboardStore?.set(undefined);
    },
    [inputProps.dashboardStore],
  );
  const props: WorktreeSurfaceProps = {
    ...inputProps,
    openDashboard: (record) => openDashboardRef.current?.(record),
    openSession: (sessionId) => {
      closeDashboard();
      inputProps.openSession(sessionId);
    },
    createMainSession:
      inputProps.createMainSession === undefined
        ? undefined
        : (workspaceId) => {
            closeDashboard();
            void mutation.runMutation(async () => { await inputProps.createMainSession?.(workspaceId); });
          },
  };
  const registrationState = useRegistrationState({ props });
  const read = useSurfaceRefresh({ source, props, registrationState });
  const targetWorkspace =
    dashboard === undefined
      ? undefined
      : source.workspaces.items.find(
          (workspace) => workspace.workspaceId === dashboard.workspaceId,
        );
  const targetView =
    dashboard === undefined ? undefined : read.viewByWorkspace.get(dashboard.workspaceId);
  const dashboardMainBranch = targetView?.currentBranch === null ? undefined
    : targetView?.currentBranch ?? targetView?.branches.find((branch) => branch.isCurrent)?.name;
  const dashboardMainRecord =
    targetWorkspace === undefined
      ? undefined
      : createMainWorktreeRecord(
          targetWorkspace,
          dashboardMainBranch,
          targetView?.mainInstructions,
          targetView?.checkout,
        );

  // Accept the intended Session in the same render that native selection changes.
  // Waiting for the settlement effect would unmount the Dashboard and reset its Git tab.
  const pendingSelection = pendingDashboard.current?.selection;
  const currentDashboard = dashboard !== undefined && pendingSelection !== undefined &&
    pendingSelection.workspaceId === dashboard.workspaceId && pendingSelection.worktreeId === dashboard.worktreeId &&
    pendingSelection.sessionId === source.currentSessionId ? pendingSelection : dashboard;
  const dashboardRecord = resolveDashboardRecord(
    currentDashboard,
    source.mode,
    source.currentSessionId,
    source.workspaceIds,
    dashboard === undefined ? undefined : targetView?.worktrees,
    dashboardMainRecord,
  );
  const nativeChangesRecordKey = dashboardRecord === undefined ? undefined : JSON.stringify([
    dashboardRecord.workspaceId, dashboardRecord.worktreeId, dashboardRecord.absolutePath,
    dashboardRecord.gitRootPath, dashboardRecord.status, dashboardRecord.health, dashboardRecord.diskCleanup,
  ]);
  const nativeChangesRecord = useRef(nativeChangesRecordKey);
  nativeChangesRecord.current = nativeChangesRecordKey;
  useEffect(() => {
    if (
      dashboard !== undefined &&
      dashboardRecord === undefined &&
      (source.mode !== 'worktree' ||
        (dashboard.sessionId !== undefined && dashboard.sessionId !== source.currentSessionId) ||
        !source.workspaceIds.includes(dashboard.workspaceId) ||
        targetView !== undefined)
    ) {
      // A target Session switch can invalidate the old Dashboard in the same
      // commit that settles a new Worktree navigation. Do not cancel that
      // pending navigation while dismissing the stale page.
      setDashboard(undefined);
    }
  }, [
    dashboard,
    dashboardRecord,
    setDashboard,
    source.mode,
    source.currentSessionId,
    source.workspaceIds,
    targetView,
  ]);
  const mutation = useSurfaceMutation({ read, source });
  const lifecycleState = useLifecycleState({ props, source, mutation });
  const menus = useSurfaceMenus();
  const ordering = useSessionOrdering({ read, source, props });
  const openDashboard = useCallback(
    (record: DashboardRecord) => {
      const layout = inputProps.dashboardLayout;
      if (layout !== undefined && layout.panelInfo.getSnapshot().activePanelId !== null) {
        layout.selectPanel(null);
      }
      const workspace = source.workspaces.items.find(
        (candidate) => candidate.workspaceId === record.workspaceId,
      );
      const view = read.viewByWorkspace.get(record.workspaceId);
      let sessionIds = dashboardSessionIds(
        record,
        source.sessions,
        view?.bindings ?? [],
        source.archivedSessionIds,
        isMainWorktreeId(record.worktreeId)
          ? ordering.orderedSessionIdsByAccount.get(`main:${record.workspaceId}`)
          : ordering.orderedSessionIdsByAccount.get(`worktree:${record.worktreeId}`),
        workspace === undefined
          ? []
          : workspaceSessionIds(source.workspaces, workspace.workspaceId, source.sessions.ids),
        view?.knownSessionIds ?? [],
      );
      // A current blank may not yet appear in the target's retained membership.
      // Keep its matching native directory instead of switching to a visible row.
      const currentDirectory = inputProps.currentSessionDirectory?.();
      if (currentDirectory?.sessionId !== undefined && currentDirectory.cwd &&
          workspace?.sessionIds.includes(currentDirectory.sessionId) &&
          (currentDirectory.cwd === record.absolutePath || sameWindowsPath(currentDirectory.cwd, record.absolutePath))) {
        sessionIds = [currentDirectory.sessionId, ...sessionIds.filter((id) => id !== currentDirectory.sessionId)];
      }
      const navigation = prepareDashboardNavigation(
        record,
        sessionIds,
        currentDirectory?.sessionId ?? source.currentSessionId,
        source.sessions.phase ?? 'ready',
      );
      if (navigation.waitForSessionList === true) {
        pendingDashboard.current = undefined;
        pendingDashboardRecord.current = record;
        return;
      }
      pendingDashboardRecord.current = undefined;
      if (navigation.sessionIdToOpen !== undefined) {
        pendingDashboard.current = {
          selection: navigation.selection,
          originSessionId: source.currentSessionId,
        };
        inputProps.openSession(navigation.sessionIdToOpen);
        return;
      }
      pendingDashboard.current = undefined;
      if (navigation.selection.sessionId === undefined) inputProps.closeRightSidebar?.();
      if (navigation.selection.sessionId !== undefined && navigation.selection.sessionId !== source.currentSessionId) {
        // Native selection may lead the Surface's list snapshot during a blank Session switch.
        pendingDashboard.current = { selection: navigation.selection, originSessionId: source.currentSessionId };
        return;
      }
      setDashboard(navigation.selection);
    },
    [
      inputProps.dashboardLayout,
      inputProps.closeRightSidebar,
      inputProps.currentSessionDirectory,
      inputProps.openSession,
      ordering.orderedSessionIdsByAccount,
      read.viewByWorkspace,
      setDashboard,
      source.archivedSessionIds,
      source.currentSessionId,
      source.sessions,
      source.workspaces,
    ],
  );
  openDashboardRef.current = openDashboard;
  useEffect(() => {
    if (source.sessions.phase === 'pending') return;
    const pendingRecord = pendingDashboardRecord.current;
    if (pendingRecord === undefined) return;
    pendingDashboardRecord.current = undefined;
    openDashboard(pendingRecord);
  }, [openDashboard, source.sessions.phase]);
  useEffect(() => {
    const settlement = settlePendingDashboardNavigation(
      pendingDashboard.current,
      source.currentSessionId,
    );
    if (settlement.kind === 'open') {
      pendingDashboard.current = undefined;
      setDashboard(settlement.selection);
    } else if (settlement.kind === 'clear') {
      pendingDashboard.current = undefined;
    }
  }, [setDashboard, source.currentSessionId]);
  const expansion = useSessionExpansion({ read, source, props });
  const native = useNativeActions({ source, props, mutation });
  const drag = useDragActions({
    source,
    orderedSessionIdsByAccount: ordering.orderedSessionIdsByAccount,
    props,
    mutation,
    read,
  });
  const session = useSessionActions({ source, props, mutation, read });
  const registration = useWorktreeRegistration({
    source,
    registrationState,
    read,
    props,
    mutation,
    session,
  });
  const lifecycle = useLifecycleActions({ read, lifecycleState, source, props, mutation });
  const manageDashboardWorktree = useDashboardBatchManage({ props, read, mutation, expansion, session, lifecycleState, lifecycle, reader: props.viewReader });
  const dashboardWorkspace = source.workspaces.items.find(
    (workspace) => workspace.workspaceId === dashboardRecord?.workspaceId,
  );
  const dashboardView =
    dashboardRecord === undefined
      ? undefined
      : read.viewByWorkspace.get(dashboardRecord.workspaceId);
  const dashboardCanCreate =
    dashboardRecord?.status === 'active' &&
    dashboardRecord.diskCleanup !== 'completed' &&
    dashboardRecord.health !== 'cleaned' &&
    dashboardRecord.health !== 'repair' &&
    dashboardRecord.health !== 'recovery-needed';
  const dashboardManagedRecord =
    dashboardRecord !== undefined && isManagedDashboardRecord(dashboardRecord)
      ? dashboardRecord
      : undefined;
  const onOpenFile = useCallback(
    (filePath: string, options?: { line?: number }) => {
      if (typeof props.openResource !== 'function' || dashboardRecord === undefined) return;
      const worktreeSessions = dashboardSessionIds(
        dashboardRecord,
        source.sessions,
        dashboardView?.bindings ?? [],
        source.archivedSessionIds,
        isMainWorktreeId(dashboardRecord.worktreeId)
          ? ordering.orderedSessionIdsByAccount.get(`main:${dashboardRecord.workspaceId}`)
          : ordering.orderedSessionIdsByAccount.get(`worktree:${dashboardRecord.worktreeId}`),
        dashboardWorkspace === undefined
          ? []
          : workspaceSessionIds(
              source.workspaces,
              dashboardWorkspace.workspaceId,
              source.sessions.ids,
            ),
      );
      // A file opened from Git must stay inside the Dashboard Worktree.
      // Prefer the current Session only when it belongs to this target group.
      const targetSessionId =
        source.currentSessionId !== undefined && worktreeSessions.includes(source.currentSessionId)
          ? source.currentSessionId
          : worktreeSessions[0];
      if (targetSessionId === undefined) {
        mutation.reportActionError({ code: 'GIT_FILE_SESSION_REQUIRED', message: props.t('dashboard.git.sessionRequired'), retryable: false });
        return;
      }
      let address: string;
      try {
        // The list can retain the original Workspace cwd after Forge moves
        // the live Session into a nested or external checkout.
        const live = inputProps.currentSessionDirectory?.();
        const listed = source.sessions.byId[targetSessionId]?.cwd;
        const cwd = live?.sessionId === targetSessionId ? live.cwd ?? listed : listed;
        address = buildSessionFileAddress(
          targetSessionId,
          filePath,
          dashboardRecord.absolutePath,
          isMainWorktreeId(dashboardRecord.worktreeId) && cwd === dashboardWorkspace?.path
            ? dashboardRecord.absolutePath
            : cwd ?? dashboardRecord.absolutePath,
          dashboardRecord.gitRootPath ?? dashboardRecord.absolutePath,
        );
      } catch (error) {
        if (!(error instanceof GitFileAddressError)) throw error;
        mutation.reportActionError({ code: error.code, message: props.t('dashboard.git.outsideSession'), retryable: false });
        return;
      }
      props.openResource(address, options);
      props.openRightSidebar?.();
    },
    [
      inputProps.currentSessionDirectory,
      props.openResource,
      props.openRightSidebar,
      props.t,
      mutation.reportActionError,
      dashboardRecord,
      source.currentSessionId,
      source.sessions,
      source.archivedSessionIds,
      source.workspaces,
      dashboardView?.bindings,
      ordering.orderedSessionIdsByAccount,
      dashboardWorkspace,
    ],
  );
  if (source.mode !== 'worktree') return null;
  const { collapsed } = source;
  const { t } = props;
  return (
    <>
      {forgeConfirmation.dialog}
      {props.sidebarSeat && createPortal(<aside
        className={styles.surface}
        data-worktree-surface
        data-collapsed={collapsed || undefined}
        aria-hidden={collapsed || undefined}
        aria-label={t('mode.navigation')}
      >
        <div className={styles.wideContent}>
          <SurfaceHeader
            onOpenSession={session.openWorkspaceSession}
            expansion={expansion}
            props={props}
            source={source}
            read={read}
            mutation={mutation}
          />

          <ActivityFilterBar t={t} activity={source.activity} />

          <SurfaceContent
            source={source}
            props={props}
            lifecycle={lifecycle}
            mutation={mutation}
            session={session}
            read={read}
            expansion={expansion}
            ordering={ordering}
            drag={drag}
            menus={menus}
            registration={registration}
            native={native}
            lifecycleState={lifecycleState}
          />
        </div>

        <NativeDialogs props={props} native={native} />

        <RegistrationDialog
          props={props}
          registration={registration}
          registrationState={registrationState}
          mutation={mutation}
          read={read}
        />

        <LifecycleDialogs
          props={props}
          lifecycleState={lifecycleState}
          mutation={mutation}
          lifecycle={lifecycle}
          expansion={expansion}
          read={read}
          session={session}
        />

      </aside>, props.sidebarSeat.element)}
      {dashboard !== undefined &&
        dashboardRecord === undefined &&
        dashboard.sessionId === source.currentSessionId &&
        source.workspaceIds.includes(dashboard.workspaceId) &&
        targetView === undefined && (
          <DashboardRequest
            context={targetWorkspace === undefined ? dashboard.workspaceId : targetWorkspace.title + ' · ' + targetWorkspace.path}
            t={t}
            error={
              read.readState.error ??
              read.readState.targetErrors?.[dashboard.workspaceId]
            }
            onClose={closeDashboard}
            onRetry={() => {
              void read.refresh({
                userRequested: true, scope: { kind: 'workspace', workspaceId: dashboard.workspaceId },
                preserveCurrent: true,
              });
            }}
          />
        )}
      {dashboardRecord !== undefined && (
        <WorktreeDashboard
          key={`${dashboardRecord.workspaceId}:${dashboardRecord.worktreeId}`}
          manager={props.manager}
          initialTab={dashboard?.initialTab}
          record={dashboardRecord}
          worktrees={dashboardView?.worktrees ?? []}
          mainRecord={dashboardMainRecord}
          onOpenWorktree={openDashboard}
          onManageWorktree={props.manager === undefined ? undefined : manageDashboardWorktree}
          onSaveInstructions={
            props.manager
              ? async (instructions, expectedInstructions) => {
                  try {
                    return await props.manager!.updateWorktreeInstructions({
                      workspaceId: dashboardRecord.workspaceId,
                      worktreeId: dashboardRecord.worktreeId,
                      instructions,
                      expectedInstructions,
                    });
                  } finally {
                    void read.refresh({
                      preserveCurrent: true,
                      scope: { kind: 'workspace', workspaceId: dashboardRecord.workspaceId },
                    });
                  }
                }
              : undefined
          }
          onSaveBaseline={
            props.manager &&
            typeof props.manager.updateWorktreeBaseBranch === 'function' &&
            dashboardManagedRecord !== undefined &&
            dashboardCanCreate
              ? async (baseBranch, expectedBaseBranch) => {
                  try {
                    return await props.manager!.updateWorktreeBaseBranch({
                      workspaceId: dashboardRecord.workspaceId,
                      worktreeId: dashboardRecord.worktreeId,
                      baseBranch,
                      expectedBaseBranch,
                    });
                  } finally {
                    void read.refresh({
                      preserveCurrent: true,
                      scope: { kind: 'workspace', workspaceId: dashboardRecord.workspaceId },
                    });
                  }
                }
              : undefined
          }
          branches={dashboardView?.branches ?? []}
          branchesLoading={dashboardView === undefined && read.readState.status === 'loading'}
          onLoadBranches={props.manager === undefined ? undefined
            : () => props.manager!.listBranches({ workspaceId: dashboardRecord.workspaceId })}
          onFetchBranches={props.manager?.fetchRemoteBranches === undefined ? undefined : async () => {
            try {
              return await props.manager!.fetchRemoteBranches({ workspaceId: dashboardRecord.workspaceId });
            } finally {
              void read.refresh({ preserveCurrent: true, scope: { kind: 'workspace', workspaceId: dashboardRecord.workspaceId } });
            }
          }}
          workspaceTitle={dashboardWorkspace?.title ?? ''}
          sessions={source.sessions}
          sessionPresentations={source.sessionPresentations}
          sessionIds={dashboardSessionIds(
            dashboardRecord,
            source.sessions,
            dashboardView?.bindings ?? [],
            source.archivedSessionIds,
            isMainWorktreeId(dashboardRecord.worktreeId)
              ? ordering.orderedSessionIdsByAccount.get(`main:${dashboardRecord.workspaceId}`)
              : ordering.orderedSessionIdsByAccount.get(`worktree:${dashboardRecord.worktreeId}`),
            dashboardWorkspace === undefined
              ? []
              : workspaceSessionIds(
                  source.workspaces,
                  dashboardWorkspace.workspaceId,
                  source.sessions.ids,
                ),
            dashboardView?.knownSessionIds ?? [],
          )}
          actionPending={mutation.actionPending}
          onSyncBaseline={props.manager?.syncWorktreeBaseline !== undefined && dashboardManagedRecord !== undefined &&
            dashboardCanCreate && (dashboardRecord.health === undefined || dashboardRecord.health === 'ready')
            ? async (strategy, baseBranch, requestId) => {
              let completed = false;
              try {
                const result = await props.manager!.syncWorktreeBaseline!({ workspaceId: dashboardRecord.workspaceId,
                  worktreeId: dashboardRecord.worktreeId, strategy, baseBranch, requestId });
                completed = true;
                return result;
              } finally {
                // A transport failure does not prove admission finished. Its
                // recovery read must not suppress a later Host notification.
                void read.refresh({ preserveCurrent: true, changeId: completed ? requestId : undefined,
                  scope: { kind: 'workspace', workspaceId: dashboardRecord.workspaceId } });
              }
            } : undefined}
          onOpenFile={typeof props.openResource === 'function' ? onOpenFile : undefined}
          onOpenNativeChanges={async (baseBranch, isBaseCurrent = () => true) => {
            const isCurrent = () => isBaseCurrent() && nativeChangesSelection.current === dashboard && dashboard !== undefined &&
              nativeChangesRecord.current === nativeChangesRecordKey;
            mutation.clearActionError();
            const ids = dashboardSessionIds(dashboardRecord, source.sessions,
              dashboardView?.bindings ?? [], source.archivedSessionIds, [],
              dashboardWorkspace?.sessionIds ?? [], dashboardView?.knownSessionIds);
            let switching = false;
            const result = await props.openNativeChanges?.(dashboardRecord, ids, isCurrent, (sessionId) => {
              if (!isCurrent() || dashboard === undefined) return;
              const pending = { selection: { ...dashboard, sessionId }, originSessionId: source.currentSessionId };
              pendingDashboard.current = pending;
              pendingDashboardRecord.current = undefined;
              try {
                inputProps.openSession(sessionId);
              } catch (error) {
                if (pendingDashboard.current === pending) pendingDashboard.current = undefined;
                throw error;
              }
              switching = true;
              // Native selection can commit before this async action resumes.
              if (nativeChangesSelection.current === dashboard || nativeChangesSelection.current === pending.selection) {
                mutation.reportActionError(nativeChangesError('session-switching'));
              }
            }, forgeConfirmation.confirm, { baseBranch })
              .catch(() => 'verification-failed' as const) ?? 'unavailable';
            if (switching || !isCurrent() || result === 'opened' || result === 'stale' || result === 'cancelled') return;
            mutation.reportActionError(nativeChangesError(result));
          }}
          onOpenSession={(sessionId) =>
            session.openWorkspaceSession(dashboardRecord.workspaceId, sessionId)
          }
          onCreateSession={
            dashboardCanCreate &&
            (isMainWorktreeId(dashboardRecord.worktreeId)
              ? props.createMainSession !== undefined
              : props.createSessionForWorktree !== undefined)
              ? () => {
                  if (mutation.actionPending) return;
                  closeDashboard();
                  if (isMainWorktreeId(dashboardRecord.worktreeId)) {
                    props.createMainSession?.(dashboardRecord.workspaceId);
                  } else {
                    void session.createSession({
                      workspaceId: dashboardRecord.workspaceId,
                      worktreeId: dashboardRecord.worktreeId,
                      cwd: dashboardRecord.absolutePath,
                    });
                  }
                }
              : undefined
          }
          onCreateWorktree={
            dashboardCanCreate &&
            (dashboardRecord.currentBranch !== null || isMainWorktreeId(dashboardRecord.worktreeId)) &&
            dashboardRecord.branch.length > 0 &&
            dashboardWorkspace !== undefined &&
            dashboardView !== undefined
              ? () => {
                  if (mutation.actionPending) return;
                  const branch = dashboardRecord.currentBranch ?? dashboardRecord.branch;
                  registration.openWorktreeCreator(dashboardWorkspace, {
                    baseBranch: dashboardRecord.currentBranch === null ? 'HEAD' : branch,
                    newBranch: createNumberedWorktreeName(branch, [
                      ...dashboardView.branches.map((candidate) => candidate.name),
                      ...dashboardView.worktrees.map((candidate) => candidate.branch),
                    ]),
                  });
                }
              : undefined
          }
          onArchiveWorktree={
            dashboardManagedRecord !== undefined &&
            dashboardManagedRecord.status === 'active' &&
            dashboardManagedRecord.health !== 'recovery-needed'
              ? () => {
                  if (mutation.actionPending) return;
                  lifecycleState.setWorktreeRemoval(dashboardManagedRecord);
                  mutation.clearActionError();
                }
              : undefined
          }
          t={t}
          onClose={closeDashboard}
          onOpenSidebar={source.currentSessionId === undefined ? undefined : props.openRightSidebar}
          isRightSidebarExpanded={props.isRightSidebarExpanded}
        />
      )}
    </>
  );
}
