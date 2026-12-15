import assert from 'node:assert/strict';
import { execFileSync, execFile } from 'node:child_process';
import process from 'node:process';
import { syncBuiltinESMExports } from 'node:module';
import { promisify } from 'node:util';
import { URL } from 'node:url';
import fs from 'node:fs/promises';
import { mkdtemp, mkdir, readFile, writeFile, rename, readdir, stat, open, symlink, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createWorktreeManager, WorkspaceShardedSidecarRepository, LocalGitAdapter, WorktreeProviderError } from '../lib/index.js';
import { createWorktreeRemoteProjection } from '../lib/host/remote.js';
import { createWorktreeConnectionAdapter } from '../lib/client/worktree-connection.js';

const workspaceId = 'ws_create_recovery';
function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 10_000, maxBuffer: 1024 * 1024 });
}
async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'create-recovery-'));
  const workspaceRoot = path.join(root, 'repo');
  const dshHome = path.join(root, 'home');
  await mkdir(workspaceRoot);
  await mkdir(dshHome);
  git(workspaceRoot, ['init', '-b', 'main']);
  git(workspaceRoot, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'fixture']);
  const dsh = { getWorkspace: async id => id === workspaceId ? { workspaceId, rootPath: workspaceRoot } : undefined };
  const sidecar = new WorkspaceShardedSidecarRepository({ dshHome });
  const adapter = new LocalGitAdapter();
  const manager = createWorktreeManager({ dsh, dshHome, sidecar, git: adapter });
  t.after(() => manager.close());
  const remote = createWorktreeRemoteProjection(manager);
  const client = createWorktreeConnectionAdapter({ async call(channel, endpoint, payload) {
    assert.equal(channel, '/api');
    return { ok: true, value: JSON.parse(JSON.stringify(await remote[endpoint.split('/').at(-1)](payload.args.input))) };
  } });
  t.after(() => client.dispose());
  const create = newBranch => manager.createWorktree({ workspaceId, branch: 'main', newBranch });
  return { root, workspaceRoot, dshHome, dsh, sidecar, adapter, manager, client, create };
}

// Induce the actual failed-create journal through the production transaction. Git
// really creates the branch/checkout; an injected interruption loses registration
// and returns a dangling .git with retained business files, matching the incident.
async function partialCreate(f, inspectFailure = () => {}, inspectionError) {
  const original = f.adapter.createWorktree.bind(f.adapter);
  f.adapter.createWorktree = async (...args) => {
    await original(...args);
    const target = args[1];
    const saved = path.join(f.root, 'saved-partial');
    await rename(target, saved);
    git(f.workspaceRoot, ['worktree', 'prune', '--expire=now']);
    await rename(saved, target);
    await writeFile(path.join(target, 'valuable.txt'), 'must survive\n');
    if (inspectionError) f.adapter.listWorktrees = async () => { throw inspectionError; };
    throw new WorktreeProviderError('GIT_OPERATION_FAILED', 'injected checkout interruption', { causeCode: 'EIO', exitCode: 128 });
  };
  await assert.rejects(f.create('partial'), error => {
    assert.equal(error.code, 'WORKTREE_RECOVERY_REQUIRED');
    inspectFailure(error);
    return true;
  });
  f.adapter.createWorktree = original;
  const before = await f.sidecar.read(workspaceId);
  const pending = before.pendingOperation;
  assert.equal(pending.type, 'create-worktree');
  assert.equal(pending.phase, 'recovery-needed');
  assert.ok(!before.worktrees.some(record => record.worktreeId === pending.worktreeId));
  assert.ok(!git(f.workspaceRoot, ['worktree', 'list', '--porcelain']).includes(pending.targetPath));
  const pointer = await readFile(path.join(pending.targetPath, '.git'), 'utf8');
  await assert.rejects(stat(pointer.trim().slice('gitdir: '.length)), { code: 'ENOENT' });
  assert.equal(git(f.workspaceRoot, ['rev-parse', pending.branch]).trim(), pending.baseCommit);
  return pending;
}


