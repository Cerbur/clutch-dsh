import { createElement } from 'react';
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store';
import type { Context } from '@deepseek-ai/cordis';
import type { SessionId } from '@deepseek-ai/dsh-session/types';
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types';
import { createLocalSessionConnector } from './session/local-session.js';
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client';
import type {
  SessionListState,
} from '@deepseek-ai/dsh-api-session-controller/client';
import type {
  WorkspaceSnapshot,
} from '@deepseek-ai/dsh-api-workspace-controller/client';
import type {} from '@deepseek-ai/dsh-client-locale/client';
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client';
import type {} from '@deepseek-ai/dsh-client-ui-layout/client';
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client';
import type {} from '@deepseek-ai/dsh-client-ui-session/client';
import type {} from '@deepseek-ai/dsh-client-ui-session-panel/client';
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client';
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client';
import type { WorktreeLocaleKey } from './locales.js';
import { WORKTREE_NS, en, zh } from './locales.js';
import { createWorktreeConnectionAdapter } from './worktree-connection.js';
import { createWorktreeToolChangeMonitor } from './worktree-tool-changes.js';
import { RestartNotice } from './restart-notice.js';
import { RestartToast } from './surface/components/RestartToast.js';
import { WorktreeHeaderContext } from './context/WorktreeContext.js';
import { switchViewMode } from './view/view-mode-dispatch.js';
import { IconDashboard } from './dashboard/dashboard-icon.js';
import { IconBranchOutline16 } from './dsh-icons.js';
import {
  WorktreeSessionSection,
  WorktreeSectionSource,
  type WorktreeSectionDialog,
  type WorktreeSectionDialogsProps,
} from './dashboard/WorktreeSessionSection.js';
import { createSessionPanelResources, type SessionPanelResources } from './dashboard/session-panel-resources.js';
import { createSessionPanelPreference } from './dashboard/session-panel-preference.js';
import { DashboardHeaderAction } from './dashboard/DashboardHeaderAction.js';
import type { DashboardRecord, DashboardSelection } from './dashboard/dashboard-selection.js';
import { createWorkspaceDirectoryFlow } from './view/workspace-directory-flow.js';
import { WorktreeOverlay } from './overlay/WorktreeOverlay.js';
import type { WorktreeSurfaceInjected } from './surface/types.js';
import { workspaceSidebarMount } from './view/sidebar-workspace-slot.js';
import { WorktreeSettings } from './settings/WorktreeSettings.js';
import { installWorktreeCommandActivity } from './command-activity.js';
import { installWorktreeSteerActivity, WORKTREE_STEER_TARGET } from './steer/steer-activity.js';
import { SteerDock } from './steer/SteerDock.js';
import { worktreeNotifications } from './surface/notification-center.js';
import { openWorktreeErrorSettings } from './settings/settings-navigation.js';
import { createWorktreeContextProjection } from './context/worktree-context-store.js';
import { createWorktreeExpandStateStore } from './view/worktree-expand-state.js';
import { createWorktreeSessionOrderStore } from './session/worktree-session-order.js';
import { createWorktreeViewStore } from './view/view-mode-store.js';
import { createWorktreeViewReader } from './view/worktree-view-read.js';
import {
  createVirtualWorkspaceMembership,
} from './session/virtual-workspace-membership.js';
import {
  createWorktreeSessionConnector,
  type WorktreeSessionSnapshotReader,
} from './session/worktree-session.js';
import { renameWorktreeSession } from './session/session-rename.js';
import { clientSessions, openWorktreeSession } from './session/session-navigation.js';
import { createNativeChangesNavigation } from './dashboard/git/native-changes-navigation.js';
import { ensureNativeForge } from './dashboard/git/native-forge-activation.js';
import { createNativeForgeBaseBridge, syncNativeForgeBase } from './dashboard/git/native-forge-base.js';
import type { SessionBinding } from '../contract/index.js';
import type { WorktreeSlotRegistry } from './dsh-slot-contract.js';
import type {} from './dsh-slot-contract.js';
import {
  createWorktreeSessionForkCoordinator,
  type WorktreeForkInput,
  type WorktreeForkBindingIndex,
  type WorktreeForkBindingLookupResult,
  type WorktreeForkSessionListReader,
  type ForgottenWorktree,
} from './session/worktree-session-fork.js';
import type { VirtualWorkspaceBinding } from './view/view-mode.js';

declare module '@deepseek-ai/cordis' {
  interface Context {
    connection: ConnectionHandle;
  }
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    worktree: WorktreeLocaleKey;
  }
}

export {
  WORKTREE_CONNECTION_CHANNEL,
  WORKTREE_CONNECTION_ENDPOINTS,
  WorktreeConnectionError,
  createWorktreeConnectionAdapter,
} from './worktree-connection.js';
export type {
  WorktreeConnectionAdapter,
  WorktreeConnectionErrorOptions,
  WorktreeConnectionRpc,
} from './worktree-connection.js';
export type { WorktreeViewActions, WorktreeViewMode, WorktreeViewState } from './view/view-mode.js';

