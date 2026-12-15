import type {
  SessionBinding,
  WorktreeActivity,
  WorktreeErrorCode,
  WorktreeErrorDetails,
  WorktreeGitChangedFile,
  WorktreeGitCommit,
  WorktreeGitFileDiff,
  WorktreeId,
  WorktreeRecord,
  WorkspaceId,
} from '../contract/index.js';
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess';

/**
 * 当前 sidecar 磁盘格式的唯一受支持版本；未知版本会被视为损坏，而不是被静默猜测或迁移。
 * The only supported on-disk sidecar format; unknown versions are treated as
 * corruption rather than guessed or silently migrated.
 */
export const LEGACY_SIDECAR_SCHEMA_VERSION = 1 as const;
export const SIDECAR_SCHEMA_VERSION = 7 as const;

export interface RepositoryIdentity {
  readonly topLevel: string;
  readonly commonDirectory: string;
}

export type PendingOperationPhase =
  | 'prepared'
  | 'executing'
  | 'verifying'
  | 'recovery-needed';

export interface CreateWorktreePendingOperation {
  /** Workspace directory captured before the Git mutation, relative to targetPath's checkout. */
  readonly workspacePath?: string;
  readonly id: string;
  readonly type: 'create-worktree';
  readonly phase: PendingOperationPhase;
  readonly workspaceId: WorkspaceId;
  readonly worktreeId: WorktreeId;
  readonly targetPath: string;
  readonly branch: string;
  /** Acquisition identity, independent of baseRef's legacy new-branch marker. */
  readonly baseBranch?: string;
  readonly baseRef?: string;
  readonly baseCommit?: string;
  readonly repositoryFingerprint: string;
  /** Legacy v3 journal field accepted on read and removed on the next stable write. */
  readonly repository?: RepositoryIdentity;
  readonly startedAt: string;
}

export interface RemoveWorktreePendingOperation {
  readonly id: string;
  readonly type: 'remove-worktree';
  readonly phase: PendingOperationPhase;
  readonly workspaceId: WorkspaceId;
  readonly worktreeId: WorktreeId;
  readonly targetPath: string;
  readonly branch: string;
  readonly source: 'plugin' | 'external';
  readonly repositoryFingerprint: string;
  /** Legacy v3 journal field accepted on read and removed on the next stable write. */
  readonly repository?: RepositoryIdentity;
  readonly startedAt: string;
}

export interface CleanWorktreePendingOperation {
  readonly id: string;
  readonly type: 'clean-worktree';
  readonly phase: PendingOperationPhase;
  readonly workspaceId: WorkspaceId;
  readonly worktreeId: WorktreeId;
  readonly targetPath: string;
  readonly branch: string;
  readonly source: 'plugin' | 'external';
  readonly repositoryFingerprint: string;
  /** Legacy journal field accepted on read and removed on the next stable write. */
  readonly repository?: RepositoryIdentity;
  readonly startedAt: string;
}

export type PendingOperation =
  | CreateWorktreePendingOperation
  | RemoveWorktreePendingOperation
  | CleanWorktreePendingOperation;

export interface RecoveryIssue {
  readonly code: 'WORKTREE_RECOVERY_REQUIRED' | 'WORKTREE_IDENTITY_CHANGED';
  readonly worktreeId?: WorktreeId;
  readonly operationId?: string;
  readonly observedAt: string;
}

/**
 * 从 DSH 投影出的最小 Workspace 事实；Provider 不拥有、复制或写回这些数据。
 * Minimal Workspace facts projected from DSH; the Provider neither owns,
 * persists, nor writes these values back.
 */
export interface DshWorkspaceSummary {
  readonly workspaceId: WorkspaceId;
  readonly projectId?: string;
  readonly rootPath: string;
}

/**
 * 从 DSH Session header 投影出的只读事实；`cwd` 仅用于校验绑定关系，不成为 sidecar 数据。
 * Read-only facts projected from a DSH Session header; `cwd` is used only to
 * validate a binding and never becomes sidecar-owned data.
 */
export interface DshSessionSummary {
  readonly sessionId: string;
  readonly workspaceId?: WorkspaceId;
  readonly projectId?: string;
  readonly cwd: string;
  /** Immutable header directory, when the native effective-directory capability is present. */
  readonly originalCwd?: string;
}

/**
 * DSH 唯一数据源的只读端口；该接口刻意不暴露任何 Workspace 或 Session mutation。
 * Read-only port to the DSH source of truth; it deliberately exposes no
 * Workspace or Session mutation capability.
 */
