import assert from 'node:assert/strict';
import { execFile as execFileCallback } from 'node:child_process';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import { WorktreePathSettings, createWorktreeManager } from '../lib/index.js';

const execFile = promisify(execFileCallback);

async function git(cwd, args) {
  return execFile('git', args, { cwd, encoding: 'utf8', timeout: 30_000, maxBuffer: 1024 * 1024 });
}

async function createRepository(root) {
  await mkdir(root, { recursive: true });
  await git(root, ['init']);
  await git(root, ['config', 'user.email', 'test@example.invalid']);
  await git(root, ['config', 'user.name', 'Test User']);
  await git(root, ['branch', '-M', 'main']);
  await writeFile(path.join(root, 'README.md'), '# fixture\n');
  await git(root, ['add', 'README.md']);
  await git(root, ['commit', '-m', 'initial']);
}

function createDshReader(workspaces) {
  return {
    async getWorkspace(workspaceId) {
      const workspace = workspaces.get(workspaceId);
      return workspace ? { ...workspace } : undefined;
    },
    async getSession() {
      return undefined;
    },
    async listSessions() {
      return [];
    },
    async listWorkspaces() {
      return [...workspaces.values()].map((workspace) => ({ ...workspace }));
    },
    async readWorktreeActivity() {
      return { state: 'idle' };
    },
  };
}

async function canonicalPath(value) {
  const resolved = path.resolve(value);
  try {
    return await realpath(resolved);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    return path.join(await realpath(path.dirname(resolved)), path.basename(resolved));
  }
}

test('path settings normalize relative and absolute roots and retain trusted history', async (t) => {
  const temp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'clutch-path-settings-')));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const dshHome = path.join(temp, 'dsh-home');
  await mkdir(dshHome, { recursive: true });
  const store = new WorktreePathSettings(dshHome);

  assert.deepEqual(await store.read(), { worktreeRoot: '' });
  assert.deepEqual(await store.trustedRoots(), []);

  const relative = await store.update('  worktrees/clutch  ', '');
  assert.deepEqual(relative, { worktreeRoot: path.normalize('worktrees/clutch') });
  assert.deepEqual(await new WorktreePathSettings(dshHome).read(), relative);

  const firstAbsolute = path.join(temp, 'shared-worktrees-a');
  const firstCanonical = await canonicalPath(firstAbsolute);
  const updated = await store.update(firstAbsolute, relative.worktreeRoot);
  assert.equal(updated.worktreeRoot, firstCanonical);
  assert.ok((await store.trustedRoots()).some((root) => root === firstCanonical));

  const secondAbsolute = path.join(temp, 'shared-worktrees-b');
  const secondCanonical = await canonicalPath(secondAbsolute);
  const updatedAgain = await store.update(secondAbsolute, firstCanonical);
  assert.equal(updatedAgain.worktreeRoot, secondCanonical);
  const roots = await store.trustedRoots();
  assert.ok(roots.includes(firstCanonical));
  assert.ok(roots.includes(secondCanonical));

  const remembered = path.join(temp, 'remembered-root');
  await store.rememberRoot(remembered);
  await store.rememberRoot(path.join(temp, 'remembered-root'));
  assert.equal((await store.trustedRoots()).filter((root) => root === path.resolve(remembered)).length, 1);

  await assert.rejects(store.update('other', 'stale'), { code: 'WORKTREE_STATE_CONFLICT' });
  for (const invalid of ['.', '..', '../outside', path.parse(temp).root]) {
    await assert.rejects(store.update(invalid, secondCanonical), { code: 'WORKTREE_PATH_INVALID' });
  }
  const file = path.join(temp, 'plain-file');
  await writeFile(file, 'not a directory');
  await assert.rejects(store.update(file, secondCanonical), { code: 'WORKTREE_PATH_INVALID' });
  await assert.rejects(
    store.update(path.join(dshHome, 'clutch-dsh-worktree', 'inside-plugin'), secondCanonical),
    { code: 'WORKTREE_PATH_INVALID' },
  );
  assert.deepEqual(await store.read(), updatedAgain);
});

