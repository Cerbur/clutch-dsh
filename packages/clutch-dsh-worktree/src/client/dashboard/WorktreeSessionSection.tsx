import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type RefObject } from 'react';
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store';
import type { DashboardRecord, DashboardSelection } from './dashboard-selection.js';
import { Tooltip } from '@deepseek-ai/dsh-client-ui-primitives';
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots';
import type { SessionPanelSectionOwnerProps } from '@deepseek-ai/dsh-client-ui-session-panel/client';
import type { WorktreeRecord } from '../../contract/index.js';
import type { WorktreeViewReader } from '../view/worktree-view-read.js';
import { toWorktreeViewError } from '../view/worktree-view-errors.js';
import { resolveWorktreeSessionContext } from '../context/worktree-context.js';
import { worktreeNotifications } from '../surface/notification-center.js';
import type { WorktreeTranslate } from '../surface/types.js';
import type { WORKTREE_NS } from '../locales.js';
import { PluginAttribution } from '../PluginAttribution.js';
import {
  IconBranchOutline16, IconChevronsUpDownOutline16, IconCompareSplitOutline16,
  IconEditOutline16, IconFilesDiffOutline16, IconLoadingOutline16, IconRefreshOutline16,
} from '../dsh-icons.js';
import { useWorktreeGitOverview, WorktreeGitOverviewValue } from './git/WorktreeGitOverview.js';
import { selectPopoverTarget, type PopoverTarget } from './popover-target.js';
import { WorktreeBaselineEditor, useWorktreeBaselineSync } from './WorktreeDashboard.js';
import type { NativeChangesResult } from './git/native-changes-navigation.js';
import type { NativeForgeScope } from './git/native-forge-base.js';
import type { SessionPanelResources } from './session-panel-resources.js';
import { observeSessionSection } from './session-section-lifecycle.js';
import type { SessionPanelPreference } from './session-panel-preference.js';
import styles from './worktree-session-section.css';

export interface WorktreeSectionDialog {
  readonly kind: 'baseline' | 'sync';
  readonly record: WorktreeRecord;
  readonly token: number;
}

export interface WorktreeSessionSectionServices {
  readonly panelPreference?: SessionPanelPreference;
  readonly dashboardStore: SnapshotStore<DashboardSelection | undefined>;
  readonly dialogStore?: Pick<SnapshotStore<WorktreeSectionDialog | undefined>, 'getSnapshot' | 'subscribe'>;
  readonly manager: SessionPanelResources['manager'];
  readonly resources: SessionPanelResources;
  readonly viewReader: WorktreeViewReader;
  readonly refreshContext: (workspaceId: string) => Promise<void>;
  readonly openSession: (workspaceId: string, sessionId: string) => void;
  readonly openBaselineEditor: (record: WorktreeRecord) => void;
  readonly openBaselineSync: (record: WorktreeRecord) => void;
  readonly openNativeChanges?: (record: DashboardRecord, sessionId: string,
    isCurrent: () => boolean, scope?: NativeForgeScope) => Promise<NativeChangesResult>;
  readonly expand: (sessionId: string, tab: 'overview' | 'git', workspaceId: string, worktreeId: string) => boolean | void;
}
export type WorktreeSessionSectionProps = PropsRuntime<'conversation.session.panel.section'> &
  SessionPanelSectionOwnerProps & PropsLocale<typeof WORKTREE_NS> & WorktreeSessionSectionServices;

export interface WorktreeSectionDialogsProps {
  readonly dialogStore: SnapshotStore<WorktreeSectionDialog | undefined>;
  readonly manager: SessionPanelResources['manager'];
  readonly resources: SessionPanelResources;
  readonly refreshContext: (workspaceId: string) => Promise<void>;
  readonly openSession: (workspaceId: string, sessionId: string) => void;
  readonly t: WorktreeTranslate;
}

