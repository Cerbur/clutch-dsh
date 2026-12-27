import type { SessionHeader, SessionId } from '@deepseek-ai/dsh-session/types';
import type { EnvironmentId } from '@deepseek-ai/dsh-workspace/types';

import type { WorktreeActivity } from '../contract/index.js';
import type {
  DshReadAdapter,
  DshSessionSummary,
  DshWorkspaceSummary,
} from '../provider/types.js';
import {
  createDshWorktreeActivityReader,
  type WorktreeActivitySource,
} from './worktree-activity.js';

interface DshWorkspaceView {
  readonly id: string;
  readonly defaultEnvironmentId: EnvironmentId;
  readonly sessionIds: readonly SessionId[];
}
interface DshWorkspaceEnvironmentsView {
  mainDirectory(id: EnvironmentId): string;
}
type DshSessionHeaderView = Pick<SessionHeader, 'id' | 'cwd'>;
interface DshSessionView {
  readonly id: SessionId;
  readonly header: DshSessionHeaderView;
}

// rc.1 lists bare headers; newer DSH lists snapshots containing a header.
type DshSessionPersistenceEntryView =
  | DshSessionHeaderView
  | Pick<DshSessionView, 'header'>;

/**
 * plugin 从 DSH Host 消费的最小只读 service slice。
 *
 * 接口刻意只包含 Workspace 身份/路径/成员关系和 Session header 查询；没有
 * Project/Session mutation、transcript、消息或事件内容加载能力。
 *
 * Minimal read-only service slice consumed from the DSH Host. It intentionally contains
 * only Workspace identity/path/membership and Session header queries, with no
 * Project/Session mutation or transcript, message, or event-content loading capability.
 */
export interface DshHostReadContext {
  /** Workspace 身份、根路径与 Session 成员关系。 / Workspace identity, root, and membership. */
  readonly workspaceRegistry: {
    get(id: string): DshWorkspaceView | undefined;
    list(): readonly DshWorkspaceView[];
    readonly environments: DshWorkspaceEnvironmentsView;
  };
  /** 当前内存中的 Session header 视图。 / Live in-memory Session header views. */
  readonly sessions: {
    get(id: SessionId): DshSessionView | undefined;
    list(): readonly DshSessionView[];
  };
  /**
   * 仅列出持久化 header；不提供 inspect/load/mutation。
   * Lists persisted headers only; inspect, load, and mutation are deliberately absent.
   */
  readonly sessionPersistence: {
    list(): Promise<readonly DshSessionPersistenceEntryView[]>;
  };
  readonly workingDirectory?: { get(session: DshSessionView): string };
  readonly sessionQuery?: {
    observeSession(id: string, options: { signal: AbortSignal }): Promise<{
      readonly projections?: { readonly values: Readonly<Record<string, unknown>> };
      [Symbol.dispose](): void;
    }>;
  };
  readonly activitySource?: WorktreeActivitySource;
}

export interface DshHostReadAdapterOptions {
  readonly activitySource?: WorktreeActivitySource;
  readonly isDisposed?: () => boolean;
}

/**
 * 把真实 DSH Host 读取服务适配到 Provider port，同时保持 DSH 是 Workspace 和
 * Session facts 的唯一来源。
 *
 * Adapts real DSH Host reads to the Provider port while preserving DSH as the sole source
 * of Workspace and Session facts.
 */
export class DshHostReadAdapter implements DshReadAdapter {
  private readonly activityReader: (sessionIds: readonly string[]) => Promise<WorktreeActivity>;

  constructor(
    private readonly ctx: DshHostReadContext,
    options?: DshHostReadAdapterOptions,
  ) {
    let source = options?.activitySource;
    if (source === undefined) {
      try {
        source = ctx.activitySource;
      } catch {
        source = undefined;
      }
    }
    this.activityReader = createDshWorktreeActivityReader(source, {
      isDisposed: options?.isDisposed,
    });
  }

  async readWorktreeActivity(sessionIds: readonly string[]): Promise<WorktreeActivity> {
    return this.activityReader(sessionIds);
  }

  async getWorkspace(workspaceId: string): Promise<DshWorkspaceSummary | undefined> {
    const workspace = this.ctx.workspaceRegistry.get(workspaceId);
    if (workspace === undefined) return undefined;
    return { workspaceId: workspace.id, rootPath: this.workspaceRootPath(workspace) };
  }

