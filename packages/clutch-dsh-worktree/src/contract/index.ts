import type { WorktreeBaselineSyncRequest, WorktreeSessionDispatchResult } from './baseline-sync.js';
import type { WorktreeSessionState } from './session-flow.js';
export type { WorktreeSessionState } from './session-flow.js';
export type { WorktreeBaselineSyncRequest, WorktreeSessionDispatchResult, WorktreeSyncStrategy, WorktreeBaselineSyncManager } from './baseline-sync.js';

/**
 * 插件的稳定、浏览器安全契约层；这里只定义领域值与服务形状，不依赖 Git、sidecar 或 Node runtime。
 * Stable, browser-safe contract layer for the plugin; it defines domain values and service shapes without Git, sidecar, or Node runtime dependencies.
 *
 * @packageDocumentation
 */

/**
 * 跨 Host/浏览器边界保持稳定的领域错误码；新增、删除或重命名成员都属于公开契约变更。
 * Stable domain error codes shared across the Host/browser boundary; adding, removing, or renaming a member is a public contract change.
 */
export const WORKTREE_ERROR_CODES = Object.freeze([
  'WORKSPACE_NOT_FOUND',
  'WORKSPACE_ROOT_MISSING',
  'WORKSPACE_NOT_GIT_REPOSITORY',
  'GIT_NOT_INSTALLED',
  'WORKTREE_REQUIRES_INITIAL_COMMIT',
  'WORKTREE_BRANCH_CONFLICT',
  'WORKTREE_NOT_FOUND',
  'WORKTREE_ORDER_INVALID',
  'WORKTREE_REMOVED',
  'WORKTREE_IMPORT_INVALID',
  'WORKTREE_ALREADY_MANAGED',
  'SESSION_NOT_FOUND',
  'SESSION_CWD_MISMATCH',
  'SESSION_ALREADY_BOUND',
  'SIDECAR_UNAVAILABLE',
  'SIDECAR_CORRUPT',
  'SIDECAR_SYNC_REQUIRED',
  'GIT_OPERATION_FAILED',
  'WORKTREE_MUTATION_BUSY',
  'WORKTREE_STATE_CONFLICT',
  'WORKTREE_RECOVERY_REQUIRED',
  'WORKTREE_IDENTITY_CHANGED',
  'WORKTREE_SESSION_BUSY',
  'WORKTREE_ACTIVITY_UNAVAILABLE',
  'WORKTREE_FORGE_UNAVAILABLE',
  'WORKTREE_PATH_INVALID',
] as const);

export type WorktreeErrorCode = (typeof WORKTREE_ERROR_CODES)[number];

export type WorkspaceId = string;
export type WorktreeId = string;
export type SessionId = string;

/**
 * Worktree 的持久化生命周期；`removed` 记录会保留，供 detached 关系与修复流程使用。
 * Persisted Worktree lifecycle; `removed` records remain available to detached relations and repair flows.
 */
export type WorktreeStatus = 'active' | 'removed';

export type WorktreeSource = 'plugin' | 'external';

/** Branch-selected comparison boundary and read-only Git projections used by the Dashboard. */
export interface WorktreeGitBaseline {
  /** The selected branch tip (or captured/derived baseline identity); tree diffs may use its merge base. */
  readonly commit: string;
  /** The local or fetched remote branch selected as the baseline, when the projection was branch-selected. */
  readonly ref?: string;
  /** Branch selection is the UI source; captured/derived values remain for legacy API compatibility. */
  readonly source: 'captured' | 'derived' | 'branch';
}

/** Stable synthetic commit id used for the current uncommitted working tree entry. */
export const WORKTREE_GIT_WORKING_TREE = 'working-tree' as const;

/** Stable synthetic id used by the Dashboard's baseline-wide summary view. */
export const WORKTREE_GIT_SUMMARY = 'summary' as const;

/**
 * Git object-name guard shared by the Contract, Provider, Manage and Client
 * seams so commit-SHA validation cannot drift between layers. SHA-1 and SHA-256
 * repository formats are both accepted.
 */
export const WORKTREE_GIT_COMMIT_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu;