test('unreconciled create retains original cause and process facts through Host/Connection', { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  // Use the connection for the create call as well as cancellation.
  f.create = newBranch => f.client.createWorktree({ workspaceId, branch: 'main', newBranch });
  await partialCreate(f, error => {
    assert.equal(error.details.causeCode, 'EIO');
    assert.match(error.details.cause, /injected checkout interruption/);
    assert.equal(error.details.exitCode, 128);
    assert.equal(error.details.stage, 'reconcile-create-failure');
    assert.equal(error.details.targetExists, true);
    assert.equal(error.details.branchAmbiguous, true);
  });
});



test('create cancellation requires confirmation and exact current Workspace/id/phase without writes', { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  const pending = await partialCreate(f);
  const file = f.sidecar.getShardPath(workspaceId);
  const raw = await readFile(file, 'utf8');
  for (const confirmed of [undefined, false, null, 'true', 1]) {
    await assert.rejects(cancel(f.client, pending.id, { quarantineConfirmed: confirmed }), { code: 'WORKTREE_RECOVERY_REQUIRED' });
    assert.equal(await readFile(file, 'utf8'), raw);
  }
  for (const id of ['', ' ', 'stale', 1, null]) {
    await assert.rejects(cancel(f.client, id), { code: 'WORKTREE_RECOVERY_REQUIRED' });
    assert.equal(await readFile(file, 'utf8'), raw);
  }
  await assert.rejects(cancel(f.client, pending.id, { workspaceId: 'another-workspace' }), { code: 'WORKSPACE_NOT_FOUND' });
  assert.equal(await readFile(file, 'utf8'), raw);
  for (const phase of ['prepared', 'executing', 'verifying']) {
    const changed = JSON.stringify({ ...JSON.parse(raw), pendingOperation: { ...pending, phase } });
    await writeFile(file, changed);
    await assert.rejects(cancel(f.client, pending.id), { code: 'WORKTREE_RECOVERY_REQUIRED' });
    assert.equal(await readFile(file, 'utf8'), changed);
  }
  const snapshot = { ...JSON.parse(raw), pendingOperation: { ...pending, repositoryFingerprint: 'v1-' + '0'.repeat(64) } };
  await writeFile(file, JSON.stringify(snapshot));
  await assert.rejects(cancel(f.client, pending.id), { code: 'WORKTREE_IDENTITY_CHANGED' });
  assert.equal(await readFile(file, 'utf8'), JSON.stringify(snapshot));
});

test('cancel preserves sibling facts, native Sessions and unrelated issues; stale retry cannot retire replacement', { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  const healthy = await f.create('healthy');
  const pending = await partialCreate(f);
  const before = await f.sidecar.read(workspaceId);
  const unrelated = { code: 'WORKTREE_IDENTITY_CHANGED', operationId: 'other-id', worktreeId: healthy.worktreeId, observedAt: pending.startedAt };
  const bindings = [{ workspaceId, worktreeId: healthy.worktreeId, sessionId: 'original-session', status: 'active' }];
  const original = { ...before, bindings, mainInstructions: 'preserve instructions', recoveryIssues: [...before.recoveryIssues, unrelated] };
  const native = path.join(f.dshHome, 'native-session-sentinel.json');
  const nativeText = JSON.stringify({ sessionId: 'original-session', messages: ['untouched'], cwd: healthy.absolutePath });
  await writeFile(native, nativeText);
  await writeFile(f.sidecar.getShardPath(workspaceId), JSON.stringify(original));
  await cancel(f.client, pending.id);
  const after = await f.sidecar.read(workspaceId);
  const { pendingOperation: _pending, recoveryIssues: _issues, revision: _revision, ...stable } = original;
  void _pending; void _issues; void _revision;
  assert.deepEqual(after, { ...stable, revision: String(BigInt(before.revision) + 1n), recoveryIssues: [unrelated] });
  assert.equal(await readFile(native, 'utf8'), nativeText);
  const replacement = { ...after, pendingOperation: { ...pending, id: 'replacement' } };
  await writeFile(f.sidecar.getShardPath(workspaceId), JSON.stringify(replacement));
  await assert.rejects(cancel(f.client, pending.id), { code: 'WORKTREE_RECOVERY_REQUIRED' });
  assert.deepEqual(await f.sidecar.read(workspaceId), replacement);
});

