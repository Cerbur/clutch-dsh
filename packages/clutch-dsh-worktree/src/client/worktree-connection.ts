import type { ClientConnectionRpc } from '@deepseek-ai/dsh-client-connection/client';
import type { NativeChangesManager } from '../contract/native-changes.js';
import { NATIVE_FORGE_BUNDLE } from './dashboard/git/native-forge-activation.js';
import type { NativeForgeManager, NativeForgeApplication } from './dashboard/git/native-forge-activation.js';

import type {
  BranchRecord,
  WorkspaceNavigation,
  WorktreeError,
  WorktreeManager,
  WorktreeRemoteMethod,
  WorktreeRemoteResult,
  WorktreeToolChangeBatch,
  WorktreeToolRuntime,
  WorktreePathSettingsManager,
  WorktreeToolSettingsManager,
  WorktreeSessionCreationManager,
} from '../contract/index.js';

/** The one logical channel shared by the DSH Connection and Typert Gateway. */
export const WORKTREE_CONNECTION_CHANNEL = '/api' as const;

/**
 * Canonical Worktree endpoints owned by this adapter. Keeping the table here makes
 * the browser call surface auditable without making React know wire names.
 */
export const WORKTREE_CONNECTION_ENDPOINTS = Object.freeze({
  canReuseLocalSession: 'worktreeManager/canReuseLocalSession',
  canOpenNativeChanges: 'worktreeManager/canOpenNativeChanges',
  createWorktreeSession: 'worktreeManager/createWorktreeSession',
  readWorktreeSessionState: 'worktreeManager/readWorktreeSessionState',
  syncWorktreeBaseline: 'worktreeManager/syncWorktreeBaseline',
  getWorkspaceGitState: 'worktreeManager/getWorkspaceGitState',
  readWorkspaceNavigation: 'worktreeManager/readWorkspaceNavigation',
  getToolRuntime: 'worktreeManager/getToolRuntime',
  getToolSettings: 'worktreeManager/getToolSettings',
  updateToolSettings: 'worktreeManager/updateToolSettings',
  getWorktreePathSettings: 'worktreeManager/getWorktreePathSettings',
  updateWorktreePathSettings: 'worktreeManager/updateWorktreePathSettings',
  watchToolChanges: 'worktreeManager/watchToolChanges',
  startGitWatch: 'worktreeManager/startGitWatch',
  watchGitChanges: 'worktreeManager/watchGitChanges',
  stopGitWatch: 'worktreeManager/stopGitWatch',
  listWorktrees: 'worktreeManager/listWorktrees',
  listWorktreeCommits: 'worktreeManager/listWorktreeCommits',
  listWorktreeCommitFiles: 'worktreeManager/listWorktreeCommitFiles',
  getWorktreeCommitFileDiff: 'worktreeManager/getWorktreeCommitFileDiff',
  listImportCandidates: 'worktreeManager/listImportCandidates',
  listBranches: 'worktreeManager/listBranches',
  fetchRemoteBranches: 'worktreeManager/fetchRemoteBranches',
  getWorkspaceCheckout: 'worktreeManager/getWorkspaceCheckout',
  createWorktree: 'worktreeManager/createWorktree',
  importWorktree: 'worktreeManager/importWorktree',
  removeWorktree: 'worktreeManager/removeWorktree',
  unarchiveWorktree: 'worktreeManager/unarchiveWorktree',
  cleanWorktree: 'worktreeManager/cleanWorktree',
  adoptWorktreeBranch: 'worktreeManager/adoptWorktreeBranch',
  recoverWorktrees: 'worktreeManager/recoverWorktrees',
  forgetWorktree: 'worktreeManager/forgetWorktree',
  insertWorktreeBefore: 'worktreeManager/insertWorktreeBefore',
  getWorktreeInstructions: 'worktreeManager/getWorktreeInstructions',
  updateWorktreeInstructions: 'worktreeManager/updateWorktreeInstructions',
  updateWorktreeBaseBranch: 'worktreeManager/updateWorktreeBaseBranch',
  listBindings: 'worktreeManager/listBindings',
  bindSession: 'worktreeManager/bindSession',
}) satisfies Readonly<Record<WorktreeRemoteMethod, string>>;