/** True when the value is a full-length Git commit SHA. */
export function isWorktreeGitCommit(value: unknown): value is string {
  return typeof value === 'string' && WORKTREE_GIT_COMMIT_PATTERN.test(value);
}

export type WorktreeGitCommitKind = 'commit' | 'working-tree';

/**
 * Read-only aggregate diff scopes. `summary` is the net baseline-to-HEAD tree
 * diff and can optionally include the live working tree; `commits` is the exact
 * union of the selected first-parent commit deltas.
 */
export type WorktreeGitDiffSelection =
  | {
      readonly kind: 'summary';
      /** Include staged, unstaged, and untracked files in the net summary. */
      readonly includeWorkingTree?: boolean;
    }
  | { readonly kind: 'commits'; readonly commits: readonly string[] };

export type WorktreeGitDiffRequest =
  | { readonly commit: string }
  | { readonly selection: WorktreeGitDiffSelection };

export interface WorktreeGitRequestContext {
  readonly workspaceId: WorkspaceId;
  readonly worktreeId: WorktreeId;
  /** Optional local or fetched remote branch selected as the comparison baseline. */
  readonly baseBranch?: string;
}

export interface WorktreeGitHistoryRequest extends WorktreeGitRequestContext {
  readonly offset?: number;
  /** Subsequent pages must still belong to this comparison projection. */
  readonly expectedHeadCommit?: string;
  readonly expectedBaselineCommit?: string;
}

export type WorktreeGitCommitFilesRequest = WorktreeGitRequestContext & WorktreeGitDiffRequest;
export type WorktreeGitFileDiffRequest = WorktreeGitRequestContext & WorktreeGitDiffRequest & {
  /** Canonical Workspace-relative path returned by listWorktreeCommitFiles; ../ may name other checkout files. */
  readonly path: string;
};

export interface WorktreeGitCommit {
  /** A Git SHA for commits, or WORKTREE_GIT_WORKING_TREE for the live working tree entry. */
  readonly sha: string;
  readonly kind?: WorktreeGitCommitKind;
  readonly parents: readonly string[];
  readonly subject: string;
  readonly authorName: string;
  readonly authorEmail?: string;
  readonly authoredAt: string;
}

export interface WorktreeGitHistory {
  /** Offset of the next 50-commit page; absent at the end of history. */
  readonly nextOffset?: number;
  readonly headCommit?: string;
  readonly baseline?: WorktreeGitBaseline;
  /** Number of commits reachable only from the Worktree HEAD. */
  readonly ahead?: number;
  /** Number of commits reachable only from the selected baseline. */
  readonly behind?: number;
  readonly commits: readonly WorktreeGitCommit[];
  readonly truncated: boolean;
  readonly unavailableReason?: 'baseline-unselected' | 'baseline-unknown' | 'main';
}

export type WorktreeGitFileStatus =
  | 'added'
  | 'modified'
  | 'deleted'
  | 'renamed'
  | 'copied'
  | 'type-changed';

export interface WorktreeGitChangedFile {
  /** Relative to this Worktree's Workspace directory, not the Git checkout root. */
  readonly path: string;
  /** Previous name in the same Workspace coordinates, including cross-directory renames. */
  readonly oldPath?: string;
  readonly status: WorktreeGitFileStatus;
  /** Added text lines; omitted when Git reports a binary file. */
  readonly additions?: number;
  /** Deleted text lines; omitted when Git reports a binary file. */
  readonly deletions?: number;
  /** Selected commit contributors for an aggregate commit view. */
  readonly commits?: readonly string[];
}

export interface WorktreeGitCommitFiles {
  /** The requested commit for legacy reads, or the synthetic summary/first selected commit id. */
  readonly commit: string;
  /** Present when this response came from an aggregate diff request. */
  readonly selection?: WorktreeGitDiffSelection;
  readonly files: readonly WorktreeGitChangedFile[];
  /** Git output exceeded the adapter bound, so this list is explicitly incomplete. */
  readonly truncated?: boolean;
}

export interface WorktreeGitDiffSegment {
  readonly commit: string;
  readonly patch: string;
  readonly binary: boolean;
  readonly truncated?: boolean;
}