export interface DshReadAdapter {
  getWorkspace(workspaceId: WorkspaceId): Promise<DshWorkspaceSummary | undefined>;
  /** Optional Workspace enumeration used by Host startup recovery. */
  listWorkspaces?(): Promise<readonly DshWorkspaceSummary[]>;
  getSession(sessionId: string): Promise<DshSessionSummary | undefined>;
  listSessions(): Promise<readonly DshSessionSummary[]>;
  /** Optional read-only Session/subagent activity check. */
  readWorktreeActivity?(sessionIds: readonly string[]): Promise<WorktreeActivity>;
}

/**
 * `git worktree list --porcelain` 的最小投影；detached HEAD 等条目可以没有本地 branch。
 * Minimal projection of `git worktree list --porcelain`; entries such as a
 * detached HEAD may have no local branch.
 */
export interface GitWorktreeInfo {
  readonly currentHead?: import('../contract/index.js').GitCheckoutHead;
  readonly prunable?: boolean;
  readonly locked?: boolean;
  readonly bare?: boolean;
  readonly absolutePath: string;
  readonly branch?: string;
  readonly headCommit?: string;
  readonly detached?: boolean;
}

/** Locally available branch refs; remote-tracking refs never have a checkout path. */
export interface GitBranchWorktreeInfo {
  readonly name: string;
  readonly kind?: 'local' | 'remote';
  readonly remote?: string;
  /** Exact enumerated ref, used to avoid tag/branch resolution ambiguity. */
  readonly ref?: string;
  readonly worktreePath?: string;
}

export interface GitRepositoryInspection {
  readonly identity: RepositoryIdentity;
  readonly headCommit?: string;
}

export interface GitCommandOptions {
  /** Abort only this Git invocation; the adapter does not own the controller. */
  readonly signal?: AbortSignal;
}

export interface GitHistoryOptions extends GitCommandOptions {
  readonly offset?: number;
}

/** Provider-only history result before Manage attaches the selected baseline. */
export interface GitCommitHistoryRead {
  readonly nextOffset?: number;
  readonly headCommit: string;
  readonly commits: readonly WorktreeGitCommit[];
  readonly truncated: boolean;
}

/**
 * Provider-only changed-file projection. Git output past the adapter bound cannot
 * be enumerated in full, so the read reports the explicit truncated state instead
 * of letting an unbounded payload or a generic failure reach the browser.
 */
export interface GitChangedFileRead {
  /** Internal Provider coordinate system: path and oldPath are Git checkout-relative. */
  readonly files: readonly WorktreeGitChangedFile[];
  readonly truncated: boolean;
}

/**
 * Git Provider 消费的最小 subprocess capability；具体 local implementation 由 DSH Host
 * composition 持有。
 *
 * Minimal subprocess capability consumed by the Git Provider; the concrete local
 * implementation remains owned by the DSH Host composition.
 */
export type GitSubprocessRuntime = Pick<SubprocessRuntime, 'resolveExecutable' | 'spawn'>;

/**
 * Git worktree 的窄端口：只允许校验、列举、创建和删除，以及受约束的历史读取，
 * 不提供任意 Git、远程或业务文件操作；工作区变更只能通过受约束的只读投影读取。
 * Narrow Git worktree port: it permits validation, listing, creation, removal,
 * and constrained history/working-tree reads, with no arbitrary Git, remote, or business-file operations.
 */