type WorkspaceListSnapshot = Pick<WorkspaceSnapshot, 'items'>;
type SessionLineageSnapshot = Pick<SessionListState, 'ids' | 'byId'>;

interface ForkableSessions {
  fork?: (input: WorktreeForkInput) => Promise<string>;
}

interface SidebarRightControllerLike {
  active?: () => { id: string; contentId?: string; kind?: string } | undefined;
  mounted?: { getSnapshot(): string | undefined };
  isExpanded?: () => boolean;
  toggleExpanded?: () => void;
  openResource?: (address: string, options?: { params?: { line?: number }; kind?: string; destination?: 'sidebar' }) => void;
}

function sidebarRightController(ctx: Context): SidebarRightControllerLike | undefined {
  // Optional sibling service: property access requires a declared Cordis injection.
  // Resolve at action time so late registration/disposal is reflected without
  // making the whole Worktree navigation depend on the rightbar plugin.
  return ctx.get('sidebarRight') as SidebarRightControllerLike | undefined;
}

function forkRelatedSessionIds(
  snapshot: SessionLineageSnapshot,
): ReadonlySet<string> | undefined {
  if (
    typeof snapshot !== 'object' ||
    snapshot === null ||
    !Array.isArray(snapshot.ids) ||
    typeof snapshot.byId !== 'object' ||
    snapshot.byId === null ||
    Array.isArray(snapshot.byId)
  ) {
    return undefined;
  }
  const related = new Set<string>();
  for (const childSessionId of snapshot.ids) {
    if (typeof childSessionId !== 'string') return undefined;
    const summary = snapshot.byId[childSessionId];
    if (
      summary !== undefined &&
      (typeof summary !== 'object' || summary === null || Array.isArray(summary))
    ) {
      return undefined;
    }
    const parentSessionId = summary?.parentId;
    if (
      parentSessionId === undefined ||
      parentSessionId === childSessionId ||
      summary?.blank === true ||
      summary?.origin === 'subagent' ||
      snapshot.byId[parentSessionId] === undefined
    ) {
      continue;
    }
    related.add(childSessionId);
    related.add(parentSessionId);
  }
  return related;
}

function workspaceMembershipSignature(
  snapshot: WorkspaceListSnapshot,
  sessions: SessionLineageSnapshot,
): string | undefined {
  const relatedSessionIds = forkRelatedSessionIds(sessions);
  if (relatedSessionIds === undefined) return undefined;
  if (typeof snapshot !== 'object' || snapshot === null || !Array.isArray(snapshot.items)) {
    return undefined;
  }
  const facts: Array<readonly [string, readonly string[]]> = [];
  for (const workspace of snapshot.items) {
    if (
      typeof workspace !== 'object' ||
      workspace === null ||
      typeof workspace.workspaceId !== 'string' ||
      !Array.isArray(workspace.sessionIds) ||
      workspace.sessionIds.some((sessionId: string) => typeof sessionId !== 'string')
    ) {
      return undefined;
    }
    facts.push([
      workspace.workspaceId,
      workspace.sessionIds.filter((sessionId: string) => relatedSessionIds.has(sessionId)).sort(),
    ]);
  }
  // This signature tracks membership, not presentation order.
  facts.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return JSON.stringify(facts);
}

/** Required DSH Client services; Connection is the sole Worktree wire dependency. */
export const inject = ['connection', 'locale', 'slots', 'sessions', 'workspaces', 'uiWorkspace', 'uiConversation', 'uiSession.sessionStatus', 'layout'];

/**
 * DSH Client entry. The adapter is composed once per plugin fiber and is disposed
 * with that fiber, so slot consumers share one manager and one request lifetime.
 */