export interface WorktreeGitFileDiff {
  /** The requested commit for legacy reads, or the synthetic summary/first selected commit id. */
  readonly commit: string;
  /** The requested Workspace-relative changed-file identity. Patch text retains Git's native headers. */
  readonly path: string;
  readonly patch: string;
  readonly binary: boolean;
  readonly truncated?: boolean;
  /** Per-commit patches for an exact multi-commit selection. */
  readonly selection?: WorktreeGitDiffSelection;
  readonly segments?: readonly WorktreeGitDiffSegment[];
}

export * from './session-flow.js';
export * from './native-changes.js';
export * from './worktree-tool-changes.js';
export * from './tool-settings.js';
export * from './path-settings.js';
export * from './windows-path.js';

/** Runtime-only Git health projection; this value is never persisted in the sidecar. */
export type WorktreeHealth = 'ready' | 'repair' | 'recovery-needed' | 'cleaned' | 'branch-drift';

export type WorktreeActivity =
  | { readonly state: 'idle' }
  | { readonly state: 'busy'; readonly sessionIds: readonly string[] }
  | { readonly state: 'unknown' };

export interface AdoptWorktreeBranchInput extends WorktreeLifecycleInput {
  /** The live branch the user explicitly confirmed; checked again under lock. */
  readonly expectedBranch: string;
}

export interface WorktreeLifecycleInput {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly mutationToken: string;
}

/**
 * Session 与 Worktree 的关系状态；删除 Worktree 只会将关系转为 `detached`，不会删除 Session。
 * Session-to-Worktree relation state; removing a Worktree only detaches the relation and never deletes the Session.
 */
export type BindingStatus = 'active' | 'detached';

/** Observed checkout HEAD; never a local-branch selector or durable sidecar fact. */
export interface GitCheckoutHead {
  readonly kind: 'branch' | 'tag' | 'commit';
  readonly name: string;
  readonly commit: string;
}

/** Git paths use this root; Session cwd remains the DSH Workspace working directory. */
export interface WorkspaceCheckout {
  readonly gitRootPath: string;
  /** Other checkouts in the same Git worktree listing. A prunable checkout has no display label. */
  readonly linkedHeads?: readonly { readonly path: string; readonly label?: string }[];
  /** Physical Workspace directory, paired with the physical checkout root. */
  readonly workspacePath?: string;
  readonly currentHead?: GitCheckoutHead;
}

/**
 * 插件 sidecar 的 Worktree 元数据及显式标记为 runtime-only 的只读投影，不包含 DSH 原始数据。
 * Sidecar metadata plus explicitly marked runtime-only projections; contains no original DSH data.
 */
export interface WorktreeRecord {
  /** User-authored shared instructions; empty or absent disables injection. */
  readonly instructions?: string;
  /** Acquisition facts; legacy records remain unknown. */
  readonly createdAt?: string;
  readonly importedAt?: string;
  readonly baseBranch?: string;
  /** Legacy acquisition commit retained for compatibility and recovery; the Dashboard selects a branch. */
  readonly baseCommit?: string;
  readonly worktreeId: WorktreeId;
  readonly workspaceId: WorkspaceId;
  /** Workspace working directory inside this checkout; used for cwd, copying, and Open In. */
  readonly absolutePath: string;
  /** Git checkout root for nested Workspaces. Otherwise absolutePath is also the Git root. */
  readonly gitRootPath?: string;
  readonly branch: string;
  readonly source: WorktreeSource;
  readonly status: WorktreeStatus;
  /** Cleanup flow completed, including missing-.git reconciliation that preserves residual files. */
  readonly diskCleanup?: 'completed';
  /** Runtime-only; never written to the sidecar. */
  readonly health?: WorktreeHealth;
  /** Runtime-only Git branch; null means detached HEAD, undefined means unavailable. */
  readonly currentBranch?: string | null;
  /** Runtime-only observed HEAD; never written to the sidecar. */
  readonly currentHead?: GitCheckoutHead;
  /** Runtime-only; never written to the sidecar. */
  readonly activity?: WorktreeActivity;
  /** Opaque runtime-only snapshot token for destructive-action stale-state checks. */
  readonly mutationToken?: string;
}