export interface GitWorktreeAdapter {
  /** Validate the repository without changing the long-standing adapter contract. */
  validateRepository(workspaceRoot: string, options?: GitCommandOptions): Promise<void>;
  /**
   * Resolve the Git worktree/repository root used for repository-wide reads.
   * Optional for backwards compatibility with injected adapters written before
   * subdirectory Workspaces were supported; the local adapter always provides it.
   */
  resolveRepositoryRoot?(workspaceRoot: string, options?: GitCommandOptions): Promise<string>;
  /** Resolve canonical repository identity for cross-process Git mutation locking. */
  resolveRepositoryIdentity?(workspaceRoot: string, options?: GitCommandOptions): Promise<GitRepositoryInspection>;
  /**
   * Resolve local and fetched remote branches and local checkout paths in one read.
   * Optional for adapters that predate the worktreepath ref-format atom.
   */
  listBranchesWithWorktreePaths?(
    workspaceRoot: string,
    options?: GitCommandOptions,
  ): Promise<readonly GitBranchWorktreeInfo[]>;
  listBranches(workspaceRoot: string, options?: GitCommandOptions): Promise<readonly string[]>;
  /** Explicit user-triggered network read; writes only fetched Git metadata. */
  fetchRemoteBranches?(workspaceRoot: string, options?: GitCommandOptions): Promise<void>;
  listWorktrees(workspaceRoot: string, options?: GitCommandOptions): Promise<readonly GitWorktreeInfo[]>;
  /** Optional display projection for one captured checkout; failure omits its HEAD label. */
  resolveCheckoutHead?(
    workspaceRoot: string,
    worktree: GitWorktreeInfo,
    options?: GitCommandOptions,
  ): Promise<import('../contract/index.js').GitCheckoutHead | undefined>;
  /** Resolve one commit object without exposing a generic object reader. */
  resolveCommit?(workspaceRoot: string, ref: string, options?: GitCommandOptions): Promise<string>;
  /** Resolve a common ancestor for the selected branch comparison boundary. */
  findMergeBase?(
    workspaceRoot: string,
    left: string,
    right: string,
    options?: GitCommandOptions,
  ): Promise<string | undefined>;
  /** Count commits unique to the selected base branch tip and Worktree HEAD. */
  getCommitDivergence?(
    worktreeRoot: string,
    baselineCommit: string,
    headCommit: string,
    options?: GitCommandOptions,
  ): Promise<{ readonly ahead: number; readonly behind: number }>;
  /** Read one 50-commit page from the comparison or HEAD history. */
  listCommits?(
    worktreeRoot: string,
    baseCommit?: string,
    options?: GitHistoryOptions,
  ): Promise<GitCommitHistoryRead>;
  /** Prove candidate membership in HEAD history, excluding the baseline's ancestors. */
  containsCommit?(
    worktreeRoot: string,
    commit: string,
    headCommit: string,
    baseCommit?: string,
    options?: GitCommandOptions,
  ): Promise<boolean>;
  /** Authorize a selection against one fixed HEAD with bounded Git output. */
  containsCommits?(
    worktreeRoot: string,
    commits: readonly string[],
    headCommit: string,
    baseCommit?: string,
    options?: GitCommandOptions,
  ): Promise<boolean>;
  /** Read tracked and untracked changes in the live working tree against HEAD. */
  listWorkingTreeFiles?(
    worktreeRoot: string,
    options?: GitCommandOptions,
  ): Promise<GitChangedFileRead>;
  /**
   * Read only the live working-tree changed paths. Path authorization does not
   * need line statistics, so this avoids the per-untracked-file statistics probe.
   */
  listWorkingTreeChangedPaths?(
    worktreeRoot: string,
    options?: GitCommandOptions,
  ): Promise<GitChangedFileRead>;
  /** Read one live working-tree file diff against HEAD or the empty tree. */
  readWorkingTreeFileDiff?(
    worktreeRoot: string,
    filePath: string,
    options?: GitCommandOptions,
  ): Promise<WorktreeGitFileDiff>;
  /** Read changed-file metadata for one commit. */
  listCommitFiles?(
    worktreeRoot: string,
    commit: string,
    options?: GitCommandOptions,
  ): Promise<GitChangedFileRead>;
  /** Read one file patch after Manage has authorized both commit and path. */
  readCommitFileDiff?(
    worktreeRoot: string,
    commit: string,
    filePath: string,
    options?: GitCommandOptions,
  ): Promise<WorktreeGitFileDiff>;
  /** Read one net tree-to-tree diff for a baseline-wide summary. */
  listDiffFiles?(
    worktreeRoot: string,
    baseCommit: string,
    targetCommit: string,
    options?: GitCommandOptions,
  ): Promise<GitChangedFileRead>;
  /** Read tracked and untracked changes in the live tree relative to an arbitrary committed base. */
  listWorkingTreeDiffFiles?(
    worktreeRoot: string,
    baseCommit: string,
    options?: GitCommandOptions,
  ): Promise<GitChangedFileRead>;
  /** Read one file from a baseline-wide tree-to-tree diff. */
  readDiffFileDiff?(
    worktreeRoot: string,
    baseCommit: string,
    targetCommit: string,
    filePath: string,
    options?: GitCommandOptions,
  ): Promise<WorktreeGitFileDiff>;
  /** Read one live working-tree file from an arbitrary committed base. */
  readWorkingTreeDiffFileDiff?(
    worktreeRoot: string,
    baseCommit: string,
    filePath: string,
    options?: GitCommandOptions,
  ): Promise<WorktreeGitFileDiff>;
  createWorktree(
    workspaceRoot: string,
    targetPath: string,
    branch: string,
    newBranch?: string,
    options?: GitCommandOptions,
  ): Promise<void>;
  removeWorktree(workspaceRoot: string, targetPath: string, options?: GitCommandOptions): Promise<void>;
}

/**
 * 单个 Workspace shard 的完整插件快照；保存 Worktree 元数据、Session binding 以及 Workspace-root Main 共享指引。
 * Complete plugin snapshot for one Workspace shard; it contains Worktree metadata,
 * Session bindings, and Workspace-root Main guidance.
 */