for (const code of ['EIO', 'EINVAL', 'ENOTSUP', 'EISDIR', 'EPERM']) for (const failAt of [1, 2]) {
  test('create quarantine file fsync ' + code + ' failure ' + failAt + ' preserves journal and restarts safely', { timeout: 15_000 }, async t => {
    const f = await fixture(t);
    const pending = await partialCreate(f);
    const file = f.sidecar.getShardPath(workspaceId);
    const raw = await readFile(file, 'utf8');
    const handle = await open(file, 'r');
    const prototype = Object.getPrototypeOf(handle);
    await handle.close();
    const sync = prototype.sync;
    let count = 0;
    const mock = t.mock.method(prototype, 'sync', async function () {
      if ((await this.stat()).isFile() && ++count === failAt) throw Object.assign(new Error('injected ' + code), { code });
      return sync.call(this);
    });
    await assert.rejects(cancel(f.client, pending.id), { code: 'SIDECAR_UNAVAILABLE' });
    mock.mock.restore();
    assert.equal(await readFile(file, 'utf8'), raw);
    await f.manager.close();
    const restarted = createWorktreeManager({ dsh: f.dsh, dshHome: f.dshHome });
    t.after(() => restarted.close());
    await cancel(restarted, pending.id);
    assert.equal((await backups(f))[0].text, raw);
    const after = await f.sidecar.read(workspaceId);
    await cancel(restarted, pending.id);
    assert.deepEqual(await f.sidecar.read(workspaceId), after);
    assert.equal(after.revision, String(BigInt(JSON.parse(raw).revision) + 1n));
    await restarted.createWorktree({ workspaceId, branch: 'main', newBranch: 'after-restart' });
  });
}

test('directory fsync failure after backup rename never clears intent on repeated retry', { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  const pending = await partialCreate(f);
  const file = f.sidecar.getShardPath(workspaceId);
  const raw = await readFile(file, 'utf8');
  const handle = await open(file, 'r');
  const prototype = Object.getPrototypeOf(handle);
  await handle.close();
  const sync = prototype.sync;
  const mock = t.mock.method(prototype, 'sync', async function () {
    const info = await this.stat();
    if (info.isDirectory()) {
      const dir = await stat(path.join(f.dshHome, 'clutch-dsh-worktree', 'create-quarantine')).catch(() => undefined);
      if (dir?.ino === info.ino && dir?.dev === info.dev) throw Object.assign(new Error('directory EIO'), { code: 'EIO' });
    }
    return sync.call(this);
  });
  await assert.rejects(cancel(f.client, pending.id), { code: 'SIDECAR_UNAVAILABLE' });
  assert.equal((await backups(f))[0].text, raw); // rename succeeded; directory durability did not.
  await assert.rejects(cancel(f.client, pending.id), { code: 'SIDECAR_UNAVAILABLE' });
  assert.equal(await readFile(file, 'utf8'), raw);
  mock.mock.restore();
  await cancel(f.client, pending.id);
  assert.equal((await f.sidecar.read(workspaceId)).pendingOperation, undefined);
});

test('create backup symlink and tampering fail closed without touching target', { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  const pending = await partialCreate(f);
  const file = f.sidecar.getShardPath(workspaceId);
  const raw = await readFile(file, 'utf8');
  await cancel(f.client, pending.id);
  const [backup] = await backups(f);
  const sentinel = path.join(f.root, 'sentinel');
  await writeFile(sentinel, 'untouched');
  await rm(backup.path); // Exact fixture-owned backup, verified above.
  await symlink(sentinel, backup.path);
  await writeFile(file, raw);
  await assert.rejects(cancel(f.client, pending.id), { code: 'SIDECAR_UNAVAILABLE' });
  assert.equal(await readFile(sentinel, 'utf8'), 'untouched');
  assert.equal(await readFile(file, 'utf8'), raw);
});