export interface WorktreeImportCandidate {
  readonly absolutePath: string;
  readonly branch: string;
}

/** Git identity and disk lifecycle always target the complete checkout. Browser-safe. */
export function gitWorktreeRoot(record: { readonly absolutePath: string; readonly gitRootPath?: string }): string {
  return record.gitRootPath ?? record.absolutePath;
}

/**
 * 面向分支选择器的 Git 投影；`isCurrent` 指主 Workspace，`checkedOut` 覆盖任意已注册 worktree。
 * Git projection for branch selection; `isCurrent` identifies the main Workspace and `checkedOut` covers any registered worktree.
 */
export interface BranchRecord {
  /** Display name only. Use ref as the stable selection identity when available. */
  readonly name: string;
  readonly ref?: string;
  /** Missing kind denotes a local branch for older injected adapters. */
  readonly kind?: 'local' | 'remote';
  readonly remote?: string;
  readonly isCurrent: boolean;
  readonly checkedOut: boolean;
}

/** Lightweight runtime HEAD fact, independent of the branch catalog and sidecar. */
export interface WorkspaceGitState {
  readonly currentBranch: string | null;
}

/**
 * 保存在 DSH 之外的关系记录；同一 Session 最多一个 active binding，该不变量由 Manage/Provider 写入路径强制执行。
 * Relation record stored outside DSH; the Manage/Provider write path enforces at most one active binding per Session.
 */
export interface SessionBinding {
  readonly workspaceId: WorkspaceId;
  readonly worktreeId: WorktreeId;
  readonly sessionId: SessionId;
  readonly status: BindingStatus;
}

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue =
  JsonPrimitive | readonly JsonValue[] | { readonly [key: string]: JsonValue };
export type WorktreeErrorDetails = Readonly<Record<string, JsonValue>>;

/**
 * 可安全序列化的领域错误 DTO；`details` 必须保持为纯 JSON 值，避免泄漏 Provider 或 Node 对象。
 * Safely serializable domain error DTO; `details` stays plain JSON so Provider or Node objects cannot leak across boundaries.
 */
export interface WorktreeError {
  readonly code: WorktreeErrorCode;
  readonly message: string;
  readonly details: WorktreeErrorDetails;
}

/**
 * 创建错误 DTO 而不抛出异常，供 Host 将已识别的领域失败投影到 Remote result。
 * Creates an error DTO without throwing, allowing the Host to project recognized domain failures into a Remote result.
 */
export function createWorktreeError(
  code: WorktreeErrorCode,
  message: string,
  details: WorktreeErrorDetails = {},
): WorktreeError {
  return { code, message, details };
}

/**
 * Manage 层的稳定领域契约；它编排 DSH 只读数据、Git worktree 与外部 sidecar，但不拥有 DSH 数据。
 * Stable Manage-layer domain contract; it coordinates read-only DSH data, Git worktrees, and the external sidecar without owning DSH data.
 */
export interface WorktreeManager {
  /** One read-only navigation request; older injected managers use individual reads. */
  readWorkspaceNavigation?(input: { workspaceId: WorkspaceId }): Promise<WorkspaceNavigation>;
  /** Optional Host task capability; Manage never executes the requested merge/rebase. */
  syncWorktreeBaseline?(input: WorktreeBaselineSyncRequest): Promise<WorktreeSessionDispatchResult>;
  /** Read plugin-owned instructions for a managed Worktree or synthetic browser Main projection backed by sidecar guidance. */
  getWorktreeInstructions(input: {
    workspaceId: WorkspaceId;
    worktreeId: WorktreeId;
  }): Promise<string>;
  updateWorktreeInstructions(input: {
    workspaceId: WorkspaceId;
    worktreeId: WorktreeId;
    instructions: string;
    expectedInstructions: string;
  }): Promise<string>;
  /**
   * Replace the persisted branch used as the Dashboard baseline. The expected
   * value is an optimistic-concurrency witness; an absent value represents no
   * previously selected baseline.
   */
  updateWorktreeBaseBranch(input: {
    workspaceId: WorkspaceId;
    worktreeId: WorktreeId;
    baseBranch: string;
    expectedBaseBranch?: string;
  }): Promise<string>;
  /**
   * 返回 Workspace 的全部已记录 Worktree，包括为 detached 关系保留的 removed 记录。
   * Returns every recorded Worktree for the Workspace, including removed records retained for detached relations.
   */
  listWorktrees(input: { workspaceId: WorkspaceId }): Promise<readonly WorktreeRecord[]>;
  readWorktreeSessionState?(input: { workspaceId: string; worktreeId: string }): Promise<WorktreeSessionState>;
  getWorkspaceGitState(input: { workspaceId: WorkspaceId }): Promise<WorkspaceGitState>;