  async listWorkspaces(): Promise<readonly DshWorkspaceSummary[]> {
    return this.ctx.workspaceRegistry.list().map((workspace) => ({
      workspaceId: workspace.id,
      rootPath: this.workspaceRootPath(workspace),
    }));
  }

  private workspaceRootPath(workspace: DshWorkspaceView): string {
    const environmentId = workspace.defaultEnvironmentId;
    if (typeof environmentId !== 'string' || environmentId.length === 0) return '';
    try {
      const directory = this.ctx.workspaceRegistry.environments.mainDirectory(environmentId);
      return typeof directory === 'string' ? directory : '';
    } catch {
      return '';
    }
  }

  async getSession(sessionId: string): Promise<DshSessionSummary | undefined> {
    // live header 优先，持久化列表只补齐未加载的 Session；两条路径都不读取 transcript。
    // Live headers win; the persistence list only fills unloaded Sessions, and neither
    // path reads transcripts.
    const live = this.ctx.sessions.get(sessionId as SessionId);
    if (live !== undefined) return this.withDirectory(this.sessionSummary(live.header), live);
    const header = (await this.listPersistedHeaders()).find(
      (candidate) => candidate.id === sessionId,
    );
    return header === undefined ? undefined : this.withDirectory(this.sessionSummary(header));
  }

  async listSessions(): Promise<readonly DshSessionSummary[]> {
    // 以 Session ID 合并两种 header 来源，既覆盖活跃 Session，也覆盖尚未载入内存的历史
    // Session，并让最新的 live 视图保留优先级。
    // Merge both header sources by Session ID to cover active and unloaded historical
    // Sessions while preserving the live view's precedence.
    const summaries = new Map<string, DshSessionSummary>();
    for (const session of this.ctx.sessions.list()) {
      summaries.set(session.id, this.sessionSummary(session.header));
    }
    for (const header of await this.listPersistedHeaders()) {
      if (!summaries.has(header.id)) summaries.set(header.id, this.sessionSummary(header));
    }
    return Promise.all([...summaries.values()].map(async (summary) => {
      try {
        return await this.withDirectory(summary, this.ctx.sessions.get(summary.sessionId as SessionId));
      } catch {
        // One broken cold projection must not hide unrelated native Sessions.
        // An empty effective cwd cannot authorize history/input; getSession preserves the error.
        return { ...summary, originalCwd: summary.cwd, cwd: '' };
      }
    }));
  }

  private async withDirectory(summary: DshSessionSummary, live?: DshSessionView): Promise<DshSessionSummary> {
    if (!this.ctx.workingDirectory) return summary;
    if (live) return { ...summary, originalCwd: summary.cwd, cwd: this.ctx.workingDirectory.get(live) };
    if (!this.ctx.sessionQuery) throw new Error('Native working-directory projection read unavailable');
    const observation = await this.ctx.sessionQuery.observeSession(summary.sessionId, { signal: new AbortController().signal });
    try {
      const cwd = observation.projections?.values.workingDirectory;
      if (cwd === undefined || (cwd !== null && typeof cwd !== 'string')) throw new Error('Invalid native working-directory projection');
      return { ...summary, originalCwd: summary.cwd, cwd: cwd ?? summary.cwd };
    } finally {
      observation[Symbol.dispose]();
    }
  }

  private async listPersistedHeaders(): Promise<readonly DshSessionHeaderView[]> {
    return (await this.ctx.sessionPersistence.list()).map(
      (entry) => 'header' in entry ? entry.header : entry,
    );
  }

  private sessionSummary(header: DshSessionHeaderView): DshSessionSummary {
    // Workspace 归属从 DSH registry 的成员关系派生，而不是从 cwd 猜测或写入 plugin
    // sidecar；cwd 也只是读取现有 header fact。
    // Workspace ownership is derived from DSH registry membership rather than inferred
    // from cwd or written to the plugin sidecar; cwd is likewise read only as a header fact.
    const workspaceId = this.ctx.workspaceRegistry
      .list()
      .find((workspace) => workspace.sessionIds.includes(header.id))?.id;
    return {
      sessionId: header.id,
      ...(workspaceId === undefined ? {} : { workspaceId }),
      cwd: header.cwd ?? '',
    };
  }
}