test('independent processes quarantine the same create exactly once', { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  const pending = await partialCreate(f);
  const before = await f.sidecar.read(workspaceId);
  const entry = new URL('../lib/index.js', import.meta.url).href;
  const script = [
    'const { createWorktreeManager } = await import(process.argv[1]);',
    'const [dshHome, rootPath, workspaceId, id] = process.argv.slice(2);',
    'const manager = createWorktreeManager({ dshHome, dsh: { getWorkspace: async () => ({ workspaceId, rootPath }) } });',
    'try { await manager.recoverWorktrees({ workspaceId, quarantineOperationId: id, quarantineConfirmed: true }); } finally { await manager.close(); }',
  ].join('\n');
  const run = () => promisify(execFile)(process.execPath, ['--input-type=module', '-e', script, entry, f.dshHome, f.workspaceRoot, workspaceId, pending.id], { cwd: f.root, timeout: 10_000, maxBuffer: 1024 * 1024 });
  await Promise.all([run(), run()]);
  const after = await f.sidecar.read(workspaceId);
  assert.equal(after.revision, String(BigInt(before.revision) + 1n));
  assert.equal((await backups(f)).length, 1);
  await f.create('after-processes');
});



test('secondary Git inspection failure retains the first create error separately', { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  await partialCreate(f, error => {
    assert.equal(error.details.causeCode, 'EIO');
    assert.match(error.details.cause, /checkout interruption/);
    assert.match(error.details.inspectionCause, /inspection denied/);
    assert.equal(error.details.stage, 'reconcile-create-failure');
  }, new WorktreeProviderError('GIT_OPERATION_FAILED', 'inspection denied', { causeCode: 'EACCES' }));
});

test('healthy registered checkout is recovered after real publication failure, without quarantine', { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  // Journal sync succeeds; publication sync fails after Git really added checkout.
  await f.sidecar.read(workspaceId);
  const probe = path.join(f.dshHome, 'sync-probe');
  const handle = await open(probe, 'w');
  const prototype = Object.getPrototypeOf(handle);
  await handle.close();
  const sync = prototype.sync;
  let count = 0;
  const mock = t.mock.method(prototype, 'sync', async function () {
    if ((await this.stat()).isFile() && ++count === 2) throw Object.assign(new Error('publication EIO'), { code: 'EIO' });
    return sync.call(this);
  });
  await assert.rejects(f.create('recoverable'), { code: 'SIDECAR_UNAVAILABLE' });
  mock.mock.restore();
  const before = await f.sidecar.read(workspaceId);
  assert.equal(before.pendingOperation.type, 'create-worktree');
  assert.equal(before.worktrees.length, 0);
  await assert.rejects(cancel(f.client, before.pendingOperation.id), { code: 'WORKTREE_RECOVERY_REQUIRED' });
  await f.client.recoverWorktrees({ workspaceId });
  const after = await f.sidecar.read(workspaceId);
  assert.equal(after.pendingOperation, undefined);
  assert.equal(after.worktrees.length, 1);
  assert.equal(after.worktrees[0].status, 'active');
  assert.equal(after.worktrees[0].baseCommit, before.pendingOperation.baseCommit);
  assert.ok(git(f.workspaceRoot, ['worktree', 'list', '--porcelain']).includes(before.pendingOperation.targetPath));
});

test('backup creation failure keeps the journal and produces no cancellation receipt', { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  const pending = await partialCreate(f);
  const file = f.sidecar.getShardPath(workspaceId);
  const raw = await readFile(file, 'utf8');
  const write = fs.writeFile;
  // Inject at the filesystem adapter, leaving all transaction/backup code real.
  const mock = t.mock.method(fs, 'writeFile', async (target, ...args) => {
    if (String(target).includes('create-quarantine')) throw Object.assign(new Error('backup denied'), { code: 'EACCES' });
    return write(target, ...args);
  });
  const { syncBuiltinESMExports } = await import('node:module');
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  await assert.rejects(cancel(f.client, pending.id), { code: 'SIDECAR_UNAVAILABLE' });
  assert.equal(await readFile(file, 'utf8'), raw);
  assert.deepEqual(await backups(f), []);
  mock.mock.restore();
  syncBuiltinESMExports();
  await cancel(f.client, pending.id);
});

