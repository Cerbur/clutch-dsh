/** Browser-safe capability identities shared by preferences and the Agent catalog. */
export const WORKTREE_TOOL_IDS = [
  'clutch_worktree_create',
  'clutch_worktree_list',
  'clutch_worktree_spawn',
  'clutch_worktree_models',
  'clutch_worktree_sessions',
  'clutch_worktree_send',
] as const;

/** Deprecated legacy tool identities retained for existing Sessions. */
export const LEGACY_WORKTREE_TOOL_IDS = [
  'clutch_new_worktree',
  'clutch_list_worktrees',
  'clutch_span_worktree',
  'clutch_list_models',
  'clutch_list_sessions',
  'clutch_send_message',
] as const;

export const LEGACY_REPORT_TOOL_ID = 'clutch_report_result' as const;

export const ALL_WORKTREE_TOOL_IDS = [
  ...WORKTREE_TOOL_IDS,
  ...LEGACY_WORKTREE_TOOL_IDS,
] as const;

export type WorktreeNewToolId = (typeof WORKTREE_TOOL_IDS)[number];
export type LegacyWorktreeToolId = (typeof LEGACY_WORKTREE_TOOL_IDS)[number];
export type WorktreeToolId = (typeof ALL_WORKTREE_TOOL_IDS)[number];

export const LEGACY_TO_NEW_WORKTREE_TOOL_ID: Readonly<Record<LegacyWorktreeToolId, WorktreeNewToolId>> = {
  clutch_new_worktree: 'clutch_worktree_create',
  clutch_list_worktrees: 'clutch_worktree_list',
  clutch_span_worktree: 'clutch_worktree_spawn',
  clutch_list_models: 'clutch_worktree_models',
  clutch_list_sessions: 'clutch_worktree_sessions',
  clutch_send_message: 'clutch_worktree_send',
};

export const NEW_TO_LEGACY_WORKTREE_TOOL_ID: Readonly<Record<WorktreeNewToolId, LegacyWorktreeToolId>> = {
  clutch_worktree_create: 'clutch_new_worktree',
  clutch_worktree_list: 'clutch_list_worktrees',
  clutch_worktree_spawn: 'clutch_span_worktree',
  clutch_worktree_models: 'clutch_list_models',
  clutch_worktree_sessions: 'clutch_list_sessions',
  clutch_worktree_send: 'clutch_send_message',
};

export function isNewWorktreeToolId(value: string): value is WorktreeNewToolId {
  return (WORKTREE_TOOL_IDS as readonly string[]).includes(value);
}

export function isLegacyWorktreeToolId(value: string): value is LegacyWorktreeToolId {
  return (LEGACY_WORKTREE_TOOL_IDS as readonly string[]).includes(value);
}

export function toNewWorktreeToolIds(tools: readonly WorktreeToolId[]): WorktreeNewToolId[] {
  const mapped = new Set<WorktreeNewToolId>();
  for (const id of tools) {
    if (isNewWorktreeToolId(id)) mapped.add(id);
    else if (isLegacyWorktreeToolId(id)) mapped.add(LEGACY_TO_NEW_WORKTREE_TOOL_ID[id]);
  }
  return WORKTREE_TOOL_IDS.filter((id) => mapped.has(id));
}

export function toLegacyWorktreeToolIds(tools: readonly WorktreeToolId[]): LegacyWorktreeToolId[] {
  const mapped = new Set<LegacyWorktreeToolId>();
  for (const id of tools) {
    if (isLegacyWorktreeToolId(id)) mapped.add(id);
    else if (isNewWorktreeToolId(id)) mapped.add(NEW_TO_LEGACY_WORKTREE_TOOL_ID[id]);
  }
  return LEGACY_WORKTREE_TOOL_IDS.filter((id) => mapped.has(id));
}

export interface WorktreeToolSelection {
  readonly enabled: boolean;
  readonly tools: readonly WorktreeToolId[];
}
export interface WorktreeToolRuntime {
  readonly runtime: 'waiting' | 'loading' | 'ready' | 'failed';
  readonly loadError?: string;
}
export interface WorktreeToolSettingsView extends WorktreeToolSelection, Partial<WorktreeToolRuntime> {}
export type WorktreeToolSettingsScope =
  | { readonly kind: 'general' }
  | { readonly kind: 'local'; readonly workspaceId: string }
  | { readonly kind: 'worktree'; readonly workspaceId: string; readonly worktreeId: string };
export interface WorktreeToolSettingsManager {
  getToolRuntime?(): Promise<WorktreeToolRuntime>;
  getToolSettings(input: { scope: WorktreeToolSettingsScope }): Promise<WorktreeToolSettingsView>;
  updateToolSettings(input: {
    scope: WorktreeToolSettingsScope;
    selection: WorktreeToolSelection;
    expected: WorktreeToolSelection;
  }): Promise<WorktreeToolSettingsView>;
}