function isLocalAbort(cause: unknown, signal: AbortSignal | undefined): boolean {
  if (!signal?.aborted) return false;
  if (cause === signal.reason) return true;
  return typeof cause === 'object' && cause !== null &&
    (cause as { readonly name?: unknown }).name === 'AbortError';
}

const emptyDialogStore: Pick<SnapshotStore<WorktreeSectionDialog | undefined>, 'getSnapshot' | 'subscribe'> = {
  getSnapshot: () => undefined,
  subscribe: () => () => {},
};
const noopSubscribe = () => () => {};

/** Identity belongs to this slot's Session, including secondary Chat views. */
export function WorktreeSessionSection(props: WorktreeSessionSectionProps) {
  const visible = useSyncExternalStore(props.panelPreference?.subscribe ?? noopSubscribe,
    props.panelPreference?.getSnapshot ?? (() => true));
  return visible ? <VisibleSessionSection {...props} /> : null;
}

function VisibleSessionSection(props: WorktreeSessionSectionProps) {
  const workspaces = props.useWorkspaces(snapshot => snapshot);
  const isPending = workspaces.phase !== undefined && workspaces.phase !== 'ready';
  const selected = workspaces.items.find(item => item.sessionIds.includes(props.sessionId));
  const retained = useRef<{ sessionId: string; workspace: typeof selected }>();
  if (selected || !isPending) retained.current = { sessionId: String(props.sessionId), workspace: selected };
  const workspace = selected ?? (isPending && retained.current?.sessionId === String(props.sessionId)
    ? retained.current?.workspace : undefined);
  const workspacesPending = workspace === undefined && isPending;
  const dashboard = useSyncExternalStore(props.dashboardStore.subscribe, props.dashboardStore.getSnapshot);
  const root = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState(false);
  useLayoutEffect(() => {
    if (root.current) return observeSessionSection(root.current, setActive);
  }, []);
  return <div ref={root} className={styles.sectionRoot} data-worktree-session-section data-presentation={props.presentation}>
    <SectionContent key={JSON.stringify([props.sessionId, workspace?.workspaceId])} {...props}
      rootRef={root} workspaceId={workspace?.workspaceId} workspacesPending={workspacesPending}
      active={active && dashboard === undefined} />
  </div>;
}

export type WorktreeSectionSourceProps =
  Partial<Pick<PropsRuntime<'conversation.session.panel.section.actions'>, 'sessionId'>> &
  PropsLocale<typeof WORKTREE_NS> & {
    readonly resources?: SessionPanelResources;
    readonly panelPreference?: SessionPanelPreference;
  };

/** Section header actions: Refresh beside the Worktree title, attribution badge on the trailing edge. */
export function WorktreeSectionSource(props: WorktreeSectionSourceProps) {
  const visible = useSyncExternalStore(props.panelPreference?.subscribe ?? noopSubscribe,
    props.panelPreference?.getSnapshot ?? (() => true));
  return visible ? <VisibleSectionSource {...props} /> : null;
}

function VisibleSectionSource({ sessionId, resources, t }: WorktreeSectionSourceProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [sectionEl, setSectionEl] = useState<Element | null | undefined>(undefined);
  useLayoutEffect(() => {
    setSectionEl(hostRef.current?.closest('[data-session-panel-section]') ?? null);
  }, []);
  const refreshState = useSyncExternalStore(
    resources ? resources.subscribeHeaderState : noopSubscribe,
    () => resources && sectionEl !== undefined && sessionId !== undefined
      ? resources.getHeaderState(sectionEl, String(sessionId))
      : undefined,
  );
  return <div ref={hostRef} className={styles.sectionHeaderActions}>
    {refreshState?.visible && (
      <Tooltip label={refreshState.failure ? t('popover.failed') : t('popover.refresh')} portal side="bottom" delayMs={500}
        disabled={refreshState.disabled}>
        <button
          type="button"
          className={`${styles.sectionHeaderRefresh} ${styles.popoverIconButton}`}
          disabled={refreshState.disabled}
          aria-busy={refreshState.busy}
          data-popover-refresh=""
          aria-label={refreshState.failure ? t('popover.failed') : t('popover.refresh')}
          title={refreshState.failure ? t('popover.failed') : t('popover.refresh')}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => { event.stopPropagation(); refreshState.refresh(); }}
        >
          {refreshState.busy ? <IconLoadingOutline16 size={14} /> : <IconRefreshOutline16 size={14} />}
        </button>
      </Tooltip>
    )}
    <span className={styles.sectionAttribution}><PluginAttribution t={t} /></span>
  </div>;
}