/** Deliberately narrow transport seam: the adapter only needs `call`. */
export type WorktreeConnectionRpc = Pick<ClientConnectionRpc, 'call'>;

export interface WorktreeConnectionErrorOptions {
  readonly code: string;
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly retryable: boolean;
  readonly cause?: unknown;
}

/** Browser-safe error shared by transport, Gateway, endpoint and domain failures. */
export class WorktreeConnectionError extends Error {
  readonly code: string;
  readonly details: Readonly<Record<string, unknown>>;
  readonly retryable: boolean;

  constructor(options: WorktreeConnectionErrorOptions) {
    super(options.message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'WorktreeConnectionError';
    this.code = options.code;
    this.details = Object.freeze({ ...(options.details ?? {}) });
    this.retryable = options.retryable;
  }
}

export interface WorktreeConnectionAdapter extends WorktreeManager, WorktreeToolSettingsManager, WorktreePathSettingsManager, WorktreeSessionCreationManager, NativeChangesManager, NativeForgeManager {
  getToolRuntime(): Promise<WorktreeToolRuntime>;
  startGitWatch(input: { workspaceId: string; worktreeId: string }, signal: AbortSignal): Promise<string>;
  watchGitChanges(watchId: string, afterRevision: number, signal: AbortSignal): Promise<number>;
  stopGitWatch(watchId: string): Promise<null>;
  watchToolChanges(afterRevision: number, signal: AbortSignal): Promise<WorktreeToolChangeBatch>;
  /** Check Host composition without requiring a user Workspace or reading its projection. */
  probeHost(signal: AbortSignal): Promise<WorktreeHostProbeResult>;
  /** Abort all requests owned by this Client plugin instance. */
  dispose(): void;
}

export interface WorktreeHostProbeResult {
  readonly ok: boolean;
  readonly error?: { readonly code: string };
}

type ConnectionResult = Awaited<ReturnType<WorktreeConnectionRpc['call']>>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isWorktreeError(value: unknown): value is WorktreeError {
  return (
    isRecord(value) &&
    typeof value.code === 'string' &&
    typeof value.message === 'string' &&
    isRecord(value.details)
  );
}

function isWorktreeRemoteResult(value: unknown): value is WorktreeRemoteResult<unknown> {
  if (!isRecord(value) || typeof value.ok !== 'boolean') return false;
  return value.ok || (isWorktreeError(value.error) && value.error.details !== undefined);
}

function disposedError(): WorktreeConnectionError {
  return new WorktreeConnectionError({
    code: 'CLIENT_DISPOSED',
    message: '',
    details: {},
    retryable: false,
  });
}

function connectionFailure(
  endpoint: string,
  error: unknown,
  code = 'CONNECTION_CALL_FAILED',
): WorktreeConnectionError {
  const message = error instanceof Error ? error.message : String(error);
  return new WorktreeConnectionError({
    code,
    message,
    details: { endpoint },
    retryable: true,
    cause: error,
  });
}

function gatewayFailure(endpoint: string, result: Extract<ConnectionResult, { ok: false }>): never {
  const rawDetails = isRecord(result.error.details) ? result.error.details : {};
  throw new WorktreeConnectionError({
    code: result.error.code,
    message: result.error.message,
    details: { endpoint, ...rawDetails },
    retryable: true,
  });
}

function invalidResult(endpoint: string): WorktreeConnectionError {
  return new WorktreeConnectionError({
    code: 'WORKTREE_RPC_INVALID_RESULT',
    message: '',
    details: { endpoint },
    retryable: true,
  });
}

function unwrap<Value>(endpoint: string, result: ConnectionResult): Value {
  if (!result.ok) gatewayFailure(endpoint, result);
  if (!isWorktreeRemoteResult(result.value)) throw invalidResult(endpoint);
  if (!result.value.ok) {
    throw new WorktreeConnectionError({
      code: result.value.error.code,
      message: result.value.error.message,
      details: result.value.error.details,
      retryable: false,
    });
  }
  return result.value.value as Value;
}

/**
 * Adapt the shared DSH Connection RPC into the existing WorktreeManager contract.
 * All wire details and request cancellation live behind this one deep module.
 */
export function createWorktreeConnectionAdapter(
  rpc: WorktreeConnectionRpc,
): WorktreeConnectionAdapter {
  const inFlight = new Set<AbortController>();
  const branchReads = new Map<string, Promise<readonly BranchRecord[]>>();
  let runtimeRead: Promise<WorktreeToolRuntime> | undefined;
  let disposed = false;

  async function request(
    endpoint: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<ConnectionResult> {
    if (disposed) throw disposedError();
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (signal?.aborted) controller.abort();
    else signal?.addEventListener('abort', abort, { once: true });
    inFlight.add(controller);
    try {
      let result: ConnectionResult;
      try {
        result = await rpc.call(
          WORKTREE_CONNECTION_CHANNEL,
          endpoint,
          { args },
          controller.signal,
        );
      } catch (error) {
        if (disposed && controller.signal.aborted) throw disposedError();
        throw connectionFailure(endpoint, error);
      }
      return result;
    } finally {
      signal?.removeEventListener('abort', abort);
      inFlight.delete(controller);
    }
  }

  function call(method: WorktreeRemoteMethod, input: unknown, signal?: AbortSignal) {
    return request(WORKTREE_CONNECTION_ENDPOINTS[method], { input }, signal);
  }

  async function nativeCall(endpoint: string, args: Record<string, unknown>, signal: AbortSignal) {
    const result = await request(endpoint, args, signal);
    if (!result.ok) gatewayFailure(endpoint, result);
    // Native methods return their value directly inside the Gateway envelope.
    return result.value;
  }

  async function invoke<Value>(method: WorktreeRemoteMethod, input: unknown): Promise<Value> {
    return unwrap<Value>(WORKTREE_CONNECTION_ENDPOINTS[method], await call(method, input));
  }

  return {
    async readNativeForge(signal) {
      const endpoint = 'pluginManager/listBundles';
      const value = await nativeCall(endpoint, {}, signal);
      if (!Array.isArray(value)) throw invalidResult(endpoint);
      const matches = value.filter((row: unknown) => isRecord(row) && row.name === NATIVE_FORGE_BUNDLE);
      if (matches.length === 0) return undefined;
      const row: unknown = matches[0];
      if (matches.length !== 1 || !isRecord(row) || typeof row.enabled !== 'boolean') throw invalidResult(endpoint);
      return { enabled: row.enabled, manageable: row.error === undefined && row.readOnlyReason === undefined &&
        row.availability !== 'missing' };
    },
    async enableNativeForge(signal) {
      const endpoint = 'pluginManager/setBundleEnabled';
      const value = await nativeCall(endpoint, { name: NATIVE_FORGE_BUNDLE, enabled: true }, signal);
      if (!isRecord(value) || value.target !== NATIVE_FORGE_BUNDLE || value.stage !== 'enable' ||
          typeof value.application !== 'string' ||
          !['applied', 'restart-required', 'overridden', 'failed', 'cancelled'].includes(value.application)) {
        throw invalidResult(endpoint);
      }
      if (value.error !== undefined) return 'failed';
      return value.application as NativeForgeApplication;
    },
    startGitWatch: async (input, signal) => unwrap<string>(
      WORKTREE_CONNECTION_ENDPOINTS.startGitWatch, await call('startGitWatch', input, signal)),
    watchGitChanges: async (watchId, afterRevision, signal) => unwrap<number>(
      WORKTREE_CONNECTION_ENDPOINTS.watchGitChanges, await call('watchGitChanges', { watchId, afterRevision }, signal)),
    stopGitWatch: (watchId) => invoke('stopGitWatch', { watchId }),
    syncWorktreeBaseline: (input) => invoke('syncWorktreeBaseline', input),
    getToolRuntime: () => runtimeRead ??= invoke<WorktreeToolRuntime>('getToolRuntime', undefined)
      .finally(() => { runtimeRead = undefined; }),
    getToolSettings: (input) => invoke('getToolSettings', input),
    updateToolSettings: (input) => invoke('updateToolSettings', input),
    getWorktreePathSettings: () => invoke('getWorktreePathSettings', undefined),
    updateWorktreePathSettings: (input) => invoke('updateWorktreePathSettings', input),
    watchToolChanges: async (afterRevision, signal) =>
      unwrap<WorktreeToolChangeBatch>(
        WORKTREE_CONNECTION_ENDPOINTS.watchToolChanges,
        await call('watchToolChanges', { afterRevision }, signal),
      ),
    // Empty Workspace identity reaches the existing read endpoint but cannot select user data.
    // An outer success (including inner WORKSPACE_NOT_FOUND) proves the Host is composed.
    probeHost: (signal) => call('listBindings', { workspaceId: '' }, signal),
    listWorktrees: (input) => invoke('listWorktrees', input),
    getWorkspaceGitState: (input) => invoke('getWorkspaceGitState', input),
    async readWorkspaceNavigation(input) {
      try {
        return await invoke<WorkspaceNavigation>('readWorkspaceNavigation', input);
      } catch (error) {
        // The installed DSH HTTP carrier reports an unclaimed endpoint with this
        // exact transport error. Never downgrade 500, auth, domain or Gateway errors.
        const endpoint = WORKTREE_CONNECTION_ENDPOINTS.readWorkspaceNavigation;
        if (error instanceof WorktreeConnectionError && error.code === 'CONNECTION_CALL_FAILED' &&
            error.cause instanceof Error &&
            error.cause.message === `transport failure for ${WORKTREE_CONNECTION_CHANNEL}/${endpoint}: HTTP 404`) {
          throw new WorktreeConnectionError({ code: 'WORKTREE_NAVIGATION_UNSUPPORTED',
            message: '', details: { endpoint }, retryable: false });
        }
        throw error;
      }
    },
    listWorktreeCommits: (input) => invoke('listWorktreeCommits', input),
    listWorktreeCommitFiles: (input) => invoke('listWorktreeCommitFiles', input),
    getWorktreeCommitFileDiff: (input) => invoke('getWorktreeCommitFileDiff', input),
    listImportCandidates: (input) => invoke('listImportCandidates', input),
    listBranches: (input) => {
      const current = branchReads.get(input.workspaceId);
      if (current) return current;
      const request = invoke<readonly BranchRecord[]>('listBranches', input).finally(() => {
        if (branchReads.get(input.workspaceId) === request) branchReads.delete(input.workspaceId);
      });
      branchReads.set(input.workspaceId, request);
      return request;
    },
    fetchRemoteBranches: (input) => invoke('fetchRemoteBranches', input),
    getWorkspaceCheckout: (input) => invoke('getWorkspaceCheckout', input),
    createWorktree: (input) => invoke('createWorktree', input),
    importWorktree: (input) => invoke('importWorktree', input),
    async removeWorktree(input): Promise<void> {
      await invoke<null>('removeWorktree', input);
    },
    async unarchiveWorktree(input): Promise<void> {
      await invoke<null>('unarchiveWorktree', input);
    },
    async adoptWorktreeBranch(input): Promise<void> { await invoke<null>('adoptWorktreeBranch', input); },
    async recoverWorktrees(input): Promise<void> { await invoke<null>('recoverWorktrees', input); },
    async cleanWorktree(input): Promise<void> {
      await invoke<null>('cleanWorktree', input);
    },
    async forgetWorktree(input): Promise<void> {
      await invoke<null>('forgetWorktree', input);
    },
    async insertWorktreeBefore(input): Promise<readonly string[]> {
      return invoke<readonly string[]>('insertWorktreeBefore', input);
    },
    async getWorktreeInstructions(input): Promise<string> {
      return invoke<string>('getWorktreeInstructions', input);
    },
    async updateWorktreeInstructions(input): Promise<string> {
      return invoke<string>('updateWorktreeInstructions', input);
    },
    async updateWorktreeBaseBranch(input): Promise<string> {
      return invoke<string>('updateWorktreeBaseBranch', input);
    },
    listBindings: (input) => invoke('listBindings', input),
    bindSession: (input) => invoke('bindSession', input),
    canReuseLocalSession: (input) => invoke('canReuseLocalSession', input),
    canOpenNativeChanges: async (input, signal) => unwrap<boolean>(
      WORKTREE_CONNECTION_ENDPOINTS.canOpenNativeChanges, await call('canOpenNativeChanges', input, signal)),
    createWorktreeSession: (input) => invoke('createWorktreeSession', input),
    readWorktreeSessionState: (input) => invoke('readWorktreeSessionState', input),
    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const controller of inFlight) controller.abort();
      inFlight.clear();
    },
  };
}