test('relative roots stay per repository, absolute roots are shared, and existing Worktrees remain manageable', { timeout: 60_000 }, async (t) => {
  const tempRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), 'clutch-path-integration-')));
  const dshHome = path.join(tempRoot, 'dsh-home');
  await mkdir(dshHome, { recursive: true });
  const repoOne = path.join(tempRoot, 'repo-one');
  const repoTwo = path.join(tempRoot, 'repo-two');
  await createRepository(repoOne);
  await createRepository(repoTwo);
  const workspaces = new Map([
    ['ws_one', { workspaceId: 'ws_one', projectId: 'project_one', rootPath: repoOne }],
    ['ws_two', { workspaceId: 'ws_two', projectId: 'project_two', rootPath: repoTwo }],
  ]);
  const dsh = createDshReader(workspaces);
  const settings = new WorktreePathSettings(dshHome);
  let manager = createWorktreeManager({ dsh, dshHome, worktreePathSettings: settings });
  t.after(async () => {
    await manager.close();
    await rm(tempRoot, { recursive: true, force: true });
  });

  const defaultRecord = await manager.createWorktree({
    workspaceId: 'ws_one',
    branch: 'main',
    newBranch: 'feat-default',
  });
  assert.equal(
    defaultRecord.absolutePath,
    path.join(repoOne, '.agents', 'worktrees', 'clutch', defaultRecord.worktreeId),
  );
  assert.equal((await git(repoOne, ['status', '--porcelain'])).stdout, '');

  const relative = await settings.update('worktrees', '');
  const firstRelative = await manager.createWorktree({
    workspaceId: 'ws_one',
    branch: 'main',
    newBranch: 'feat-relative-one',
  });
  assert.equal(firstRelative.absolutePath, path.join(repoOne, 'worktrees', firstRelative.worktreeId));
  assert.equal(await readFile(path.join(repoOne, 'worktrees', '.gitignore'), 'utf8'), '*\n');
  const secondRelative = await manager.createWorktree({
    workspaceId: 'ws_two',
    branch: 'main',
    newBranch: 'feat-relative-two',
  });
  assert.equal(secondRelative.absolutePath, path.join(repoTwo, 'worktrees', secondRelative.worktreeId));
  assert.equal(await readFile(path.join(repoTwo, 'worktrees', '.gitignore'), 'utf8'), '*\n');
  assert.equal((await git(repoOne, ['status', '--porcelain'])).stdout, '');
  assert.equal((await git(repoTwo, ['status', '--porcelain'])).stdout, '');

  const existingDirectory = path.join(repoOne, 'existing-worktrees');
  await mkdir(existingDirectory);
  await writeFile(path.join(existingDirectory, 'notes.txt'), 'keep my files\n');
  const existingRelative = await settings.update('existing-worktrees', relative.worktreeRoot);
  const existingRecord = await manager.createWorktree({
    workspaceId: 'ws_one',
    branch: 'main',
    newBranch: 'feat-existing-root',
  });
  assert.equal(existingRecord.absolutePath, path.join(existingDirectory, existingRecord.worktreeId));
  assert.equal(await readFile(path.join(existingDirectory, 'notes.txt'), 'utf8'), 'keep my files\n');
  await assert.rejects(readFile(path.join(existingDirectory, '.gitignore'), 'utf8'), { code: 'ENOENT' });

  const absoluteRoot = path.join(tempRoot, 'shared-worktrees');
  const absolute = await settings.update(absoluteRoot, existingRelative.worktreeRoot);
  const firstAbsolute = await manager.createWorktree({
    workspaceId: 'ws_one',
    branch: 'main',
    newBranch: 'feat-absolute-one',
  });
  assert.equal(firstAbsolute.absolutePath, path.join(absolute.worktreeRoot, firstAbsolute.worktreeId));
  const secondAbsolute = await manager.createWorktree({
    workspaceId: 'ws_two',
    branch: 'main',
    newBranch: 'feat-absolute-two',
  });
  assert.equal(secondAbsolute.absolutePath, path.join(absolute.worktreeRoot, secondAbsolute.worktreeId));
  await readFile(path.join(firstAbsolute.absolutePath, 'README.md'), 'utf8');
  await readFile(path.join(secondAbsolute.absolutePath, 'README.md'), 'utf8');

  const next = await settings.update('worktrees/next', absolute.worktreeRoot);
  await manager.close();
  manager = createWorktreeManager({ dsh, dshHome, worktreePathSettings: settings });
  const records = await manager.listWorktrees({ workspaceId: 'ws_one' });
  for (const record of [defaultRecord, firstRelative, firstAbsolute]) {
    assert.ok(records.some((candidate) => candidate.worktreeId === record.worktreeId));
  }
  assert.ok((await manager.listWorktrees({ workspaceId: 'ws_two' })).some(
    (candidate) => candidate.worktreeId === secondRelative.worktreeId,
  ));

  const oldAbsolute = records.find((candidate) => candidate.worktreeId === firstAbsolute.worktreeId);
  assert.ok(oldAbsolute);
  await manager.removeWorktree({
    workspaceId: 'ws_one',
    worktreeId: oldAbsolute.worktreeId,
    mutationToken: oldAbsolute.mutationToken,
  });
  await readFile(path.join(firstRelative.absolutePath, 'README.md'), 'utf8');

  await settings.update(repoOne, next.worktreeRoot);
  await assert.rejects(
    manager.createWorktree({ workspaceId: 'ws_one', branch: 'main', newBranch: 'feat-invalid-root' }),
    { code: 'WORKTREE_PATH_INVALID' },
  );
});