  listWorktreeCommits(input: WorktreeGitHistoryRequest): Promise<WorktreeGitHistory>;

  listWorktreeCommitFiles(input: WorktreeGitCommitFilesRequest): Promise<WorktreeGitCommitFiles>;

  getWorktreeCommitFileDiff(input: WorktreeGitFileDiffRequest): Promise<WorktreeGitFileDiff>;

  listImportCandidates(input: {
    readonly workspaceId: string;
  }): Promise<readonly WorktreeImportCandidate[]>;

  /**
   * 列出本地分支及其主 Workspace/任意 worktree checkout 状态。
   * Lists local branches together with their main-Workspace and any-worktree checkout state.
   */
  listBranches(input: { workspaceId: WorkspaceId }): Promise<readonly BranchRecord[]>;
  /** Explicitly fetch all configured remotes' branch heads and return refreshed branch facts. */
  fetchRemoteBranches(input: { workspaceId: WorkspaceId }): Promise<readonly BranchRecord[]>;
  /** Optional for older injected managers; the local Host always implements this read. */
  getWorkspaceCheckout?(input: { workspaceId: WorkspaceId }): Promise<WorkspaceCheckout>;

  /**
   * 从已有本地分支创建路径受管的 Worktree；当 base branch 已 checkout 时，`newBranch`
   * 允许从它创建一个新的本地 branch。Git 成功而 sidecar 失败时实现必须执行补偿清理。
   * Creates a path-managed Worktree from an existing local branch. When the base
   * branch is already checked out, `newBranch` creates a new local branch from it.
   * Implementations must compensate if Git succeeds but sidecar persistence fails.
   */
  createWorktree(input: {
    workspaceId: WorkspaceId;
    branch: string;
    newBranch?: string;
    /** Create a new branch from the Workspace checkout's captured HEAD. */
    fromHead?: boolean;
    /** Observed HEAD for optimistic concurrency when creating from HEAD. */
    expectedHeadCommit?: string;
  }): Promise<WorktreeRecord>;

  importWorktree(input: {
    readonly workspaceId: string;
    readonly absolutePath: string;
  }): Promise<WorktreeRecord>;

  /**
   * 删除 Git Worktree 后保留 record，并将其 active bindings 转为 detached；不会删除任何 DSH Session。
   * Removes the Git Worktree while retaining its record and detaching active bindings; no DSH Session is deleted.
   */
  removeWorktree(input: {
    workspaceId: WorkspaceId;
    worktreeId: WorktreeId;
    mutationToken: string;
  }): Promise<void>;

  /**
   * 将处于 removed（已归档）状态且未被清理的 Worktree 恢复为 active。
   * Restores an archived Worktree that has not been cleaned from disk back to active.
   */
  unarchiveWorktree(input: WorktreeLifecycleInput): Promise<void>;

  /** Caller must obtain explicit disk-deletion confirmation; Session activity is not checked. */
  cleanWorktree(input: WorktreeLifecycleInput): Promise<void>;

  adoptWorktreeBranch(input: AdoptWorktreeBranchInput): Promise<void>;
  recoverWorktrees(input: { workspaceId: WorkspaceId; quarantineOperationId?: string; quarantineConfirmed?: boolean }): Promise<void>;

  /** Removes plugin index entries only; preserves disk and native Sessions without activity checks. */
  forgetWorktree(input: WorktreeLifecycleInput): Promise<void>;

