import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives';
import type { WorktreeViewError } from '../../view/worktree-view.js';
import type { WorktreeTranslate } from '../types.js';

/** This confirms intent cancellation only; it never describes disk cleanup. */
export function PendingCreateQuarantineDialog({ t, error, pending, onClose, onSubmit }: {
  t: WorktreeTranslate;
  error: WorktreeViewError | undefined;
  pending: boolean;
  onClose: () => void;
  onSubmit: () => void;
}) {
  if (!error) return null;
  return (
    <Modal open title={t('worktree.cancelPendingCreate')}
      description={t('worktree.cancelPendingCreateDescription')}
      closeLabel={t('dialog.cancel')}
      onClose={() => { if (!pending) onClose(); }}
      footer={<>
        <Button variant="outline" disabled={pending} onClick={onClose}>{t('dialog.cancel')}</Button>
        <Button variant="primary" disabled={pending} onClick={onSubmit}>{t('worktree.cancelPendingCreate')}</Button>
      </>}
    >
      <p>{String(error.details?.targetPath ?? '')}</p>
      <p>{String(error.details?.branch ?? '')}</p>
      <p>{String(error.details?.quarantineOperationId ?? '')}</p>
    </Modal>
  );
}