test('another existing Workspace cannot cancel this create journal', { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  const pending = await partialCreate(f);
  f.dsh.getWorkspace = async id => ({ workspaceId: id, rootPath: f.workspaceRoot });
  const raw = await readFile(f.sidecar.getShardPath(workspaceId), 'utf8');
  await assert.rejects(cancel(f.client, pending.id, { workspaceId: 'ws_other' }), { code: 'WORKTREE_RECOVERY_REQUIRED' });
  assert.equal(await readFile(f.sidecar.getShardPath(workspaceId), 'utf8'), raw);
  assert.equal((await f.sidecar.read('ws_other')).revision, '0');
});

test('create quarantine rejects existing records or bindings rather than discarding managed facts', { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  const pending = await partialCreate(f);
  const file = f.sidecar.getShardPath(workspaceId);
  const before = await f.sidecar.read(workspaceId);
  const record = { workspaceId, worktreeId: pending.worktreeId, absolutePath: pending.targetPath, branch: pending.branch, status: 'active', source: 'plugin' };
  for (const changes of [
    { worktrees: [record] },
    { bindings: [{ workspaceId, worktreeId: pending.worktreeId, sessionId: 'old-session', status: 'detached' }] },
  ]) {
    const raw = JSON.stringify({ ...before, ...changes });
    await writeFile(file, raw);
    await assert.rejects(cancel(f.client, pending.id), { code: 'WORKTREE_RECOVERY_REQUIRED' });
    assert.equal(await readFile(file, 'utf8'), raw);
  }
});



test('recovery inspection errors retain causeCode and Git facts through Connection', { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  const pending = await partialCreate(f);
  f.adapter.listWorktrees = async () => { throw new WorktreeProviderError('GIT_OPERATION_FAILED', 'recovery inspection denied', { causeCode: 'EACCES', gitExitCode: 128 }); };
  await assert.rejects(f.client.recoverWorktrees({ workspaceId }), error => {
    assert.equal(error.code, 'WORKTREE_RECOVERY_REQUIRED');
    assert.equal(error.details.causeCode, 'EACCES');
    assert.equal(error.details.gitExitCode, 128);
    assert.match(error.details.cause, /recovery inspection denied/);
    assert.equal(error.details.stage, 'recover-inspection');
    assert.equal(error.details.quarantineOperationId, pending.id);
    return true;
  });
});

test('a stale cancellation waiting behind a failed replacement create cannot retire its intent', { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  const old = await partialCreate(f);
  await cancel(f.client, old.id);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  const createGit = f.adapter.createWorktree.bind(f.adapter);
  f.adapter.createWorktree = async (...args) => { entered.resolve(); await release.promise; return createGit(...args); };
  const createManaged = f.create;
  f.create = branch => createManaged(branch + '-replacement');
  const replacement = partialCreate(f);
  await entered.promise;
  const stale = assert.rejects(cancel(f.client, old.id), { code: 'WORKTREE_RECOVERY_REQUIRED' });
  release.resolve();
  const pending = await replacement;
  await stale;
  assert.notEqual(pending.id, old.id);
  assert.equal((await f.sidecar.read(workspaceId)).pendingOperation.id, pending.id);
});



