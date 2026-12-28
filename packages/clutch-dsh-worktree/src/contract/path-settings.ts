/**
 * Browser-safe interaction contract for the global Worktree storage directory.
 * An empty value keeps the repository-local default; a relative value is
 * resolved inside each repository; an absolute value is shared by all Workspaces.
 */
export interface WorktreePathSettingsView {
  readonly worktreeRoot: string;
}

export interface WorktreePathSettingsManager {
  getWorktreePathSettings(): Promise<WorktreePathSettingsView>;
  updateWorktreePathSettings(input: {
    readonly worktreeRoot: string;
    readonly expectedWorktreeRoot: string;
  }): Promise<WorktreePathSettingsView>;
}
