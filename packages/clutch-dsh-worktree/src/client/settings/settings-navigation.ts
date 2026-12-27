export interface SettingsNavigationService {
  readonly open?: (target: { readonly section: string }) => void;
}

/** Open the Worktree Settings section through DSH 0.4.0-rc.1+'s `settingsNavigation` service. */
export function openWorktreeErrorSettings(
  settingsNavigation?: SettingsNavigationService,
): boolean {
  if (typeof settingsNavigation?.open !== 'function') return false;
  settingsNavigation.open({ section: 'clutch-dsh-worktree' });
  return true;
}