/** Root-hosted dialogs so overlay pointer-outside dismissal never unmounts an open modal. */
export function WorktreeSectionDialogs({
  dialogStore, manager, resources, refreshContext, openSession, t,
}: WorktreeSectionDialogsProps) {
  const dialog = useSyncExternalStore(dialogStore.subscribe, dialogStore.getSnapshot);
  if (!dialog) return null;
  const dismiss = () => {
    if (dialogStore.getSnapshot()?.token === dialog.token) dialogStore.set(undefined);
  };
  if (dialog.kind === 'baseline') {
    const { record } = dialog;
    return <WorktreeBaselineEditor
      key={dialog.token}
      dialogOnly
      value={record.baseBranch}
      branches={[]}
      loading={false}
      currentBranch={record.currentBranch === null ? undefined : record.currentBranch ?? record.branch}
      disabled={false}
      t={t}
      context={record.branch}
      onDismiss={dismiss}
      onLoad={() => manager.listBranches({ workspaceId: record.workspaceId })}
      onFetch={manager.fetchRemoteBranches ? () => manager.fetchRemoteBranches!({ workspaceId: record.workspaceId }) : undefined}
      onSave={async (baseBranch, expectedBaseBranch) => {
        const saved = await manager.updateWorktreeBaseBranch({
          workspaceId: record.workspaceId,
          worktreeId: record.worktreeId,
          baseBranch,
          expectedBaseBranch,
        });
        resources.refresh(record.workspaceId);
        await refreshContext(record.workspaceId);
        return saved;
      }}
    />;
  }
  return <SectionSyncDialog
    key={dialog.token}
    record={dialog.record}
    manager={manager}
    refreshContext={refreshContext}
    openSession={openSession}
    onDismiss={dismiss}
    t={t}
  />;
}

function SectionSyncDialog({ record, manager, refreshContext, openSession, onDismiss, t }: {
  readonly record: WorktreeRecord;
  readonly manager: SessionPanelResources['manager'];
  readonly refreshContext: (workspaceId: string) => Promise<void>;
  readonly openSession: (workspaceId: string, sessionId: string) => void;
  readonly onDismiss: () => void;
  readonly t: WorktreeTranslate;
}) {
  const unavailable = !record.baseBranch || !manager.syncWorktreeBaseline ||
    record.status !== 'active' || (record.health !== undefined && record.health !== 'ready');
  const { syncDialog } = useWorktreeBaselineSync({
    record,
    displayedBaseline: record.baseBranch,
    manager,
    t,
    disabled: unavailable,
    initialOpen: true,
    onDismiss,
    onOpenSession: (sessionId) => openSession(record.workspaceId, sessionId),
    onSyncBaseline: async (strategy, baseBranch, requestId) => {
      try {
        return await manager.syncWorktreeBaseline!({
          workspaceId: record.workspaceId, worktreeId: record.worktreeId, strategy, baseBranch, requestId,
        });
      } finally {
        // Refresh only this Workspace; a failed recovery read must not turn an
        // already-dispatched task into a retryable dispatch error.
        void refreshContext(record.workspaceId).catch(() => {});
      }
    },
  });
  return syncDialog;
}

