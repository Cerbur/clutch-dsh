import { Button, Input } from '@deepseek-ai/dsh-client-ui-primitives';
import { useEffect, useRef, useState } from 'react';
import type { WorktreePathSettingsManager } from '../../contract/path-settings.js';
import type { WorktreeTranslate } from '../surface/types.js';
import { worktreeNotifications } from '../surface/notification-center.js';
import { formatWorktreeViewError } from '../view/worktree-error-copy.js';
import { toWorktreeViewError, type ReportId } from '../view/worktree-view-errors.js';
import styles from './settings.css';

/** Global storage directory preference; applies to newly created Worktrees only. */
export function WorktreePathSettings({
  manager,
  t,
}: {
  manager: Partial<WorktreePathSettingsManager>;
  t: WorktreeTranslate;
}) {
  const [value, setValue] = useState<{ saved: string; draft: string }>();
  const [pending, setPending] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string>();
  const alive = useRef(true);
  const busy = useRef(false);
  const generation = useRef(0);
  const reports = useRef<ReportId[]>([]);
  const context = 'Worktree · Storage directory';
  const resolveReports = () => {
    for (const reportId of reports.current.splice(0)) worktreeNotifications.resolve(reportId);
  };

  useEffect(() => {
    alive.current = true;
    const current = ++generation.current;
    let active = true;
    setError(undefined);
    setSaved(false);
    const read = manager.getWorktreePathSettings;
    if (!read) {
      setError(t('settings.worktreeRootLoadFailed'));
      return undefined;
    }
    void read().then(
      (settings) => {
        if (active && alive.current && current === generation.current) {
          resolveReports();
          setValue({ saved: settings.worktreeRoot, draft: settings.worktreeRoot });
        }
      },
      (failure) => {
        if (!active || !alive.current || current !== generation.current) return;
        const view = toWorktreeViewError(failure);
        const { reportId } = worktreeNotifications.reportError(view, { context });
        reports.current.push(reportId);
        setError(formatWorktreeViewError(view, t));
      },
    );
    return () => {
      active = false;
    };
    // The adapter is created once per Client fiber; locale changes do not
    // restart the persisted read.
  }, [manager]);

  useEffect(() => () => {
    alive.current = false;
    generation.current++;
    reports.current = [];
  }, []);

  const save = async (worktreeRoot: string) => {
    if (!value || !manager.updateWorktreePathSettings || busy.current) return;
    busy.current = true;
    const current = generation.current;
    setPending(true);
    setSaved(false);
    setError(undefined);
    try {
      const next = await manager.updateWorktreePathSettings({
        worktreeRoot,
        expectedWorktreeRoot: value.saved,
      });
      if (alive.current && current === generation.current) {
        resolveReports();
        setValue({ saved: next.worktreeRoot, draft: next.worktreeRoot });
        setSaved(true);
      }
    } catch (failure) {
      const view = toWorktreeViewError(failure);
      const { reportId } = worktreeNotifications.reportError(view, {
        context,
        origin: alive.current && current === generation.current ? undefined : 'retired',
      });
      if (alive.current && current === generation.current) {
        reports.current.push(reportId);
        setError(formatWorktreeViewError(view, t));
      }
    } finally {
      if (current === generation.current) {
        busy.current = false;
        if (alive.current) setPending(false);
      }
    }
  };

  return (
    <section className={styles.toolSettings} data-worktree-path-settings>
      <div>
        <div className={styles.toolTitle}><h3>{t('settings.worktreeRoot')}</h3></div>
        <p>{t('settings.worktreeRootHint')}</p>
      </div>
      {value === undefined && error === undefined && (
        <p role="status">{t('settings.worktreeRootLoading')}</p>
      )}
      {value !== undefined && (
        <div className={styles.pathField}>
          <Input
            className={styles.pathInput}
            aria-label={t('settings.worktreeRoot')}
            placeholder={t('settings.worktreeRootPlaceholder')}
            value={value.draft}
            disabled={pending}
            onChange={(event) => {
              setValue({ saved: value.saved, draft: event.currentTarget.value });
              setSaved(false);
              setError(undefined);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                event.preventDefault();
                void save(value.draft);
              }
            }}
          />
          <div className={styles.pathActions}>
            <Button
              size="sm"
              variant="primary"
              disabled={pending || value.draft === value.saved}
              onClick={() => { void save(value.draft); }}
            >
              {t(pending ? 'settings.worktreeRootSaving' : 'settings.worktreeRootSave')}
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={pending || value.saved === ''}
              onClick={() => { void save(''); }}
            >
              {t('settings.worktreeRootReset')}
            </Button>
          </div>
        </div>
      )}
      {saved && <p role="status">{t('settings.worktreeRootSaved')}</p>}
      {error !== undefined && <p role="alert">{error}</p>}
    </section>
  );
}