  /**
   * Move one Worktree within the Workspace's durable order. With an anchor it
   * lands before that Worktree; without one it appends. Invalid and unchanged
   * moves resolve without changing the sidecar.
   */
  insertWorktreeBefore(input: {
    workspaceId: WorkspaceId;
    worktreeId: WorktreeId;
    beforeWorktreeId?: WorktreeId;
  }): Promise<readonly WorktreeId[]>;

  /**
   * 返回 active 与 detached 关系，使调用方能够区分当前归属和待修复历史。
   * Returns active and detached relations so callers can distinguish current ownership from repairable history.
   */
  listBindings(input: { workspaceId: WorkspaceId }): Promise<readonly SessionBinding[]>;

  /**
   * 幂等写入同一 active 关系；已有其他 active/detached 关系或 DSH 归属/cwd 不匹配时拒绝写入。
   * Idempotently writes the same active relation; rejects another active/detached relation or mismatched DSH ownership/cwd.
   */
  bindSession(input: {
    workspaceId: WorkspaceId;
    worktreeId: WorktreeId;
    sessionId: SessionId;
  }, purpose?: 'new-session'): Promise<SessionBinding>;
}

/**
 * Browser Remote 可调用的方法白名单；runtime cwd 解析刻意不进入该边界。
 * Allowlist of Browser Remote methods; runtime cwd resolution is intentionally excluded from this boundary.
 */
export const WORKTREE_REMOTE_METHODS = Object.freeze([
  'readWorkspaceNavigation',
  'canReuseLocalSession',
  'canOpenNativeChanges',
  'createWorktreeSession',
  'readWorktreeSessionState',
  'syncWorktreeBaseline',
  'getWorkspaceGitState',
  'getToolRuntime',
  'getToolSettings',
  'updateToolSettings',
  'getWorktreePathSettings',
  'updateWorktreePathSettings',
  'watchToolChanges',
  'startGitWatch',
  'watchGitChanges',
  'stopGitWatch',
  'getWorktreeInstructions',
  'updateWorktreeInstructions',
  'updateWorktreeBaseBranch',
  'listWorktrees',
  'listWorktreeCommits',
  'listWorktreeCommitFiles',
  'getWorktreeCommitFileDiff',
  'listImportCandidates',
  'listBranches',
  'fetchRemoteBranches',
  'getWorkspaceCheckout',
  'createWorktree',
  'importWorktree',
  'removeWorktree',
  'unarchiveWorktree',
  'cleanWorktree',
  'adoptWorktreeBranch',
  'recoverWorktrees',
  'forgetWorktree',
  'insertWorktreeBefore',
  'listBindings',
  'bindSession',
] as const);

export type WorktreeRemoteMethod = (typeof WORKTREE_REMOTE_METHODS)[number];

export interface WorkspaceNavigation {
  readonly worktrees: readonly WorktreeRecord[];
  readonly bindings: readonly SessionBinding[];
  readonly mainInstructions: string;
  readonly gitState: WorktreeRemoteResult<WorkspaceGitState>;
  readonly checkout?: WorkspaceCheckout;
}

/**
 * Remote 的可辨识结果：已知领域失败作为数据返回，未知或未分类异常仍由 Host 抛出。
 * Discriminated Remote result: recognized domain failures travel as data, while unknown or unclassified exceptions still escape the Host.
 */
export type WorktreeRemoteResult<Value> =
  | { readonly ok: true; readonly value: Value }
  | { readonly ok: false; readonly error: WorktreeError };

/**
 * 浏览器安全的 Host 投影，只包含领域值与可序列化结果，绝不暴露 Provider 对象。
 * Browser-safe Host projection containing only domain values and serializable results, never Provider objects.
 */