for (const code of ['EINVAL', 'ENOTSUP', 'EISDIR', 'EPERM']) for (const stage of ['open', 'sync']) for (const existingBackup of [false, true]) test('create backup directory ' + stage + ' ' + code + ' permits cancellation with ' + (existingBackup ? 'verified existing' : 'new') + ' backup', { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  const pending = await partialCreate(f);
  const file = f.sidecar.getShardPath(workspaceId);
  const raw = await readFile(file, 'utf8');
  if (existingBackup) {
    await cancel(f.client, pending.id);
    await writeFile(file, raw); // Retry with the exact original intent and its verified backup.
  }
  const handle = await open(file, 'r');
  const prototype = Object.getPrototypeOf(handle);
  await handle.close();
  const sync = prototype.sync;
  let directoryFailures = 0;
  let fileSyncs = 0;
  const syncMock = t.mock.method(prototype, 'sync', async function () {
    if ((await this.stat()).isDirectory()) {
      if (stage === 'sync') {
        directoryFailures++;
        throw Object.assign(new Error('directory sync unsupported'), { code });
      }
    } else fileSyncs++;
    return sync.call(this);
  });
  const openOriginal = fs.open;
  const mock = t.mock.method(fs, 'open', async (target, ...args) => {
    if (stage === 'open' && args[0] === 'r' && (await stat(target)).isDirectory()) {
      directoryFailures++;
      throw Object.assign(new Error('directory open unsupported'), { code });
    }
    return openOriginal(target, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  await cancel(f.client, pending.id);
  assert.equal(directoryFailures, 3); // Plugin root, quarantine root and published Workspace shard.
  assert.equal(fileSyncs, 2); // Backup and replacement shard remain strictly file-synced.
  assert.equal((await backups(f))[0].text, raw);
  assert.equal((await f.sidecar.read(workspaceId)).pendingOperation, undefined);
  mock.mock.restore();
  syncBuiltinESMExports();
  syncMock.mock.restore();
  const after = await f.sidecar.read(workspaceId);
  await cancel(f.client, pending.id);
  assert.deepEqual(await f.sidecar.read(workspaceId), after);
  await f.create('after-platform-fallback');
  assert.equal(await readFile(path.join(pending.targetPath, 'valuable.txt'), 'utf8'), 'must survive\n');
  assert.equal(git(f.workspaceRoot, ['rev-parse', pending.branch]).trim(), pending.baseCommit);
});

const cancel = (manager, id, extra = {}) => manager.recoverWorktrees({ workspaceId, quarantineOperationId: id, quarantineConfirmed: true, ...extra });
async function backups(f) {
  const directory = path.join(f.dshHome, 'clutch-dsh-worktree', 'create-quarantine');
  return Promise.all((await readdir(directory)).filter(name => name.endsWith('.json')).map(async name => ({ path: path.join(directory, name), text: await readFile(path.join(directory, name), 'utf8') })));
}

test('partial failed create has an explicit durable escape through Host/Connection without losing files or branch', { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  const pending = await partialCreate(f);
  await assert.rejects(f.client.recoverWorktrees({ workspaceId }), { code: 'WORKTREE_RECOVERY_REQUIRED' });
  await assert.rejects(f.create('blocked'), { code: 'WORKTREE_RECOVERY_REQUIRED' });
  t.diagnostic('Reproduced: dangling .git + existing branch; recovery and subsequent create both blocked');
  const original = await readFile(f.sidecar.getShardPath(workspaceId), 'utf8');
  const pointer = await readFile(path.join(pending.targetPath, '.git'), 'utf8');
  await cancel(f.client, pending.id);
  const after = await f.sidecar.read(workspaceId);
  assert.equal(after.pendingOperation, undefined);
  assert.equal(after.recoveryIssues, undefined);
  assert.deepEqual(after.worktrees, JSON.parse(original).worktrees);
  assert.deepEqual(after.bindings, JSON.parse(original).bindings);
  assert.equal(after.revision, String(BigInt(JSON.parse(original).revision) + 1n));
  const [backup] = await backups(f);
  assert.equal(backup.text, original);
  assert.equal((await stat(backup.path)).mode & 0o777, 0o600);
  await cancel(f.client, pending.id);
  assert.deepEqual(await f.sidecar.read(workspaceId), after);
  await f.create('unblocked');
  assert.equal(await readFile(path.join(pending.targetPath, '.git'), 'utf8'), pointer);
  assert.equal(await readFile(path.join(pending.targetPath, 'valuable.txt'), 'utf8'), 'must survive\n');
  assert.equal(git(f.workspaceRoot, ['rev-parse', pending.branch]).trim(), pending.baseCommit);
});
