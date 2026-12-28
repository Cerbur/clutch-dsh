import { Button, SegmentedTabs, Switch, Tag } from '@deepseek-ai/dsh-client-ui-primitives';
import { useId, useState, useSyncExternalStore } from 'react';
import type { WorktreeTranslate } from '../surface/types.js';
import { formatWorktreeViewError } from '../view/worktree-error-copy.js';
import { worktreeDiagnostics } from './diagnostics.js';
import styles from './settings.css';
import { ToolSettings } from './ToolSettings.js';
import { WorktreePathSettings } from './WorktreePathSettings.js';
import type { WorktreePathSettingsManager } from '../../contract/path-settings.js';
import type { WorktreeToolSettingsManager } from '../../contract/tool-settings.js';
import { PluginAttribution } from '../PluginAttribution.js';
import type { SessionPanelPreference } from '../dashboard/session-panel-preference.js';
import type { WorktreeExpandStateStore } from '../view/worktree-expand-state.js';

const noopSubscribe = () => () => {};

export function WorktreeSettings({
  t,
  close,
  manager,
  panelPreference,
  expandState,
}: {
  readonly t: WorktreeTranslate;
  readonly close: () => void;
  readonly manager?: WorktreeToolSettingsManager & Partial<WorktreePathSettingsManager>;
  readonly panelPreference?: SessionPanelPreference;
  readonly expandState?: WorktreeExpandStateStore;
}) {
  const panelVisible = useSyncExternalStore(panelPreference?.subscribe ?? noopSubscribe,
    panelPreference?.getSnapshot ?? (() => true));
  const allowMultipleWorkspaces = useSyncExternalStore(
    expandState?.subscribe ?? noopSubscribe,
    () => expandState?.getSnapshot().allowMultipleWorkspaces === true,
    () => expandState?.getSnapshot().allowMultipleWorkspaces === true,
  );
  const entries = useSyncExternalStore(
    worktreeDiagnostics.subscribe,
    worktreeDiagnostics.getSnapshot,
    worktreeDiagnostics.getSnapshot,
  );
  const canClearHistory = useSyncExternalStore(
    worktreeDiagnostics.subscribe,
    worktreeDiagnostics.canClearHistory,
    worktreeDiagnostics.canClearHistory,
  );
  const [tab, setTab] = useState<'general' | 'errors'>(
    entries.some((entry) => entry.status === 'active' || entry.status === 'reported') ||
      worktreeDiagnostics.hasPendingToast()
      ? 'errors'
      : 'general',
  );
  const id = useId();
  return (
    <section className={styles.settings} data-worktree-settings>
      <div className={styles.settingsTitleRow}>
        <h2 className={styles.settingsTitle}>{t('settings.title')}</h2>
        <PluginAttribution t={t} />
      </div>
      <SegmentedTabs
        label={t('settings.title')}
        className={styles.settingsTabs}
        value={tab}
        onChange={setTab}
        items={[
          {
            value: 'general',
            label: t('settings.general'),
            id: id + 'general',
            panelId: id + 'panel',
          },
          {
            value: 'errors',
            label: t('settings.errors'),
            id: id + 'errors',
            panelId: id + 'panel',
          },
        ]}
      />
      <div
        className={styles.settingsPanel}
        role="tabpanel"
        id={id + 'panel'}
        aria-labelledby={id + tab}
      >
        {tab === 'general' ? (
          <>
            {panelPreference && <section className={styles.toolSettings} data-worktree-panel-settings>
              <div className={styles.toolHeader}>
                <div>
                  <div className={styles.toolTitle}><h3>{t('settings.sessionPanel')}</h3></div>
                  <p>{t('settings.sessionPanelHint')}</p>
                </div>
                <Switch label={t('settings.sessionPanel')} checked={panelVisible}
                  onChange={panelPreference.setVisible} />
              </div>
            </section>}
            {expandState && <section className={styles.toolSettings} data-worktree-expand-settings>
              <div className={styles.toolHeader}>
                <div>
                  <div className={styles.toolTitle}><h3>{t('settings.multiWorkspaceExpand')}</h3></div>
                  <p>{t('settings.multiWorkspaceExpandHint')}</p>
                </div>
                <Switch label={t('settings.multiWorkspaceExpand')} checked={allowMultipleWorkspaces}
                  onChange={expandState.actions.setAllowMultipleWorkspaces} />
              </div>
            </section>}
            {manager?.getWorktreePathSettings && manager?.updateWorktreePathSettings && (
              <WorktreePathSettings manager={manager} t={t} />
            )}
            <ToolSettings manager={manager} scope={{ kind: 'general' }} t={t} />
          </>
        ) : (
          <>
            <div className={styles.settingsToolbar}>
              <p className={styles.settingsHint}>{t('settings.retention')}</p>
              <Button
                className={styles.settingsAction}
                size="sm"
                variant="outline"
                disabled={!canClearHistory}
                onClick={() => worktreeDiagnostics.clearHistory()}
              >
                {t('settings.clearHistory')}
              </Button>
            </div>
            {entries.length === 0 && <p className={styles.settingsEmpty}>{t('settings.empty')}</p>}
            <div className={styles.issueList}>
              {[...entries].reverse().map((entry) => (
                <article key={entry.reportId.sequence} className={styles.issue} data-worktree-diagnostic>
                  <div className={styles.issueHeader}>
                    <h3 className={styles.issueTitle}>
                      {entry.describe?.(t) ?? entry.context ?? t('settings.operation')}
                    </h3>
                    <Tag
                      className={styles.issueStatus}
                      tone={
                        entry.status === 'active'
                          ? 'danger'
                          : entry.status === 'resolved'
                            ? 'quiet'
                            : 'neutral'
                      }
                    >
                      {t(
                        entry.status === 'active'
                          ? 'settings.active'
                          : entry.status === 'reported'
                            ? 'settings.reported'
                            : entry.status === 'inactive'
                              ? 'settings.inactive'
                              : 'settings.resolved',
                      )}
                    </Tag>
                  </div>
                  <p className={styles.issueMessage}>
                    {entry.message?.(t) ??
                      (entry.error === undefined
                        ? entry.text
                        : formatWorktreeViewError(entry.error, t))}
                  </p>
                  {entry.status === 'inactive' && (
                    <p className={styles.settingsHint}>{t('settings.reopen')}</p>
                  )}
                  {entry.actions.length > 0 && (
                    <div className={styles.issueActions}>
                      {entry.actions.map((action, index) => (
                        <Button
                          key={index}
                          className={styles.settingsAction}
                          size="sm"
                          variant="outline"
                          disabled={action.disabled}
                          onClick={() => {
                            if (action.leaveSettings) close();
                            action.onClick();
                          }}
                        >
                          {action.label}
                        </Button>
                      ))}
                    </div>
                  )}
                  {entry.error !== undefined && (
                    <details className={styles.issueDiagnostics}>
                      <summary>{t('settings.diagnostics')}</summary>
                      <pre>
                        {JSON.stringify(
                          {
                            code: entry.error.code,
                            message: entry.error.message,
                            details: entry.error.details,
                          },
                          null,
                          2,
                        )}
                      </pre>
                    </details>
                  )}
                </article>
              ))}
            </div>
          </>
        )}
      </div>
    </section>
  );
}