export interface WorktreeRemoteManager {
  readWorkspaceNavigation(input: { workspaceId: WorkspaceId }): Promise<WorktreeRemoteResult<WorkspaceNavigation>>;
  getWorkspaceCheckout(input: { workspaceId: WorkspaceId }): Promise<WorktreeRemoteResult<WorkspaceCheckout>>;
  getWorktreeInstructions(input: {
    workspaceId: WorkspaceId;
    worktreeId: WorktreeId;
  }): Promise<WorktreeRemoteResult<string>>;
  updateWorktreeInstructions(input: {
    workspaceId: WorkspaceId;
    worktreeId: WorktreeId;
    instructions: string;
    expectedInstructions: string;
  }): Promise<WorktreeRemoteResult<string>>;
  updateWorktreeBaseBranch(input: {
    workspaceId: WorkspaceId;
    worktreeId: WorktreeId;
    baseBranch: string;
    expectedBaseBranch?: string;
  }): Promise<WorktreeRemoteResult<string>>;
  listWorktrees(input: {
    workspaceId: WorkspaceId;
  }): Promise<WorktreeRemoteResult<readonly WorktreeRecord[]>>;
  readWorktreeSessionState(input: { workspaceId: string; worktreeId: string }): Promise<WorktreeRemoteResult<WorktreeSessionState>>;
  getWorkspaceGitState(input: { workspaceId: WorkspaceId }): Promise<WorktreeRemoteResult<WorkspaceGitState>>;

  listWorktreeCommits(input: {
    workspaceId: WorkspaceId;
    worktreeId: WorktreeId;
    /** Optional local or fetched remote branch selected as the comparison baseline. */
    baseBranch?: string;
  }): Promise<WorktreeRemoteResult<WorktreeGitHistory>>;

  listWorktreeCommitFiles(input: WorktreeGitCommitFilesRequest): Promise<WorktreeRemoteResult<WorktreeGitCommitFiles>>;

  getWorktreeCommitFileDiff(input: WorktreeGitFileDiffRequest): Promise<WorktreeRemoteResult<WorktreeGitFileDiff>>;

  listImportCandidates(input: {
    workspaceId: WorkspaceId;
  }): Promise<WorktreeRemoteResult<readonly WorktreeImportCandidate[]>>;

  listBranches(input: {
    workspaceId: WorkspaceId;
  }): Promise<WorktreeRemoteResult<readonly BranchRecord[]>>;

  fetchRemoteBranches(input: {
    workspaceId: WorkspaceId;
  }): Promise<WorktreeRemoteResult<readonly BranchRecord[]>>;

  createWorktree(input: {
    workspaceId: WorkspaceId;
    branch: string;
    newBranch?: string;
    fromHead?: boolean;
    expectedHeadCommit?: string;
  }): Promise<WorktreeRemoteResult<WorktreeRecord>>;

  importWorktree(input: {
    workspaceId: WorkspaceId;
    absolutePath: string;
  }): Promise<WorktreeRemoteResult<WorktreeRecord>>;

  removeWorktree(input: {
    workspaceId: WorkspaceId;
    worktreeId: WorktreeId;
    mutationToken: string;
  }): Promise<WorktreeRemoteResult<null>>;

  unarchiveWorktree(input: WorktreeLifecycleInput): Promise<WorktreeRemoteResult<null>>;

  cleanWorktree(input: WorktreeLifecycleInput): Promise<WorktreeRemoteResult<null>>;

  adoptWorktreeBranch(input: AdoptWorktreeBranchInput): Promise<WorktreeRemoteResult<null>>;
  recoverWorktrees(input: { workspaceId: WorkspaceId; quarantineOperationId?: string; quarantineConfirmed?: boolean }): Promise<WorktreeRemoteResult<null>>;

  forgetWorktree(input: WorktreeLifecycleInput): Promise<WorktreeRemoteResult<null>>;

  insertWorktreeBefore(input: {
    workspaceId: WorkspaceId;
    worktreeId: WorktreeId;
    beforeWorktreeId?: WorktreeId;
  }): Promise<WorktreeRemoteResult<readonly WorktreeId[]>>;

  listBindings(input: {
    workspaceId: WorkspaceId;
  }): Promise<WorktreeRemoteResult<readonly SessionBinding[]>>;

  bindSession(input: {
    workspaceId: WorkspaceId;
    worktreeId: WorktreeId;
    sessionId: SessionId;
  }): Promise<WorktreeRemoteResult<SessionBinding>>;

}