export interface SidecarSnapshot {
  readonly schemaVersion: typeof SIDECAR_SCHEMA_VERSION;
  readonly workspaceId: WorkspaceId;
  readonly revision: string;
  /** Stable repository witness; it contains no project root or raw filesystem path. */
  readonly repositoryFingerprint?: string;
  /** Provider-only repository metadata; never projected to the browser contract. */
  readonly repository?: RepositoryIdentity;
  /** Shared guidance for Sessions running against the Workspace root (Main). */
  readonly mainInstructions?: string;
  readonly worktrees: readonly WorktreeRecord[];
  readonly bindings: readonly SessionBinding[];
  readonly pendingOperation?: PendingOperation;
  readonly recoveryIssues?: readonly RecoveryIssue[];
}

/**
 * 一次 mutation 的返回值和完整下一快照；`changed: false` 表示幂等命中并跳过磁盘替换。
 * Result and complete next snapshot of one mutation; `changed: false` marks an
 * idempotent hit and skips disk replacement.
 *
 * 即使跳过写入，具体 repository 仍会校验返回的快照，避免幂等分支绕过不变量。
 * Even when persistence is skipped, the concrete repository still validates
 * the returned snapshot so an idempotent branch cannot bypass invariants.
 */
export interface SidecarMutation<T> {
  readonly result: T;
  readonly snapshot: SidecarSnapshot;
  readonly changed?: boolean;
}

/**
 * sidecar 持久化端口；调用方通过一次 `mutate` 提交完整状态转换，不自行拼接 read/write 竞态窗口。
 * Sidecar persistence port; callers submit a complete state transition through
 * one `mutate` call instead of composing a racy read/write pair themselves.
 */
export interface SidecarStore {
  read(workspaceId: WorkspaceId): Promise<SidecarSnapshot>;
  mutate<T>(
    workspaceId: WorkspaceId,
    mutation: (snapshot: SidecarSnapshot) => SidecarMutation<T> | Promise<SidecarMutation<T>>,
  ): Promise<T>;
  insertWorktreeBefore(
    workspaceId: WorkspaceId,
    worktreeId: WorktreeId,
    beforeWorktreeId?: WorktreeId,
  ): Promise<readonly WorktreeId[]>;
  /**
   * Hold the cross-process Workspace shard lock while running a compound
   * mutation. Implementations without this optional seam retain legacy
   * compatibility but cannot provide the Git/sidecar transaction guarantee.
   */
  runExclusive?<T>(
    workspaceId: WorkspaceId,
    operation: (locked: LockedSidecarStore) => Promise<T>,
  ): Promise<T>;
}

export interface LockedSidecarStore {
  /** Durable backup followed by exact cleanup-journal cancellation under this same lock. */
  quarantinePendingCleanup?(operationId: string): Promise<void>;
  /** Create intent only; requires explicit confirmation, never publishes a Worktree. */
  quarantinePendingCreate?(operationId: string, confirmed: boolean): Promise<void>;
  read(): Promise<SidecarSnapshot>;
  mutate<T>(
    mutation: (snapshot: SidecarSnapshot) => SidecarMutation<T> | Promise<SidecarMutation<T>>,
  ): Promise<T>;
}

/**
 * Provider/Manage 边界使用的结构化错误；稳定 code 供调用方分支，details 保留诊断上下文。
 * Structured error used across the Provider/Manage boundary; callers branch on
 * the stable code while details retain diagnostic context.
 */
export class WorktreeProviderError extends Error {
  readonly code: WorktreeErrorCode;
  readonly details: WorktreeErrorDetails;

  constructor(code: WorktreeErrorCode, message: string, details: WorktreeErrorDetails = {}) {
    super(message);
    this.name = 'WorktreeProviderError';
    this.code = code;
    this.details = details;
  }

  /**
   * 生成可安全投影到 Remote/日志边界的纯数据表示，不包含 stack 或运行时原型。
   * Produces a plain-data representation safe for Remote/logging boundaries,
   * excluding the stack and runtime prototype.
   */
  toJSON(): { code: WorktreeErrorCode; message: string; details: WorktreeErrorDetails } {
    return { code: this.code, message: this.message, details: this.details };
  }
}

/**
 * 统一构造 Provider 错误，确保 code、message 和 details 使用同一错误类型传播。
 * Constructs Provider errors consistently so code, message, and details travel
 * through a single error type.
 */
export function providerError(
  code: WorktreeErrorCode,
  message: string,
  details: WorktreeErrorDetails = {},
): WorktreeProviderError {
  return new WorktreeProviderError(code, message, details);
}

/**
 * 仅识别当前运行时中的真实 `WorktreeProviderError` 实例；反序列化后的同形对象不会通过。
 * Recognizes genuine `WorktreeProviderError` instances in this runtime only;
 * a structurally identical deserialized object does not pass this guard.
 */
export function isWorktreeProviderError(error: unknown): error is WorktreeProviderError {
  return error instanceof WorktreeProviderError;
}
