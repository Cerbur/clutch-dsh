# Pending create intent quarantine

## Problem and decision

An interrupted create can leave a new branch and a partial checkout whose Git registration no longer exists. Default reconciliation correctly refuses to publish a record or infer no effect. A single durable pending marker then blocks later Workspace writes. This design extends the existing cleanup-quarantine seam with explicit create-intent cancellation; it does not relax automatic recovery.

## Interface and safety

- Reuse `recoverWorktrees({ workspaceId, quarantineOperationId, quarantineConfirmed: true })` for create cancellation. The exact ID and explicit human confirmation are required. Ordinary recovery errors advertise the create type, target and branch from the same locked journal. Agent tool definitions do not change.
- Client first opens a confirmation naming the operation, directory and branch, explaining that disk files, branch and native Sessions are retained. Dismissal makes no request. Success resolves the original notification and refreshes only its Workspace with ready content preserved.
- Under the existing cross-process Workspace shard lock, accept only the exact `create-worktree` journal in `recovery-needed`, with matching Workspace identity and no record/binding for its Worktree ID or conflicting managed path. Repository fingerprints in the shard and journal must agree; cancellation never rebinds a repository. No target probes or Git mutations occur, so no repository lock is needed for this intent-only operation.
- Persist the complete original shard in `create-quarantine/<sha256([workspaceId, operationId])>.json`, mode 0600, before retiring intent. File sync must succeed; directory sync uses the existing sidecar compatibility fallback for `EINVAL`, `ENOTSUP`, `EISDIR` and `EPERM` when opening or syncing a directory. Other I/O failures, including `EIO`, still reject cancellation and retain intent. Re-sync a verified existing backup on retry to close the rename-before-directory-sync failure window on filesystems that support directory sync. This follows the package durability invariant; an unsupported directory-sync operation must not permanently block cancellation.
- Clear only this journal and recovery issues matching both operation and Worktree IDs using the existing validated atomic shard write. Preserve all other facts. The backup authenticates idempotent retries after restart; a different pending operation is never cancelled by an old request. Invalid/symlinked backups fail closed.

## Diagnostics and verification

Preserve the original create error/causeCode, stage and bounded process facts through reconciliation and Host/Client JSON projection. Secondary inspection errors have separate fields; ordinary recovery inspection wrappers also preserve causeCode and existing Git facts. Investigate the subprocess path without claiming that the incident was a timeout: its original trigger is unproven.

Use real temporary Git repositories to induce a partial failed create (branch + dangling .git, lost registration), observe the default recovery and Workspace gate, then cancel through the real Remote/Connection seam and create another Worktree. Verify retained bytes/branch, complete backup, no fake record or Session mutation, refusal/ID/workspace/type/phase/concurrency/durability/crash-window/idempotence behavior and healthy checkout recovery. Existing cleanup quarantine remains covered. Run all mandatory package/workspace checks. Native live profile installation/restart is outside this task.