export function apply(ctx: Context): void {
  installWorktreeCommandActivity(ctx);
  installWorktreeSteerActivity(ctx);
  const locale = ctx.locale as unknown as {
    register(
      namespace: typeof WORKTREE_NS,
      dictionaries: { readonly zh: typeof zh; readonly en: typeof en },
    ): () => void;
  };
  ctx.effect(
    () => locale.register(WORKTREE_NS, { zh, en }),
    'clutch-dsh-worktree: locale dictionaries',
  );
  const manager = createWorktreeConnectionAdapter(ctx.connection.rpc);
  const viewReader = createWorktreeViewReader(manager, (workspaceId) => {
    const snapshot = ctx.workspaces.list.getSnapshot();
    return {
      sessionIds: snapshot.items.find((item) => item.workspaceId === workspaceId)?.sessionIds ?? [],
      pending: snapshot.phase !== undefined && snapshot.phase !== 'ready',
    };
  });
  const restartNotice = new RestartNotice((signal) => manager.probeHost(signal));
  const dashboardStore = createSnapshotStore<DashboardSelection | undefined>(undefined);
  const sectionDialogStore = createSnapshotStore<WorktreeSectionDialog | undefined>(undefined);
  let sectionDialogToken = 0;
  ctx.effect(() => () => sectionDialogStore.set(undefined), 'clutch-dsh-worktree: Session section dialogs');
  const sessions = clientSessions(ctx);
  const nativeChangesScreen = () => {
    try {
      const uiSession = ctx.get('uiSession') as {
        adapter?: { current?: { getSnapshot(): { key?: string } } };
      } | undefined;
      const sessionId = uiSession?.adapter?.current?.getSnapshot?.()?.key;
      const binding = sessionId === undefined ? undefined : sessions.binding?.(sessionId as SessionId);
      const snapshot = binding?.session.getSnapshot();
      const cwd = binding?.session.projections?.faceOf?.('workingDirectory').getSnapshot();
      return {
        sessionId,
        supported: typeof uiSession?.adapter?.current?.getSnapshot === 'function' &&
          typeof sessions.binding === 'function' &&
          typeof sidebarRightController(ctx)?.mounted?.getSnapshot === 'function',
        workspaceId: ctx.workspaces.list.getSnapshot().items
          .find((workspace) => workspace.sessionIds.includes(sessionId as SessionId))?.workspaceId,
        cwd: typeof cwd === 'string' ? cwd : undefined,
        ready: snapshot?.openState === 'open' && !snapshot.removed,
        mountedSessionId: sidebarRightController(ctx)?.mounted?.getSnapshot(),
      };
    } catch {
      return { supported: false, ready: false };
    }
  };
  const nativeChangesSidebar = () => {
    const sidebar = sidebarRightController(ctx);
    const tabs = ctx.get('sidebarRightTabs') as {
      candidates?: (address: string) => readonly { kind: string; id: string }[];
    } | undefined;
    if (typeof sidebar?.openResource !== 'function' || typeof sidebar.isExpanded !== 'function' ||
        typeof sidebar.toggleExpanded !== 'function' || typeof tabs?.candidates !== 'function') return undefined;
    return {
      accepts: (address: string) => tabs.candidates!(address).some((tab) =>
        tab.kind === 'forge-changes' && tab.id === '@deepseek-ai/dsh-experimental-client-ui-forge/changes'),
      open: (address: string) => {
        sidebar.openResource!(address, { kind: 'forge-changes', destination: 'sidebar' });
        if (!sidebar.isExpanded!()) sidebar.toggleExpanded!();
      },
    };
  };
  const forgeBase = createNativeForgeBaseBridge({
    slots: ctx.slots,
    activeTab: () => sidebarRightController(ctx)?.active?.(),
  });
  ctx.effect(() => () => forgeBase.dispose(), 'clutch-dsh-worktree: Forge Base bridge cleanup');
  const syncBase: NonNullable<Parameters<typeof createNativeChangesNavigation>[0]['syncBase']> =
    async (record, sessionId, address, isCurrent, signal, baseBranch, scope) => {
      const result = await syncNativeForgeBase(forgeBase, manager, {
        workspaceId: record.workspaceId, worktreeId: record.worktreeId,
        sessionId, address, baseBranch, scope, isCurrent, signal,
      });
      console.info('[Worktree native Diff]', JSON.stringify({ phase: 'base-sync', scope: scope ?? 'branch', result }));
    };
  // Session-section clicks never activate Forge or select a different Session.
  // Opening the right sidebar can narrow the gutter and unmount a docked Session panel,
  // so post-open Forge scope/base sync stays authorized while the same Session stays open without Dashboard.
  const sectionNativeChanges = createNativeChangesNavigation({
    manager, screen: nativeChangesScreen, sidebar: nativeChangesSidebar,
    openSession: () => {}, syncBase,
    syncAuthority: () => dashboardStore.getSnapshot() === undefined,
  });
  ctx.effect(() => () => sectionNativeChanges.dispose(), 'clutch-dsh-worktree: Session section native Changes cleanup');
  const nativeChanges = createNativeChangesNavigation({
    manager,
    syncBase,
    onDiagnostic: (event) => console.info('[Worktree native Diff]', JSON.stringify(event)),
    ensureAvailable: (address, confirm, signal, isCurrent) => ensureNativeForge({
      manager, confirm, signal, isCurrent,
      onDiagnostic: (event) => console.info('[Worktree native Diff]', JSON.stringify(event)),
      ready: () => {
        const tabs = ctx.get('sidebarRightTabs') as {
          candidates?: (address: string) => readonly { kind: string; id: string }[];
        } | undefined;
        return tabs?.candidates?.(address).some((tab) =>
          tab.kind === 'forge-changes' && tab.id === '@deepseek-ai/dsh-experimental-client-ui-forge/changes') ?? false;
      },
    }),
    screen: nativeChangesScreen,
    openSession: (sessionId) => openWorktreeSession(ctx.uiWorkspace, sessions, sessionId as SessionId),
    sidebar: nativeChangesSidebar,
  });
  ctx.effect(() => () => nativeChanges.dispose(), 'clutch-dsh-worktree: native Changes navigation cleanup');
  const slots = ctx.slots as unknown as WorktreeSlotRegistry;
  const mountWorkspaceSidebar = workspaceSidebarMount(slots);
  const directoryFlow = createWorkspaceDirectoryFlow(ctx.slots, async (path) => {
    await ctx.workspaces.create({ path });
  });
  ctx.effect(() => () => directoryFlow.dispose(), 'clutch-dsh-worktree: directory flow cleanup');
  slots.inject('conversation.input.dock', () => slots.register({
    name: 'conversation.input.dock',
    id: 'clutch-dsh-worktree-steer',
    order: 21,
    locale: WORKTREE_NS,
    inject: (sessionId: SessionId) => {
      const binding = sessions.binding(sessionId);
      if (binding === undefined) throw new Error('Worktree steer: Session is unavailable');
      return { steer: ctx.uiConversation.binding(binding).target(WORKTREE_STEER_TARGET) };
    },
  }, SteerDock));
  ctx.effect(() => {
    const notice = restartNotice;
    const check = () => void notice.check();
    const reset = ctx.on('connection/reset', check);
    const overlay = slots.inject('shell.overlay', () =>
      slots.register(
        {
          name: 'shell.overlay',
          id: 'clutch-dsh-worktree-restart-toast',
          locale: WORKTREE_NS,
          inject: () => ({ notice }),
        },
        RestartToast,
      ),
    );
    check();
    return () => {
      notice.dispose();
      reset();
      overlay();
    };
  }, 'clutch-dsh-worktree: restart reminder');
  const virtualWorkspaceMembership = createVirtualWorkspaceMembership(ctx.workspaces.list);
  let sessionPanelResources: SessionPanelResources | undefined;
  const contextProjection = createWorktreeContextProjection({
    sessions: sessions.list,
    workspaces: ctx.workspaces.list,
    viewReader,
    storeFactory: createSnapshotStore,
    onWorkspacePathChange: (workspaceId, changeId) => {
      sessionPanelResources?.notifyWorkspacePathChange(workspaceId, changeId);
    },
  });
  const toolChanges = createWorktreeToolChangeMonitor({
    read: (revision, signal) => manager.watchToolChanges(revision, signal),
    changed: ({ workspaceId, requestId }) => {
      viewReader.invalidate(workspaceId, { changeId: requestId });
      if (contextProjection.store.getSnapshot().workspaceId === workspaceId) {
        void contextProjection.refresh();
      }
    },
  });
  ctx.effect(() => () => toolChanges.dispose(), 'clutch-dsh-worktree: tool notification cleanup');
  ctx.on('connection/reset', () => {
    viewReader.resetChangeIds();
    toolChanges.reset();
  });
  if (typeof document !== 'undefined') toolChanges.start();
  ctx.effect(() => () => manager.dispose(), 'clutch-dsh-worktree: connection cleanup');
  ctx.effect(() => () => viewReader.dispose(), 'clutch-dsh-worktree: view reader cleanup');
  ctx.effect(
    () => () => virtualWorkspaceMembership.dispose(),
    'clutch-dsh-worktree: Workspace membership cleanup',
  );
  ctx.effect(
    () => () => contextProjection.dispose(),
    'clutch-dsh-worktree: Session context cleanup',
  );
  void contextProjection.refresh();
  const viewStore = createWorktreeViewStore();
  const panelPreference = createSessionPanelPreference(createSnapshotStore);
  const expandState = createWorktreeExpandStateStore(createSnapshotStore);
  slots.inject('settings.section', () =>
    slots.register({
      name: 'settings.section',
      id: 'clutch-dsh-worktree',
      order: 36,
      locale: WORKTREE_NS,
      label: () => ctx.locale.bind(WORKTREE_NS)('settings.title'),
    }, (props) => createElement(WorktreeSettings, { ...props, manager, panelPreference, expandState })),
  );
  slots.inject('settings.section.icon', () =>
    slots.register({
      name: 'settings.section.icon',
      id: 'clutch-dsh-worktree',
    }, (props) => createElement(IconBranchOutline16, { size: props.size })),
  );
  ctx.effect(() => () => worktreeNotifications.dispose(), 'clutch-dsh-worktree: diagnostics cleanup');
  const sessionOrder = createWorktreeSessionOrderStore(createSnapshotStore);
  ctx.effect(() => () => sessionOrder.dispose(), 'clutch-dsh-worktree: Session order cleanup');

  const ensureSessionWorkspace = (workspaceId: string, sessionId: string): void => {
    virtualWorkspaceMembership.ensure({ workspaceId, sessionId });
  };
  const syncSessionWorkspaces = (bindings: readonly VirtualWorkspaceBinding[]): void => {
    virtualWorkspaceMembership.sync(bindings);
  };
  const syncWorkspaceSessions = (workspaceId: string, bindings: readonly VirtualWorkspaceBinding[]): void => {
    virtualWorkspaceMembership.syncWorkspace(workspaceId, bindings);
  };

  const forkableSessions = sessions as unknown as ForkableSessions;
  const nativeFork = forkableSessions.fork;
  const workspaceBindingReads = new Map<
    string,
    Promise<readonly SessionBinding[]>
  >();
  const readWorkspaceBindings = (workspaceId: string): Promise<readonly SessionBinding[]> => {
    const current = workspaceBindingReads.get(workspaceId);
    if (current !== undefined) return current;
    const promise = manager.listBindings({ workspaceId }).finally(() => {
      if (workspaceBindingReads.get(workspaceId) === promise) {
        workspaceBindingReads.delete(workspaceId);
      }
    });
    workspaceBindingReads.set(workspaceId, promise);
    return promise;
  };
  const findWorktreeSessionBindings = async (
    sessionIds: readonly string[],
  ): Promise<WorktreeForkBindingIndex> => {
    const requested = [...new Set(sessionIds)];
    const requestedSet = new Set(requested);
    const workspaces = ctx.workspaces.list.getSnapshot().items;
    const workspaceIds = [
      ...new Set<string>(workspaces.map((workspace) => workspace.workspaceId)),
    ];
    const owners = new Map<string, string[]>();
    for (const workspace of workspaces) {
      for (const sessionId of workspace.sessionIds) {
        if (!requestedSet.has(sessionId)) continue;
        const workspaceOwners = owners.get(sessionId) ?? [];
        if (!workspaceOwners.includes(workspace.workspaceId)) {
          workspaceOwners.push(workspace.workspaceId);
          owners.set(sessionId, workspaceOwners);
        }
      }
    }
    const unknownScope = requested.some((sessionId) => (owners.get(sessionId)?.length ?? 0) === 0);
    const selectedWorkspaceIds = unknownScope
      ? workspaceIds
      : workspaceIds.filter((workspaceId) =>
          requested.some((sessionId) => owners.get(sessionId)?.includes(workspaceId) === true),
        );
    const results = await Promise.allSettled(
      selectedWorkspaceIds.map((workspaceId) => readWorkspaceBindings(workspaceId)),
    );
    const resultByWorkspaceId = new Map(
      selectedWorkspaceIds.map((workspaceId, index) => [workspaceId, results[index]]),
    );
    const bySessionId = new Map<string, WorktreeForkBindingLookupResult>();
    for (const sessionId of requested) {
      const relevantWorkspaceIds = owners.get(sessionId) ?? selectedWorkspaceIds;
      let found: SessionBinding | undefined;
      let failed: unknown;
      for (const workspaceId of relevantWorkspaceIds) {
        const result = resultByWorkspaceId.get(workspaceId);
        if (result === undefined) continue;
        if (result.status === 'rejected') {
          failed ??= result.reason;
          continue;
        }
        const binding = result.value.find(
          (candidate) => candidate.sessionId === sessionId && candidate.status === 'active',
        );
        if (binding !== undefined) {
          found = binding;
          break;
        }
      }
      bySessionId.set(
        sessionId,
        found === undefined
          ? failed === undefined ? { status: 'missing' } : { status: 'error', error: failed }
          : { status: 'found', binding: found },
      );
    }
    return { bySessionId };
  };
  const forkCoordinator = typeof nativeFork !== 'function'
    ? undefined
    : createWorktreeSessionForkCoordinator({
        fork: (input) => nativeFork.call(sessions, input),
        findBindings: findWorktreeSessionBindings,
        bindSession: (input) => manager.bindSession(input),
        sessions: sessions.list as unknown as WorktreeForkSessionListReader,
      });
  if (forkCoordinator !== undefined) {
    forkableSessions.fork = (input) => forkCoordinator.fork(input);
    const reconcileForkChildren = (): void => {
      void forkCoordinator.reconcile();
    };
    let lastWorkspaceMembershipSignature = workspaceMembershipSignature(
      ctx.workspaces.list.getSnapshot(),
      sessions.list.getSnapshot(),
    );
    const reconcileForkChildrenForWorkspace = (): void => {
      const nextSignature = workspaceMembershipSignature(
        ctx.workspaces.list.getSnapshot(),
        sessions.list.getSnapshot(),
      );
      const changed =
        nextSignature !== undefined && nextSignature !== lastWorkspaceMembershipSignature;
      if (nextSignature !== undefined) lastWorkspaceMembershipSignature = nextSignature;
      void forkCoordinator.reconcile({ force: changed });
    };
    const unsubscribeSessionList = sessions.list.subscribe(reconcileForkChildren);
    const unsubscribeWorkspaceList = ctx.workspaces.list.subscribe(reconcileForkChildrenForWorkspace);
    ctx.effect(
      () => () => {
        unsubscribeSessionList();
        unsubscribeWorkspaceList();
        forkCoordinator.dispose();
        forkableSessions.fork = nativeFork;
      },
      'clutch-dsh-worktree: Session fork cleanup',
    );
    void forkCoordinator.reconcile();
  }
  const worktreeSessionConnector = createWorktreeSessionConnector({
    manager,
    viewReader,
    sessions: sessions.list as unknown as WorktreeSessionSnapshotReader,
    archivedSessionIds: () => ctx.workspaces.list.getSnapshot().archivedSessionIds,
    createSession: async (input) => String(await sessions.create(input)),
    createBoundSession: (input) => manager.createWorktreeSession({
      workspaceId: input.workspaceId, worktreeId: input.worktreeId,
      requestId: input.requestId,
    }),
    ensureSessionWorkspace,
    openSession: (sessionId) =>
      openWorktreeSession(ctx.uiWorkspace, sessions, sessionId as SessionId),
  });
  const localSessionConnector = createLocalSessionConnector({
    manager,
    canReuseSession: (input) => manager.canReuseLocalSession(input),
    sessions: sessions.list as unknown as WorktreeSessionSnapshotReader,
    workspace: (id) => ctx.workspaces.list.getSnapshot().items.find((item) => item.workspaceId === id),
    archivedSessionIds: () => ctx.workspaces.list.getSnapshot().archivedSessionIds,
    createSession: async ({ workspaceId, cwd, sessionId }) => String(await sessions.create({
      workspaceId: workspaceId as WorkspaceId, cwd,
      ...(sessionId === undefined ? {} : { sessionId: sessionId as SessionId }),
    })),
    refreshSession: async (id) => { await sessions.refreshProjections(id as SessionId); },
    openSession: (id) => openWorktreeSession(ctx.uiWorkspace, sessions, id as SessionId),
  });
  ctx.effect(() => () => localSessionConnector.dispose(), 'clutch-dsh-worktree: Local Session connector cleanup');
  ctx.effect(
    () => () => worktreeSessionConnector.dispose(),
    'clutch-dsh-worktree: Worktree Session connector cleanup',
  );

  const openDashboardForSession = (sessionId: string): void => {
    switchViewMode('worktree');
    const contextSnapshot = contextProjection.store.getSnapshot();
    let targetWorkspaceId: string | undefined;
    let targetWorktreeId: string | undefined;

    if (contextSnapshot.sessionId === sessionId) {
      if (contextSnapshot.value.kind === 'worktree') {
        targetWorkspaceId = contextSnapshot.workspaceId;
        targetWorktreeId = contextSnapshot.value.worktreeId;
      } else if (contextSnapshot.value.kind === 'main') {
        targetWorkspaceId = contextSnapshot.workspaceId;
        targetWorktreeId = 'main';
      }
    }

    if (targetWorkspaceId === undefined) {
      const workspaces =
        (
          ctx.workspaces.list.getSnapshot() as {
            items?: readonly { workspaceId: string; sessionIds: readonly string[] }[];
          }
        )?.items ?? [];
      const workspace = workspaces.find((candidate) => candidate.sessionIds?.includes(sessionId));
      if (workspace !== undefined) {
        targetWorkspaceId = workspace.workspaceId;
        targetWorktreeId = 'main';
      }
    }

    if (targetWorkspaceId !== undefined && targetWorktreeId !== undefined) {
      dashboardStore.set({
        workspaceId: targetWorkspaceId,
        worktreeId: targetWorktreeId,
        sessionId,
      });
    }
  };

  slots.inject('conversation.session.header.actions', () =>
    slots.register(
      {
        name: 'conversation.session.header.actions',
        id: 'clutch-dsh-worktree-context-header',
        order: -5,
        locale: WORKTREE_NS,
        inject: () => ({ hooks: { worktreeContext: contextProjection.store } }),
      },
      WorktreeHeaderContext,
    ),
  );

  slots.inject('conversation.session.header.utilities', () =>
    slots.register(
      {
        name: 'conversation.session.header.utilities',
        id: 'clutch-dsh-worktree-dashboard-header',
        order: -10,
        locale: WORKTREE_NS,
        inject: () => ({
          hooks: { worktreeContext: contextProjection.store },
          openDashboard: openDashboardForSession,
        }),
      },
      DashboardHeaderAction,
    ),
  );

  const sectionResources = createSessionPanelResources(manager, viewReader, toolChanges.subscribe);
  sessionPanelResources = sectionResources;
  ctx.effect(() => {
    const offReset = ctx.on('connection/reset', () => sectionResources.reset());
    return () => {
      offReset();
      if (sessionPanelResources === sectionResources) sessionPanelResources = undefined;
      sectionResources.dispose();
    };
  }, 'clutch-dsh-worktree: Session section resources');
  const openSectionDialog = (kind: WorktreeSectionDialog['kind'], record: import('../contract/index.js').WorktreeRecord): void => {
    sectionDialogStore.set({ kind, record, token: ++sectionDialogToken });
  };
  slots.inject('conversation.session.panel.section', () =>
    slots.register({
      name: 'conversation.session.panel.section',
      id: 'clutch-dsh-worktree',
      order: 150,
      locale: WORKTREE_NS,
      label: () => ctx.locale.bind(WORKTREE_NS)('section.title'),
      inject: () => ({
        manager: sectionResources.manager,
        panelPreference,
        resources: sectionResources,
        viewReader,
        dashboardStore,
        dialogStore: sectionDialogStore,
        openBaselineEditor: (record: import('../contract/index.js').WorktreeRecord) =>
          openSectionDialog('baseline', record),
        openBaselineSync: (record: import('../contract/index.js').WorktreeRecord) =>
          openSectionDialog('sync', record),
        openNativeChanges: (record: DashboardRecord,
          sessionId: string, isCurrent: () => boolean, scope: 'branch' | 'uncommitted' = 'branch') => {
          if (nativeChangesScreen().sessionId !== sessionId) return Promise.resolve('unavailable' as const);
          return sectionNativeChanges.open(record, [], () => isCurrent() &&
            dashboardStore.getSnapshot() === undefined && nativeChangesScreen().sessionId === sessionId,
            undefined, undefined, scope === 'uncommitted'
              ? { scope: 'uncommitted' }
              : { baseBranch: record.baseBranch, scope: 'branch' });
        },
        refreshContext: (workspaceId: string) => contextProjection.invalidate(workspaceId),
        openSession: (_workspaceId: string, sessionId: string) =>
          openWorktreeSession(ctx.uiWorkspace, sessions, sessionId as SessionId),
        expand: (sessionId: string, tab: 'overview' | 'git', workspaceId: string, worktreeId: string) => {
          const view = viewReader.peek?.(workspaceId);
          if (!view || !view.knownSessionIds?.includes(sessionId)) return false;
          const binding = view.bindings.find(item => item.sessionId === sessionId);
          if (worktreeId === 'main' ? binding !== undefined :
            binding?.status !== 'active' || binding.workspaceId !== workspaceId || binding.worktreeId !== worktreeId) return false;
          ctx.layout.selectPanel(null);
          switchViewMode('worktree');
          dashboardStore.set({ workspaceId, worktreeId, sessionId, initialTab: tab });
          return true;
        },
      }),
    }, WorktreeSessionSection),
  );
  slots.inject('conversation.session.panel.section.actions', () =>
    slots.register({
      name: 'conversation.session.panel.section.actions',
      key: 'clutch-dsh-worktree',
      locale: WORKTREE_NS,
      inject: () => ({ resources: sectionResources, panelPreference }),
    }, WorktreeSectionSource),
  );

  slots.inject('shell.overlay', () =>
    slots.register(
      {
        name: 'shell.overlay',
        id: 'clutch-dsh-worktree-navigation',
        children: { 'clutch.worktree.directoryFlow': { kind: 'single', scope: 'root' } },
        store: viewStore,
        locale: WORKTREE_NS,
        inject: (): WorktreeSurfaceInjected & {
          mountWorkspaceSidebar: typeof mountWorkspaceSidebar;
          cancelDirectoryFlow: typeof directoryFlow.cancel;
          sectionDialogs: Omit<WorktreeSectionDialogsProps, 't'>;
          hooks: { worktreeContext: typeof contextProjection.store; workspaceDirectoryFlow: typeof directoryFlow.store };
        } => ({
          mountWorkspaceSidebar,
          sectionDialogs: {
            dialogStore: sectionDialogStore,
            manager: sectionResources.manager,
            resources: sectionResources,
            refreshContext: (workspaceId: string) => contextProjection.invalidate(workspaceId),
            openSession: (_workspaceId: string, sessionId: string) =>
              openWorktreeSession(ctx.uiWorkspace, sessions, sessionId as SessionId),
          },
          available: true,
          dashboardLayout: ctx.layout,
          currentSessionDirectory: () => nativeChangesScreen(),
          openNativeChanges: (record, sessionIds, isCurrent, openSession, confirm, baseSelection) =>
            nativeChanges.open(record, sessionIds, isCurrent, openSession, confirm, baseSelection),
          openErrorSettings: () => openWorktreeErrorSettings(
            ctx.get('settingsNavigation') as { readonly open?: (target: { readonly section: string }) => void } | undefined,
          ),
          openResource: (address: string, options?: { line?: number }) => {
            const sidebar = sidebarRightController(ctx);
            if (sidebar && typeof sidebar.openResource === 'function') {
              sidebar.openResource(
                address,
                options?.line !== undefined ? { params: { line: options.line } } : undefined,
              );
              return true;
            }
            return false;
          },
          closeRightSidebar: () => {
            const sidebar = sidebarRightController(ctx);
            if (sidebar?.isExpanded?.() === true) sidebar.toggleExpanded?.();
          },
          openRightSidebar: () => {
            const sidebar = sidebarRightController(ctx);
            if (sidebar?.isExpanded?.() === false) sidebar.toggleExpanded?.();
          },
          isRightSidebarExpanded: () => {
            const sidebar = sidebarRightController(ctx);
            return sidebar?.isExpanded?.() === true;
          },
          expandState,
          sessionOrder,
          dashboardStore,
          hooks: { worktreeContext: contextProjection.store, workspaceDirectoryFlow: directoryFlow.store },
          cancelDirectoryFlow: directoryFlow.cancel,
          manager,
          viewReader,
          subscribeToolChanges: toolChanges.subscribe,
          createWorkspace: directoryFlow.request,
          createSessionForWorktree: (input, beforeOpen) => worktreeSessionConnector.create(input, beforeOpen),
          invalidateWorktreeContext: (workspaceId?: string, options?: { readonly alreadyInvalidated?: boolean }) =>
            contextProjection.invalidate(workspaceId, options),
          createMainSession: (workspaceId: string) => localSessionConnector.create(workspaceId),
          renameWorkspace: async (workspaceId: string, title: string) => {
            await ctx.workspaces.rename(
              workspaceId as Parameters<typeof ctx.workspaces.rename>[0],
              title,
            );
          },
          deleteWorkspace: async (workspaceId: string) => {
            await ctx.workspaces.delete(workspaceId as Parameters<typeof ctx.workspaces.delete>[0]);
          },
          insertWorkspaceBefore: async (workspaceId: string, beforeWorkspaceId?: string) => {
            await ctx.workspaces.insertBefore(
              workspaceId as Parameters<typeof ctx.workspaces.insertBefore>[0],
              beforeWorkspaceId as Parameters<typeof ctx.workspaces.insertBefore>[1],
            );
          },
          insertSessionBefore: async (
            workspaceId: string,
            sessionId: string,
            beforeSessionId?: string,
          ) => {
            await ctx.workspaces.insertSessionBefore(
              workspaceId as Parameters<typeof ctx.workspaces.insertSessionBefore>[0],
              sessionId as Parameters<typeof ctx.workspaces.insertSessionBefore>[1],
              beforeSessionId as Parameters<typeof ctx.workspaces.insertSessionBefore>[2],
            );
          },
          insertWorktreeBefore: (
            workspaceId: string,
            worktreeId: string,
            beforeWorktreeId?: string,
          ) =>
            manager.insertWorktreeBefore({
              workspaceId,
              worktreeId,
              beforeWorktreeId,
            }),
          renameSession: (sessionId: string, title: string) =>
            renameWorktreeSession(sessions, sessionId as SessionId, title),
          forkSession: (sessionId: string) => {
            if (forkableSessions.fork === undefined) return;
            void sessions.fork({
              sessionId: sessionId as SessionId,
              increaseTitle: true,
            })
              .then((childId) => {
                openWorktreeSession(ctx.uiWorkspace, sessions, childId);
              })
              .catch(() => {
                // Fork failure leaves the current Session and Worktree projection unchanged.
              });
          },
          archiveSession: (sessionId: string) =>
            ctx.workspaces.archiveSession(
              sessionId as Parameters<typeof ctx.workspaces.archiveSession>[0],
            ),
          ensureSessionWorkspace,
          syncSessionWorkspaces,
          syncWorkspaceSessions,
          forkRecovery: forkCoordinator?.recovery,
          retryForkSession: forkCoordinator === undefined
            ? undefined
            : async (key: string) => {
                await forkCoordinator.retry(key);
              },
          openSession: (sessionId: string) =>
            openWorktreeSession(ctx.uiWorkspace, sessions, sessionId as SessionId),
          onWorktreeForgotten: (input: ForgottenWorktree) => {
            forkCoordinator?.forgetWorktree(input);
            for (const sessionId of input.sessionIds) {
              virtualWorkspaceMembership.removeSession(sessionId);
            }
          },
        }),
      },
      WorktreeOverlay,
    ),
  );

  if (typeof ctx.inject === 'function') {
    ctx.inject(['sessionLogDownload'], (innerCtx) => {
      const sessionLogDownload = innerCtx.get('sessionLogDownload') as {
        registerMoreItem(input: {
          id: string;
          label: () => string;
          icon: ReturnType<typeof createElement>;
          order: number;
          onSelect: (sessionId: string) => void;
        }): () => void;
      } | undefined;
      if (typeof sessionLogDownload?.registerMoreItem !== 'function') return;
      innerCtx.effect(() => {
        return sessionLogDownload.registerMoreItem({
          id: 'clutch-dsh-worktree-dashboard',
          label: () =>
            innerCtx.locale.getLocale().active === 'zh'
              ? '前往 Dashboard'
              : 'Go to Dashboard',
          icon: createElement(IconDashboard, { size: 16 }),
          order: -1,
          onSelect: openDashboardForSession,
        });
      }, 'clutch-dsh-worktree: session header more item');
    });
  }
}