function SectionContent(props: WorktreeSessionSectionProps & {
  rootRef: RefObject<HTMLDivElement>; active: boolean; workspaceId?: string; workspacesPending: boolean;
}) {
  const { manager, viewReader, workspaceId, sessionId, t } = props;
  const dialogStore = props.dialogStore ?? emptyDialogStore;
  const openDialog = useSyncExternalStore(dialogStore.subscribe, dialogStore.getSnapshot);
  const [target, setTarget] = useState<PopoverTarget>({ kind: 'loading' });
  const [mainConfirmed, setMainConfirmed] = useState(false);
  const [mainCheckoutPath, setMainCheckoutPath] = useState<string>();
  const [refreshing, setRefreshing] = useState(props.active);
  const [revision, setRevision] = useState(0);
  const [readFailed, setReadFailed] = useState(false);
  const [prevActive, setPrevActive] = useState(props.active);
  if (props.active !== prevActive) {
    setPrevActive(props.active);
    if (props.active) {
      setRefreshing(true);
      setReadFailed(false);
    } else {
      setRefreshing(false);
    }
  }
  const alive = useRef(false);
  const generation = useRef(0);
  const revisionRef = useRef(0);
  const refreshBusy = useRef(props.active);
  const refreshLifetime = useRef<AbortController | undefined>(undefined);
  // undefined = no queued refresh; false = reuse central invalidation; true = invalidate.
  const refreshQueued = useRef<boolean | undefined>(undefined);
  const manualRefresh = useRef(false);
  const manualRevision = useRef<number | undefined>(undefined);
  const requestRefresh = (invalidate = true) => {
    if (!alive.current) return;
    if (refreshBusy.current) refreshQueued.current = (refreshQueued.current ?? false) || invalidate;
    else void refresh(invalidate);
  };
  const refresh = async (invalidate = false) => {
    if (!alive.current) return;
    if (!workspaceId) {
      if (props.workspacesPending) { setTarget({ kind: 'loading' }); setRefreshing(true); return; }
      setTarget({ kind: 'unbound' }); setRefreshing(false); return;
    }
    const lifetime = refreshLifetime.current;
    const ticket = ++generation.current;
    const isManual = manualRefresh.current;
    const origin = isManual ? undefined : 'cached-refresh';
    refreshBusy.current = true;
    setRefreshing(true);
    setReadFailed(false);
    if (invalidate) viewReader.invalidate(workspaceId);
    try {
      const view = await viewReader.read(workspaceId, { current: true, signal: lifetime?.signal });
      if (alive.current && ticket === generation.current) {
        // The current-generation reader already followed invalidations received during this read.
        if (refreshQueued.current === false) refreshQueued.current = undefined;
        const context = resolveWorktreeSessionContext({ currentSessionId: String(sessionId),
          currentWorkspaceId: workspaceId, workspaces: [{ workspaceId, sessionIds: view.knownSessionIds ?? [] }],
          branches: view.branches, checkout: view.checkout, worktrees: view.worktrees, bindings: view.bindings });
        setMainConfirmed(context.kind === 'main');
        setMainCheckoutPath(view.checkout?.workspacePath ?? view.checkout?.gitRootPath);
        setTarget(selectPopoverTarget(view, String(sessionId), context.kind === 'main'));
        const nextRevision = revisionRef.current + 1;
        revisionRef.current = nextRevision;
        manualRevision.current = isManual ? nextRevision : undefined;
        setRevision(nextRevision);
      }
    } catch (cause) {
      if (!isLocalAbort(cause, lifetime?.signal)) {
        worktreeNotifications.reportError(toWorktreeViewError(cause), { context: workspaceId,
          origin: alive.current && ticket === generation.current ? origin : 'retired' });
      }
      if (alive.current && ticket === generation.current) {
        setReadFailed(true);
        setTarget((previous) => previous.kind === 'worktree' || previous.kind === 'main' ? previous : { kind: 'failed' });
      }
    } finally {
      if (alive.current && ticket === generation.current) setRefreshing(false);
    }
  };
  useEffect(() => {
    if (!props.active) {
      refreshBusy.current = false;
      manualRefresh.current = false;
      manualRevision.current = undefined;
      return;
    }
    const lifetime = new AbortController();
    refreshLifetime.current = lifetime;
    alive.current = true;
    const unsubscribe = props.resources.observeWorkspace(workspaceId, (poll) => {
      if (!poll || !refreshBusy.current) requestRefresh(false);
    }, () => refreshBusy.current);
    void refresh(false);
    return () => {
      alive.current = false;
      lifetime.abort();
      refreshBusy.current = false;
      refreshQueued.current = undefined;
      manualRefresh.current = false;
      manualRevision.current = undefined;
      generation.current++;
      unsubscribe();
    };
  }, [props.active, props.workspacesPending, manager, viewReader, workspaceId, sessionId, props.resources]);
  const expand = (tab: 'overview' | 'git') => {
    if (!workspaceId || (target.kind !== 'worktree' && target.kind !== 'main')) return;
    if (props.expand(String(sessionId), tab, workspaceId, target.kind === 'worktree' ? target.record.worktreeId : 'main') !== false) {
      props.dismissOverlay();
    }
  };
  const record = target.kind === 'worktree' ? target.record : undefined;
  const [openingDiff, setOpeningDiff] = useState(false);
  const diffPending = useRef(false);
  const openDiff = async (scope: NativeForgeScope) => {
    if (diffPending.current) return;
    const diffTarget: DashboardRecord | undefined = scope === 'uncommitted'
      ? (record ?? (target.kind === 'main' && workspaceId && mainCheckoutPath
          ? { workspaceId, worktreeId: 'main', absolutePath: mainCheckoutPath, branch: '', status: 'active', instructions: '' }
          : undefined))
      : record;
    if (!diffTarget || !props.openNativeChanges) { expand('git'); return; }
    const lifetime = refreshLifetime.current;
    const isCurrent = () => alive.current && lifetime !== undefined && !lifetime.signal.aborted;
    diffPending.current = true;
    setOpeningDiff(true);
    try {
      const result = await props.openNativeChanges(diffTarget, String(sessionId), isCurrent, scope);
      if (isCurrent() && result === 'opened') props.dismissOverlay();
      if (isCurrent() && result !== 'opened' && result !== 'stale' && result !== 'session-switching') expand('git');
    } catch (cause) {
      worktreeNotifications.reportError(toWorktreeViewError(cause), { context: workspaceId,
        origin: isCurrent() ? undefined : 'retired' });
      if (isCurrent()) expand('git');
    } finally {
      diffPending.current = false;
      setOpeningDiff(false);
    }
  };
  const watchedWorktreeId = record?.worktreeId ?? (target.kind === 'main' ? 'main' : undefined);
  useEffect(() => {
    if (!props.active || !workspaceId || !watchedWorktreeId || !manager.startGitWatch ||
        !manager.watchGitChanges || !manager.stopGitWatch) return;
    return props.resources.observeGit({ workspaceId, worktreeId: watchedWorktreeId });
  }, [props.active, manager, workspaceId, watchedWorktreeId, props.resources]);
  const gitOverviewEnabled = props.active && !refreshing && !readFailed && (record !== undefined || target.kind === 'main');
  const state = useWorktreeGitOverview({
    enabled: gitOverviewEnabled,
    manager: record || target.kind === 'main' ? manager : undefined,
    workspaceId: workspaceId ?? '', worktreeId: record?.worktreeId ?? 'main',
    defaultBaselineBranch: record?.baseBranch,
    currentBranch: record?.currentBranch === undefined ? record?.branch : record.currentBranch ?? undefined,
    capturedBaseline: record?.baseCommit !== undefined, refreshKey: revision,
    workingTreeOnly: mainConfirmed,
    onError: (cause, retired) => worktreeNotifications.reportError(toWorktreeViewError(cause), {
      context: workspaceId,
      origin: retired ? 'retired' : manualRevision.current === revisionRef.current ? undefined : 'cached-refresh',
    }),
  });
  const busy = props.active && (refreshing || (gitOverviewEnabled && (state.status === 'loading' ||
    (state.status === 'ready' && state.refreshing === true))));
  useLayoutEffect(() => {
    refreshBusy.current = busy;
    if (!busy) {
      manualRefresh.current = false;
      manualRevision.current = undefined;
    }
    if (props.active && !busy && refreshQueued.current !== undefined && alive.current) {
      const invalidate = refreshQueued.current;
      refreshQueued.current = undefined;
      void refresh(invalidate);
    }
  });
  const branch = record?.currentHead?.name ?? (record?.currentBranch === null
    ? t('dashboard.detached') : record?.currentBranch ?? record?.branch);
  const baseline = record?.baseBranch?.replace(/^refs\/(heads|remotes)\//u, '') ?? record?.baseCommit?.slice(0, 8) ?? '—';
  const failure = readFailed || state.status === 'error';
  const noComparison = record !== undefined &&
    (state.status === 'unavailable' || (state.status === 'ready' && state.history.unavailableReason !== undefined));
  const notice = failure ? t('popover.failed')
    : target.kind !== 'worktree' && target.kind !== 'main' && target.kind !== 'loading'
      ? t(`popover.${target.kind}`)
      : noComparison ? t('popover.noComparison') : undefined;
  const skeleton = (className = styles.popoverValuePlaceholder) =>
    <span className={className} aria-hidden="true" data-popover-placeholder />;
  const baselineEditDisabled = !props.active || busy || !record || record.status !== 'active' ||
    (record.health !== undefined && record.health !== 'ready');
  const baselineEditOpen = openDialog?.kind === 'baseline' && record !== undefined &&
    openDialog.record.workspaceId === record.workspaceId && openDialog.record.worktreeId === record.worktreeId;
  const syncUnavailable = !props.active || busy || failure || !record || !record.baseBranch ||
    !manager.syncWorktreeBaseline || record.status !== 'active' ||
    (record.health !== undefined && record.health !== 'ready') ||
    state.status !== 'ready' || state.history.unavailableReason !== undefined;
  const refreshActionRef = useRef<() => void>(() => {});
  refreshActionRef.current = () => {
    if (!workspaceId) return;
    manualRefresh.current = true;
    props.resources.refresh(workspaceId);
  };
  const triggerManualRefresh = useRef(() => { refreshActionRef.current(); }).current;
  const headerRefreshVisible = props.active && (workspaceId !== undefined || busy);
  const headerRefreshDisabled = !props.active || !workspaceId || busy;
  useLayoutEffect(() => {
    const key = props.rootRef.current?.closest('[data-session-panel-section]') ?? String(sessionId);
    props.resources.publishHeaderState(key, {
      visible: headerRefreshVisible,
      disabled: headerRefreshDisabled,
      busy,
      failure,
      refresh: triggerManualRefresh,
    });
  }, [props.resources, props.rootRef, sessionId, headerRefreshVisible, headerRefreshDisabled, busy, failure, triggerManualRefresh]);
  useLayoutEffect(() => {
    const key = props.rootRef.current?.closest('[data-session-panel-section]') ?? String(sessionId);
    return () => props.resources.publishHeaderState(key, undefined);
  }, [props.resources, props.rootRef, sessionId]);
  const metricIcon = (metric: 'workingTree' | 'aheadBehind' | 'committed') => {
    if (metric === 'aheadBehind') return <IconChevronsUpDownOutline16 size={16} />;
    if (metric === 'committed') return <IconCompareSplitOutline16 size={16} />;
    return <IconFilesDiffOutline16 size={16} />;
  };
  const metricRow = (metric: 'workingTree' | 'aheadBehind' | 'committed') => {
    const content = <>
      <span data-row-part="icon" aria-hidden="true">{metricIcon(metric)}</span>
      <span data-row-part="content">{t(metric === 'committed' ? 'dashboard.committedChanges' : `dashboard.${metric}`)}</span>
    </>;
    const value = <span className={styles.popoverValue} data-row-part="trailing">
      {(record || target.kind === 'main') && state.status === 'ready' ? <WorktreeGitOverviewValue state={state} metric={metric} t={t} />
        : busy ? skeleton() : <span title={notice}>—</span>}
    </span>;
    if (metric === 'aheadBehind') {
      return <div data-session-panel-row><button type="button" data-row-part="body" data-popover-metric="aheadBehind"
        disabled={syncUnavailable} title={t('dashboard.action.sync')} aria-haspopup="dialog"
        onClick={() => { if (!record) return; props.openBaselineSync(record); props.dismissOverlay(); }}>
        {content}
      </button>{value}</div>;
    }
    const diffScope: NativeForgeScope = metric === 'committed' ? 'branch' : 'uncommitted';
    return <div data-session-panel-row><button type="button" data-row-part="body" data-popover-metric={metric}
      onClick={() => void openDiff(diffScope)}
      disabled={!props.active || (!record && target.kind !== 'main') || openingDiff}
      title={t(metric === 'committed' ? 'dashboard.committedChanges' : 'dashboard.workingTree')}>
      {content}
    </button>{value}</div>;
  };
  const showWorktreeRows = !mainConfirmed && (record !== undefined || busy);
  const showLocalRows = mainConfirmed && target.kind === 'main';
  const comparisonLabel = branch ? `${branch} → ${baseline} · ${t('dashboard.open')}` : t('dashboard.open');
  return <div data-worktree-summary={record?.worktreeId} aria-busy={busy}>
    {showWorktreeRows && <>
      <div data-session-panel-row className={styles.popoverComparison} title={notice}>
        <button type="button" data-row-part="body" data-worktree-open-dashboard=""
          onClick={() => expand('overview')} disabled={!props.active || !record} aria-label={comparisonLabel}>
          <span data-row-part="icon" aria-hidden="true"><IconBranchOutline16 size={16} /></span>
          {branch ? <span className={styles.popoverComparisonNames}>
            <Tooltip label={branch} onlyWhenClipped portal side="bottom" maxWidth={360} delayMs={400}>
              <span className={styles.popoverBranchName}>{branch}</span>
            </Tooltip>
            <span className={styles.popoverComparisonArrow} aria-hidden="true">→</span>
            <Tooltip label={baseline} onlyWhenClipped portal side="bottom" maxWidth={360} delayMs={400}>
              <span className={styles.popoverBaselineName}>{baseline}</span>
            </Tooltip>
          </span>
            : busy ? skeleton(styles.popoverTitlePlaceholder) : <span data-row-part="content">—</span>}
        </button>
        {record && <span data-row-part="trailing" className={styles.sectionRowActions}>
          <Tooltip label={t('dashboard.editBase')} portal side="bottom" delayMs={500} disabled={baselineEditDisabled}>
            <button type="button" className={styles.sectionActionButton} data-dashboard-baseline-edit
              aria-label={t('dashboard.editBase')} title={t('dashboard.editBase')}
              aria-haspopup="dialog" aria-expanded={baselineEditOpen}
              disabled={baselineEditDisabled}
              onClick={() => { props.openBaselineEditor(record); props.dismissOverlay(); }}>
              <IconEditOutline16 size={14} />
            </button>
          </Tooltip>
        </span>}
      </div>
      {metricRow('aheadBehind')}
      {metricRow('committed')}
      {metricRow('workingTree')}
    </>}
    {showLocalRows && metricRow('workingTree')}
    {notice && <div role="status" className={styles.sectionNotice}>{notice}</div>}
  </div>;
}
