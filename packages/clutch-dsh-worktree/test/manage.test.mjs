import assert from 'node:assert/strict';
import { execFile as execFileCallback } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, realpath, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { promisify } from 'node:util';
import { URL, fileURLToPath } from 'node:url';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import {
  LocalGitAdapter,
  SIDECAR_SCHEMA_VERSION,
  CrossProcessMutationLock,
  WorktreeProviderError,
  WorktreeMutationTransaction,
  WorkspaceShardedSidecarRepository,
  createRepositoryFingerprint,
  createWorktreeMutationToken,
  createWorktreeManager,
} from '../lib/index.js';
import { loadWorktreeView } from '../lib/client/view/worktree-view-read.js';
import { requireWorkspaceRoot } from '../lib/manage/manager-support.js';

const execFile = promisify(execFileCallback);

test('shared status filters stale imports and repairs managed stale registrations', async () => {
  await withGitFixture(async ({ workspaceRoot, tempRoot, provider, sidecar }) => {
    const target = path.join(tempRoot, 'status-external');
    await runGit(workspaceRoot, ['worktree', 'add', '-b', 'status-external', target]);
    await runGit(workspaceRoot, ['worktree', 'lock', '--reason', 'keep checkout', target]);
    assert.equal((await provider.listImportCandidates({ workspaceId: 'ws_one' })).length, 1);
    const record = await provider.importWorktree({ workspaceId: 'ws_one', absolutePath: target });
    assert.equal((await provider.listWorktrees({ workspaceId: 'ws_one' }))[0].health, 'ready');
    await runGit(workspaceRoot, ['worktree', 'unlock', target]);
    await rm(path.join(target, '.git'));
    assert.equal((await provider.listWorktrees({ workspaceId: 'ws_one' }))[0].health, 'repair');
    assert.equal((await sidecar.read('ws_one')).worktrees[0].status, 'active');
    assert.equal(record.source, 'external');

    const stale = path.join(tempRoot, 'status-stale');
    await runGit(workspaceRoot, ['worktree', 'add', '-b', 'status-stale', stale]);
    assert.equal((await provider.listImportCandidates({ workspaceId: 'ws_one' })).length, 1);
    await rm(stale, { recursive: true });
    // Preserve an ordinary residual directory: Git reports a prunable registration.
    await mkdir(stale);
    assert.equal((await provider.listImportCandidates({ workspaceId: 'ws_one' })).length, 0);
    await assert.rejects(
      provider.importWorktree({ workspaceId: 'ws_one', absolutePath: stale }),
      { code: 'WORKTREE_IMPORT_INVALID' },
    );
    assert.equal((await sidecar.read('ws_one')).worktrees.length, 1);
    assert.match((await runGit(workspaceRoot, ['worktree', 'list', '--porcelain'])).stdout, /prunable/);
  });
});

test('a Workspace disappearing during a Git history read reports the missing root', async () => {
  await withGitFixture(async ({ workspaceRoot, tempRoot, sidecar, provider }) => {
    const input = { workspaceId: 'ws_one' };
    const record = await provider.createWorktree({ ...input, branch: 'main', newBranch: 'nested-checkout' });
    const read = sidecar.read.bind(sidecar);
    sidecar.read = async (workspaceId) => {
      const snapshot = await read(workspaceId);
      // The Workspace passed the initial root check. Its checkout disappears with it.
      await rename(workspaceRoot, path.join(tempRoot, 'moved-workspace'));
      return snapshot;
    };
    await assert.rejects(provider.listWorktreeCommits({ ...input, worktreeId: record.worktreeId }), {
      code: 'WORKSPACE_ROOT_MISSING', details: { workspaceId: input.workspaceId, rootPath: workspaceRoot },
    });
  });
});

test('loads an imported Workspace Worktree view after its root directory disappears', async () => {
  await withGitFixture(async ({ workspaceRoot, tempRoot, sidecar, provider }) => {
    const imported = {
      ...makeRecord({
        worktreeId: 'wt_missing_workspace_root',
        absolutePath: path.join(tempRoot, 'missing-import'),
      }),
      source: 'external',
      importedAt: new Date().toISOString(),
    };
    const binding = makeBinding({
      worktreeId: imported.worktreeId,
      sessionId: 'session_missing_workspace_root',
    });
    await sidecar.upsertWorktree(imported);
    await sidecar.upsertBinding(binding);
    await rm(workspaceRoot, { recursive: true });

    const snapshotBeforeReads = await sidecar.read('ws_one');
    const view = await loadWorktreeView(provider, 'ws_one');
    assert.deepEqual(
      view.worktrees.map(({ worktreeId, health }) => ({ worktreeId, health })),
      [{ worktreeId: imported.worktreeId, health: 'repair' }],
    );
    assert.deepEqual(view.bindings, [binding]);
    assert.deepEqual(view.branches, []);
    assert.equal(view.mainInstructions, '');
    assert.equal(view.readiness.status, 'workspaceMissing');
    assert.equal(view.readiness.error.code, 'WORKSPACE_ROOT_MISSING');
    assert.equal(view.readiness.error.details?.rootPath, workspaceRoot);
    assert.deepEqual(await sidecar.read('ws_one'), snapshotBeforeReads);

    // Sidecar-backed reads keep projecting indexed facts without the root directory.
    assert.deepEqual(
      (await provider.listWorktrees({ workspaceId: 'ws_one' })).map((record) => record.worktreeId),
      [imported.worktreeId],
    );
    assert.deepEqual(await provider.listBindings({ workspaceId: 'ws_one' }), [binding]);
    assert.equal(
      await provider.getWorktreeInstructions({ workspaceId: 'ws_one', worktreeId: `main:ws_one` }),
      '',
    );

    // Git-dependent reads and mutations name the confirmed-missing root instead of the generic code.
    await expectCode(provider.listBranches({ workspaceId: 'ws_one' }), 'WORKSPACE_ROOT_MISSING');
    await expectCode(
      provider.listImportCandidates({ workspaceId: 'ws_one' }),
      'WORKSPACE_ROOT_MISSING',
    );
    await expectCode(
      provider.createWorktree({ workspaceId: 'ws_one', branch: 'main', newBranch: 'must-stay-rejected' }),
      'WORKSPACE_ROOT_MISSING',
    );
    await expectCode(provider.listWorktrees({ workspaceId: 'ws_unknown' }), 'WORKSPACE_NOT_FOUND');
    assert.deepEqual(await sidecar.read('ws_one'), snapshotBeforeReads);
  });
});

test('keeps WORKSPACE_NOT_FOUND for an unknown Workspace instead of reporting a missing root', async () => {
  await withGitFixture(async ({ provider }) => {
    await expectCode(provider.listWorktrees({ workspaceId: 'ws_unknown' }), 'WORKSPACE_NOT_FOUND');
    await expectCode(provider.listBindings({ workspaceId: 'ws_unknown' }), 'WORKSPACE_NOT_FOUND');
    await expectCode(provider.listBranches({ workspaceId: 'ws_unknown' }), 'WORKSPACE_NOT_FOUND');
    await expectCode(
      provider.getWorktreeInstructions({ workspaceId: 'ws_unknown', worktreeId: 'main:ws_unknown' }),
      'WORKSPACE_NOT_FOUND',
    );
    await assert.rejects(
      loadWorktreeView(provider, 'ws_unknown'),
      (error) => {
        assert.equal(error?.code, 'WORKSPACE_NOT_FOUND');
        assert.equal(error?.details?.workspaceId, 'ws_unknown');
        return true;
      },
    );
  });
});

test('keeps WORKSPACE_NOT_FOUND when a Workspace root is unusable but not confirmed missing', async () => {
  await withGitFixture(async ({ dshHome, tempRoot }) => {
    // 相对 root 无法解析为绝对路径：属于无效 root，不能被当成目录缺失而降级读取。
    const relativeProvider = createWorktreeManager({
      dsh: createDshReader({ rootPath: 'relative/workspace' }),
      dshHome,
    });
    await expectCode(relativeProvider.listWorktrees({ workspaceId: 'ws_one' }), 'WORKSPACE_NOT_FOUND');
    await assert.rejects(
      loadWorktreeView(relativeProvider, 'ws_one'),
      (error) => error?.code === 'WORKSPACE_NOT_FOUND',
    );

    // 缺失或非字符串 root（例如未适配的 Host 形状）必须返回领域错误，而不是未捕获的 Node TypeError。
    const undefinedRootProvider = createWorktreeManager({
      dsh: createDshReader({ rootPath: undefined }),
      dshHome,
    });
    await expectCode(
      undefinedRootProvider.readWorkspaceNavigation({ workspaceId: 'ws_one' }),
      'WORKSPACE_NOT_FOUND',
    );
    await expectCode(
      undefinedRootProvider.createWorktree({ workspaceId: 'ws_one', branch: 'main' }),
      'WORKSPACE_NOT_FOUND',
    );

    // root 存在但不是目录：同样不能被降级读取容忍或报告为目录缺失。
    const fileRoot = path.join(tempRoot, 'root-is-a-file');
    await writeFile(fileRoot, 'not a directory\n');
    const fileProvider = createWorktreeManager({
      dsh: createDshReader({ rootPath: fileRoot }),
      dshHome,
    });
    await assert.rejects(
      fileProvider.listWorktrees({ workspaceId: 'ws_one' }),
      (error) => {
        assert.equal(error?.code, 'WORKSPACE_NOT_FOUND');
        assert.equal(error?.details?.rootPath, fileRoot);
        assert.match(error?.message ?? '', /not a directory/);
        return true;
      },
    );
    await assert.rejects(
      loadWorktreeView(fileProvider, 'ws_one'),
      (error) => error?.code === 'WORKSPACE_NOT_FOUND',
    );
  });
});

test('wraps non-ENOENT Workspace root stat failures with Workspace error details', async () => {
  await withGitFixture(async ({ dshHome, tempRoot }) => {
    const rootParentFile = path.join(tempRoot, 'root-parent-is-file');
    await writeFile(rootParentFile, 'not a directory\n');
    const rootPath = path.join(rootParentFile, 'workspace');
    const provider = createWorktreeManager({
      dsh: createDshReader({ rootPath }),
      dshHome,
    });

    const assertWorkspaceNotFound = (error) => {
      assert.equal(error?.code, 'WORKSPACE_NOT_FOUND');
      assert.equal(error?.details?.workspaceId, 'ws_one');
      assert.equal(error?.details?.rootPath, rootPath);
      assert.equal(error?.details?.causeCode, 'ENOTDIR');
      assert.match(error?.details?.cause ?? '', /ENOTDIR/);
      return true;
    };

    await assert.rejects(provider.listWorktrees({ workspaceId: 'ws_one' }), assertWorkspaceNotFound);
    await assert.rejects(
      requireWorkspaceRoot({ workspaceId: 'ws_one', rootPath }),
      assertWorkspaceNotFound,
    );
  });
});

async function runGit(cwd, args) {
  return execFile('git', args, { cwd, encoding: 'utf8', timeout: 30_000, maxBuffer: 1024 * 1024 });
}

test('explicit fetch updates all remotes without configured local/tag mappings, pruning or sidecar writes', async () => {
  const source = await createGitWorkspace();
  try {
    await runGit(source.workspaceRoot, ['branch', 'incoming']);
    await runGit(source.workspaceRoot, ['tag', 'remote-tag']);
    await withGitFixture(async ({ workspaceRoot, provider, sidecar }) => {
      for (const remote of ['origin', 'upstream']) {
        await runGit(workspaceRoot, ['remote', 'add', remote, source.workspaceRoot]);
        await runGit(workspaceRoot, ['config', '--replace-all', 'remote.' + remote + '.fetch', '+refs/heads/*:refs/heads/injected/*']);
        await runGit(workspaceRoot, ['config', '--add', 'remote.' + remote + '.fetch', '+refs/tags/*:refs/tags/*']);
      }
      await runGit(workspaceRoot, ['config', 'fetch.prune', 'true']);
      await runGit(workspaceRoot, ['config', 'fetch.pruneTags', 'true']);
      await runGit(workspaceRoot, ['tag', 'keep-local-tag']);
      await runGit(workspaceRoot, ['update-ref', 'refs/remotes/origin/stale', 'HEAD']);
      await writeFile(path.join(workspaceRoot, 'README.md'), 'uncommitted edit\n');
      const before = await sidecar.read('ws_one');
      const head = (await runGit(workspaceRoot, ['rev-parse', 'HEAD'])).stdout;
      const rows = await provider.fetchRemoteBranches({ workspaceId: 'ws_one' });
      for (const remote of ['origin', 'upstream']) {
        assert.ok(rows.some((row) => row.name === remote + '/incoming' && row.kind === 'remote'));
      }
      assert.ok(rows.some((row) => row.name === 'origin/stale'));
      assert.equal((await runGit(workspaceRoot, ['for-each-ref', '--format=%(refname)', 'refs/heads/'])).stdout, 'refs/heads/main\n');
      assert.equal((await runGit(workspaceRoot, ['tag', '--list'])).stdout, 'keep-local-tag\n');
      assert.equal((await runGit(workspaceRoot, ['rev-parse', 'HEAD'])).stdout, head);
      assert.equal(await readFile(path.join(workspaceRoot, 'README.md'), 'utf8'), 'uncommitted edit\n');
      assert.deepEqual(await sidecar.read('ws_one'), before);
      await expectCode(provider.fetchRemoteBranches({ workspaceId: 'unknown' }), 'WORKSPACE_NOT_FOUND');
      await provider.close();
    });
  } finally { await rm(source.tempRoot, { recursive: true, force: true }); }
});

test('failed fetch reports a Git error and can be retried after fixing the remote', async () => {
  await withGitFixture(async ({ workspaceRoot, tempRoot, provider }) => {
    await runGit(workspaceRoot, ['remote', 'add', 'origin', path.join(tempRoot, 'missing-remote')]);
    await expectCode(provider.fetchRemoteBranches({ workspaceId: 'ws_one' }), 'GIT_OPERATION_FAILED');
    assert.ok((await provider.listBranches({ workspaceId: 'ws_one' })).some((row) => row.name === 'main'));
    await runGit(workspaceRoot, ['remote', 'set-url', 'origin', workspaceRoot]);
    assert.ok((await provider.fetchRemoteBranches({ workspaceId: 'ws_one' })).some((row) => row.name === 'origin/main'));
    await provider.close();
  });
});

test('instructions persist with acquisition facts, reject stale edits, and follow active bindings', async () => {
  await withGitFixture(async ({ provider, sidecar, dsh, dshHome, workspaceRoot }) => {
    dsh.listWorkspaces = async () => [{ workspaceId: 'ws_one', rootPath: workspaceRoot }];
    const record = await provider.createWorktree({ workspaceId: 'ws_one', branch: 'main', newBranch: 'instructions' });
    assert.equal(record.baseBranch, 'main');
    assert.ok(Number.isFinite(Date.parse(record.createdAt)));
    const input = { workspaceId: 'ws_one', worktreeId: record.worktreeId };
    const mainInput = { workspaceId: 'ws_one', worktreeId: 'main' };
    assert.equal(await provider.getWorktreeInstructions(mainInput), '');
    await provider.updateWorktreeInstructions({
      ...mainInput,
      instructions: 'Use the Workspace root',
      expectedInstructions: '',
    });
    assert.equal(await provider.getWorktreeInstructions({ ...mainInput, worktreeId: 'main:ws_one' }), 'Use the Workspace root');
    const mainRevision = (await sidecar.read('ws_one')).revision;
    await provider.updateWorktreeInstructions({
      ...mainInput,
      instructions: 'Use the Workspace root',
      expectedInstructions: '',
    });
    assert.equal((await sidecar.read('ws_one')).revision, mainRevision);
    await assert.rejects(
      provider.updateWorktreeInstructions({ ...mainInput, instructions: 'stale main', expectedInstructions: '' }),
      { code: 'WORKTREE_STATE_CONFLICT' },
    );
    await assert.rejects(
      provider.updateWorktreeInstructions({ ...mainInput, instructions: 'x'.repeat(32001), expectedInstructions: 'Use the Workspace root' }),
      { code: 'WORKTREE_STATE_CONFLICT' },
    );
    await sidecar.mutate('ws_missing', (snapshot) => ({
      result: undefined,
      snapshot: { ...snapshot, mainInstructions: 'must not be guessed' },
    }));
    dsh.addSession({ sessionId: 'main-session', workspaceId: 'ws_one', cwd: workspaceRoot });
    dsh.addSession({ sessionId: 'bound', workspaceId: 'ws_one', cwd: workspaceRoot });
    dsh.addSession({ sessionId: 'orphan-session', workspaceId: 'ws_missing', cwd: workspaceRoot });
    const beforeDsh = JSON.stringify(await dsh.listSessions());
    assert.equal(await provider.resolveSessionInstructions('unknown-main'), '');
    assert.equal(await provider.resolveSessionInstructions('orphan-session'), '');
    assert.equal(await provider.resolveSessionInstructions('main-session'), 'Use the Workspace root');
    await provider.updateWorktreeInstructions({ ...input, instructions: 'Use tests\n{{literal}}', expectedInstructions: '' });
    const first = await sidecar.read('ws_one');
    await provider.updateWorktreeInstructions({ ...input, instructions: 'Use tests\n{{literal}}', expectedInstructions: '' });
    assert.equal((await sidecar.read('ws_one')).revision, first.revision);
    await assert.rejects(provider.updateWorktreeInstructions({ ...input, instructions: 'stale', expectedInstructions: '' }), { code: 'WORKTREE_STATE_CONFLICT' });
    await assert.rejects(provider.updateWorktreeInstructions({ ...input, instructions: 'x'.repeat(32001), expectedInstructions: '' }), { code: 'WORKTREE_STATE_CONFLICT' });
    assert.equal(await provider.resolveSessionInstructions('unknown-main'), '');
    await sidecar.mutate('ws_one', (snapshot) => ({
      result: undefined,
      snapshot: { ...snapshot, bindings: [{ ...input, sessionId: 'bound', status: 'active' }] },
    }));
    assert.equal(await provider.resolveSessionInstructions('bound'), 'Use tests\n{{literal}}');
    await provider.removeWorktree({ ...input, mutationToken: await mutationTokenFor(provider, 'ws_one', record.worktreeId) });
    assert.equal(await provider.resolveSessionInstructions('bound'), 'Use tests\n{{literal}}');
    const restarted = createWorktreeManager({ dsh, dshHome });
    assert.equal(await restarted.resolveSessionInstructions('bound'), 'Use tests\n{{literal}}');
    await restarted.updateWorktreeInstructions({ ...input, instructions: '', expectedInstructions: 'Use tests\n{{literal}}' });
    // An active Worktree with explicitly empty instructions must not inherit Main.
    assert.equal(await restarted.resolveSessionInstructions('bound'), '');
    await restarted.updateWorktreeInstructions({ ...input, instructions: 'again', expectedInstructions: '' });
    await sidecar.mutate('ws_one', (snapshot) => ({
      result: undefined, snapshot: { ...snapshot, bindings: snapshot.bindings.map((item) => ({ ...item, status: 'detached' })) },
    }));
    assert.equal(await restarted.resolveSessionInstructions('bound'), 'Use the Workspace root');
    assert.equal(JSON.stringify(await dsh.listSessions()), beforeDsh);
    await restarted.forgetWorktree({ ...input, mutationToken: await mutationTokenFor(restarted, 'ws_one', record.worktreeId) });
    await assert.rejects(restarted.updateWorktreeInstructions({ ...input, instructions: 'missing', expectedInstructions: '' }), { code: 'WORKTREE_NOT_FOUND' });
    await restarted.close();
    await provider.close();
  });
});

async function exists(filePath) {
  try {
    await stat(filePath);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

async function waitForFile(filePath, timeoutMs = 2_000) {
  const startedAt = Date.now();
  while (!(await exists(filePath))) {
    if (Date.now() - startedAt >= timeoutMs) {
      throw new Error(`Timed out waiting for ${filePath}`);
    }
    await delay(10);
  }
}

function runSidecarChild({ dshHome, worktreeId, readyFile, delayMs = 0 }) {
  const modulePath = fileURLToPath(new URL('../lib/index.js', import.meta.url));
  const script = `
    import { writeFile } from 'node:fs/promises';
    import path from 'node:path';
    import { setTimeout as delay } from 'node:timers/promises';
    import { WorkspaceShardedSidecarRepository } from ${JSON.stringify(modulePath)};

    const [dshHome, worktreeId, readyFile, delayMs] = process.argv.slice(1);
    const sidecar = new WorkspaceShardedSidecarRepository({ dshHome });
    await sidecar.mutate('ws_one', async (snapshot) => {
      if (readyFile) await writeFile(readyFile, 'ready\\n');
      await delay(Number(delayMs));
      const record = {
        worktreeId,
        workspaceId: 'ws_one',
        absolutePath: path.join(dshHome, 'clutch-dsh-worktree', 'worktree', worktreeId),
        branch: 'feature/' + worktreeId,
        source: 'plugin',
        status: 'active',
      };
      return { result: record, snapshot: { ...snapshot, worktrees: [...snapshot.worktrees, record] } };
    });
  `;
  return execFile(process.execPath, [
    '--input-type=module',
    '-e',
    script,
    dshHome,
    worktreeId,
    readyFile ?? '',
    String(delayMs),
  ], { encoding: 'utf8' });
}

async function createGitWorkspace({ initialCommit = true } = {}) {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'clutch-dsh-worktree-manage-'));
  const dshHome = path.join(tempRoot, 'dsh-home');
  const workspaceRoot = path.join(tempRoot, 'workspace');
  await mkdir(dshHome, { recursive: true });
  await mkdir(workspaceRoot, { recursive: true });

  await runGit(workspaceRoot, ['init']);
  await runGit(workspaceRoot, ['config', 'user.email', 'test@example.invalid']);
  await runGit(workspaceRoot, ['config', 'user.name', 'Test User']);
  await runGit(workspaceRoot, ['branch', '-M', 'main']);
  if (initialCommit) {
    await writeFile(path.join(workspaceRoot, 'README.md'), '# fixture\n');
    await runGit(workspaceRoot, ['add', 'README.md']);
    await runGit(workspaceRoot, ['commit', '-m', 'initial']);
  }

  return { tempRoot, dshHome, workspaceRoot };
}

function createDshReader({
  workspaceId = 'ws_one',
  projectId = 'project_one',
  rootPath,
  sessions = [],
  listWorkspaces = false,
  readWorktreeActivity = async () => ({ state: 'idle' }),
}) {
  const sessionMap = new Map(sessions.map((session) => [session.sessionId, { ...session }]));
  const workspace = { workspaceId, projectId, rootPath };

  const reader = {
    async getWorkspace(requestedWorkspaceId) {
      return requestedWorkspaceId === workspaceId ? { ...workspace } : undefined;
    },
    async getSession(sessionId) {
      const session = sessionMap.get(sessionId);
      return session ? { ...session } : undefined;
    },
    async listSessions() {
      return [...sessionMap.values()].map((session) => ({ ...session }));
    },
    addSession(session) {
      sessionMap.set(session.sessionId, { ...session });
    },
    readWorktreeActivity,
  };
  if (listWorkspaces) {
    reader.listWorkspaces = async () => [{ ...workspace }];
  }
  return reader;
}

async function withGitFixture(callback, options = {}) {
  const fixture = await createGitWorkspace(options);
  try {
    const dsh = createDshReader({ rootPath: fixture.workspaceRoot });
    const sidecar = new WorkspaceShardedSidecarRepository({ dshHome: fixture.dshHome });
    const provider = createWorktreeManager({
      dsh,
      dshHome: fixture.dshHome,
      sidecar,
      idFactory: options.idFactory,
    });
    await callback({ ...fixture, dsh, sidecar, provider });
  } finally {
    await rm(fixture.tempRoot, { recursive: true, force: true });
  }
}

function expectCode(promise, code) {
  return assert.rejects(promise, (error) => error?.code === code);
}

async function mutationTokenFor(provider, workspaceId, worktreeId) {
  const record = (await provider.listWorktrees({ workspaceId }))
    .find((candidate) => candidate.worktreeId === worktreeId);
  assert.equal(typeof record?.mutationToken, 'string');
  return record.mutationToken;
}

function makeRecord({ workspaceId = 'ws_one', worktreeId = 'wt_seed', absolutePath, branch = 'feature/seed' } = {}) {
  return {
    worktreeId,
    workspaceId,
    absolutePath,
    branch,
    source: 'plugin',
    status: 'active',
  };
}

async function addExternalWorktree(workspaceRoot, tempRoot, branch = 'feature/external') {
  const externalPath = path.join(tempRoot, branch.replaceAll('/', '-'));
  await runGit(workspaceRoot, ['branch', branch]);
  await runGit(workspaceRoot, ['worktree', 'add', externalPath, branch]);
  return externalPath;
}

function makeBinding({ workspaceId = 'ws_one', worktreeId = 'wt_seed', sessionId = 'session_seed' } = {}) {
  return { workspaceId, worktreeId, sessionId, status: 'active' };
}

function createPendingSubprocessRuntime() {
  const handles = [];
  let notifyStarted;
  const started = new Promise((resolve) => { notifyStarted = resolve; });
  return {
    handles,
    started,
    async resolveExecutable() {
      return '/execution-world/bin/git';
    },
    spawn(spec) {
      let resolveDone;
      const done = new Promise((resolve) => {
        resolveDone = resolve;
      });
      const finish = () => resolveDone?.({ exitCode: null, signal: 'SIGTERM' });
      const handle = {
        pid: 42,
        stdin: undefined,
        stdout: undefined,
        stderr: undefined,
        collected: {
          stdout: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) },
          stderr: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) },
        },
        done,
        terminated: false,
        terminate() {
          this.terminated = true;
          finish();
        },
        async waitForExit() {
          await done;
          return true;
        },
      };
      spec.signal?.addEventListener('abort', finish, { once: true });
      handles.push(handle);
      notifyStarted();
      return handle;
    },
  };
}

test('manager close aborts and waits for an in-flight default Git operation', { timeout: 5_000 }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'clutch-dsh-manager-lifecycle-'));
  const dshHome = path.join(tempRoot, 'dsh-home');
  const workspaceRoot = path.join(tempRoot, 'workspace');
  await mkdir(dshHome, { recursive: true });
  await mkdir(workspaceRoot, { recursive: true });
  const runtime = createPendingSubprocessRuntime();
  const manager = createWorktreeManager({
    dshHome,
    subprocess: runtime,
    dsh: createDshReader({ rootPath: workspaceRoot }),
  });

  try {
    const operation = manager.listBranches({ workspaceId: 'ws_one' });
    await runtime.started;
    const close = manager.close();

    await assert.rejects(operation);
    await close;
    assert.equal(runtime.handles.length, 1);
    assert.equal(runtime.handles[0].terminated, true);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('initializes an empty Workspace-sharded sidecar without a global index', async () => {
  await withGitFixture(async ({ dshHome, sidecar }) => {
    const snapshot = await sidecar.read('ws_one');

    assert.deepEqual(snapshot, {
      schemaVersion: SIDECAR_SCHEMA_VERSION,
      workspaceId: 'ws_one',
      revision: '0',
      worktrees: [],
      bindings: [],
    });
    assert.equal(await exists(path.join(dshHome, 'clutch-dsh-worktree', 'index.json')), false);
    assert.equal(
      await exists(path.join(dshHome, 'clutch-dsh-worktree', 'workspaces', 'ws_one.json')),
      false,
    );
  });
});

test('reads v1 and v2 sidecars and upgrades the first mutation to v3 atomically', async () => {
  await withGitFixture(async ({ dshHome, sidecar }) => {
    const shardPath = path.join(dshHome, 'clutch-dsh-worktree', 'workspaces', 'ws_one.json');
    await mkdir(path.dirname(shardPath), { recursive: true });

    const legacyRecord = {
      worktreeId: 'wt_legacy_v1',
      workspaceId: 'ws_one',
      absolutePath: path.join(dshHome, 'clutch-dsh-worktree', 'worktree', 'wt_legacy_v1'),
      branch: 'feature/legacy-v1',
      status: 'active',
    };
    await writeFile(shardPath, `${JSON.stringify({
      schemaVersion: 1,
      workspaceId: 'ws_one',
      worktrees: [legacyRecord],
      bindings: [],
    })}\n`);

    const normalized = await sidecar.read('ws_one');
    assert.equal(normalized.schemaVersion, SIDECAR_SCHEMA_VERSION);
    assert.equal(normalized.revision, '0');
    assert.equal(normalized.worktrees[0].source, 'plugin');

    await sidecar.upsertWorktree({
      ...legacyRecord,
      worktreeId: 'wt_legacy_v2',
      absolutePath: path.join(dshHome, 'clutch-dsh-worktree', 'worktree', 'wt_legacy_v2'),
      source: 'plugin',
    });
    const persisted = JSON.parse(await readFile(shardPath, 'utf8'));
    assert.equal(persisted.schemaVersion, SIDECAR_SCHEMA_VERSION);
    assert.equal(typeof persisted.revision, 'string');
    assert.equal('pendingOperation' in persisted, false);

    const v2Record = {
      ...legacyRecord,
      worktreeId: 'wt_legacy_v2',
      absolutePath: path.join(dshHome, 'clutch-dsh-worktree', 'worktree', 'wt_legacy_v2'),
      source: 'plugin',
    };
    await writeFile(shardPath, `${JSON.stringify({
      schemaVersion: 2,
      workspaceId: 'ws_one',
      worktrees: [v2Record],
      bindings: [],
    })}\n`);

    const normalizedV2 = await sidecar.read('ws_one');
    assert.equal(normalizedV2.schemaVersion, SIDECAR_SCHEMA_VERSION);
    assert.equal(normalizedV2.revision, '0');
    assert.deepEqual(normalizedV2.worktrees, [v2Record]);

    await sidecar.upsertWorktree({
      ...v2Record,
      worktreeId: 'wt_legacy_v2_new',
      absolutePath: path.join(dshHome, 'clutch-dsh-worktree', 'worktree', 'wt_legacy_v2_new'),
    });
    const persistedV2 = JSON.parse(await readFile(shardPath, 'utf8'));
    assert.equal(persistedV2.schemaVersion, SIDECAR_SCHEMA_VERSION);
    assert.equal(typeof persistedV2.revision, 'string');
    assert.equal('pendingOperation' in persistedV2, false);
  });
});

test('normalizes transitional raw repository data without exposing it in the read snapshot', async () => {
  await withGitFixture(async ({ dshHome, workspaceRoot, sidecar }) => {
    const identity = (await new LocalGitAdapter().resolveRepositoryIdentity(workspaceRoot)).identity;
    const shardPath = sidecar.getShardPath('ws_one');
    await mkdir(path.dirname(shardPath), { recursive: true });
    await writeFile(shardPath, `${JSON.stringify({
      schemaVersion: 3,
      workspaceId: 'ws_one',
      revision: '0',
      repository: identity,
      worktrees: [],
      bindings: [],
    })}\n`);

    const normalized = await sidecar.read('ws_one');
    assert.equal(normalized.repository, undefined);
    assert.equal(normalized.repositoryFingerprint, createRepositoryFingerprint(identity));

    const beforeMutation = JSON.parse(await readFile(shardPath, 'utf8'));
    assert.deepEqual(beforeMutation.repository, identity);

    await sidecar.upsertWorktree(makeRecord({
      worktreeId: 'wt_transitional_repository',
      absolutePath: path.join(dshHome, 'clutch-dsh-worktree', 'worktree', 'wt_transitional_repository'),
    }));
    const persisted = JSON.parse(await readFile(shardPath, 'utf8'));
    assert.equal('repository' in persisted, false);
    assert.equal(persisted.repositoryFingerprint, createRepositoryFingerprint(identity));
  });
});

test('finalizes a pending create when recovery finds the exact Git Worktree', async () => {
  await withGitFixture(async ({ dshHome, workspaceRoot, provider, sidecar }) => {
    const git = new LocalGitAdapter();
    const identity = await git.resolveRepositoryIdentity(workspaceRoot);
    const worktreeId = 'wt_recover_create';
    const targetPath = path.join(dshHome, 'clutch-dsh-worktree', 'worktree', worktreeId);
    await mkdir(path.dirname(targetPath), { recursive: true });
    await git.createWorktree(workspaceRoot, targetPath, 'main', 'feature/recover-create');
    const baseCommit = await git.resolveCommit(targetPath, 'HEAD');

    const shardPath = sidecar.getShardPath('ws_one');
    await mkdir(path.dirname(shardPath), { recursive: true });
    await writeFile(shardPath, `${JSON.stringify({
      schemaVersion: 3,
      workspaceId: 'ws_one',
      revision: '0',
      repository: identity.identity,
      worktrees: [],
      bindings: [],
      pendingOperation: {
        id: 'op_recover_create',
        type: 'create-worktree',
        phase: 'executing',
        workspaceId: 'ws_one',
        worktreeId,
        targetPath,
        branch: 'feature/recover-create',
        baseRef: 'main',
        repository: identity.identity,
        startedAt: new Date().toISOString(),
      },
    })}\n`);

    await provider.recoverWorktrees({ workspaceId: 'ws_one' });
    const snapshot = await sidecar.read('ws_one');
    assert.equal(snapshot.pendingOperation, undefined);
    assert.deepEqual(snapshot.worktrees, [{
      worktreeId,
      workspaceId: 'ws_one',
      absolutePath: targetPath,
      branch: 'feature/recover-create',
      source: 'plugin',
      createdAt: snapshot.worktrees[0].createdAt,
      baseBranch: 'main',
      baseCommit,
      status: 'active',
    }]);
    const persisted = JSON.parse(await readFile(shardPath, 'utf8'));
    assert.equal('repository' in persisted, false);
    assert.match(persisted.repositoryFingerprint, /^v1-[a-f0-9]{64}$/);
  });
});

test('does not finalize a pending create through a replaced managed-path symlink', async () => {
  await withGitFixture(async ({ dshHome, workspaceRoot, provider, sidecar }) => {
    const git = new LocalGitAdapter();
    const identity = await git.resolveRepositoryIdentity(workspaceRoot);
    const worktreeId = 'wt_recover_replaced_path';
    const targetPath = path.join(dshHome, 'clutch-dsh-worktree', 'worktree', worktreeId);
    const replacementPath = `${targetPath}-replacement`;
    await mkdir(path.dirname(targetPath), { recursive: true });
    await git.createWorktree(workspaceRoot, targetPath, 'main', 'feature/recover-replaced-path');
    await rename(targetPath, replacementPath);
    await symlink(replacementPath, targetPath, 'dir');

    const shardPath = sidecar.getShardPath('ws_one');
    await mkdir(path.dirname(shardPath), { recursive: true });
    await writeFile(shardPath, `${JSON.stringify({
      schemaVersion: 3,
      workspaceId: 'ws_one',
      revision: '0',
      repositoryFingerprint: createRepositoryFingerprint(identity.identity),
      worktrees: [],
      bindings: [],
      pendingOperation: {
        id: 'op_recover_replaced_path',
        type: 'create-worktree',
        phase: 'executing',
        workspaceId: 'ws_one',
        worktreeId,
        targetPath,
        branch: 'feature/recover-replaced-path',
        baseRef: 'main',
        repository: identity.identity,
        startedAt: new Date().toISOString(),
      },
    })}\n`);
    await expectCode(provider.recoverWorktrees({ workspaceId: 'ws_one' }), 'WORKTREE_IDENTITY_CHANGED');
    const snapshot = await sidecar.read('ws_one');
    assert.equal(snapshot.worktrees.length, 0);
    assert.equal(snapshot.pendingOperation.phase, 'recovery-needed');
    assert.equal(await exists(replacementPath), true);
    assert.equal((await stat(targetPath)).isDirectory(), true);
  });
});

test('runs safe pending-operation recovery before serving a Workspace read', async () => {
  const fixture = await createGitWorkspace();
  try {
    const git = new LocalGitAdapter();
    const identity = await git.resolveRepositoryIdentity(fixture.workspaceRoot);
    const worktreeId = 'wt_startup_recovery';
    const targetPath = path.join(fixture.dshHome, 'clutch-dsh-worktree', 'worktree', worktreeId);
    await mkdir(path.dirname(targetPath), { recursive: true });
    await git.createWorktree(fixture.workspaceRoot, targetPath, 'main', 'feature/startup-recovery');

    const sidecar = new WorkspaceShardedSidecarRepository({ dshHome: fixture.dshHome });
    const shardPath = sidecar.getShardPath('ws_one');
    await mkdir(path.dirname(shardPath), { recursive: true });
    await writeFile(shardPath, `${JSON.stringify({
      schemaVersion: 3,
      workspaceId: 'ws_one',
      revision: '0',
      repository: identity.identity,
      worktrees: [],
      bindings: [],
      pendingOperation: {
        id: 'op_startup_recovery',
        type: 'create-worktree',
        phase: 'executing',
        workspaceId: 'ws_one',
        worktreeId,
        targetPath,
        branch: 'feature/startup-recovery',
        baseRef: 'main',
        repository: identity.identity,
        startedAt: new Date().toISOString(),
      },
    })}\n`);

    const provider = createWorktreeManager({
      dsh: createDshReader({ rootPath: fixture.workspaceRoot, listWorkspaces: true }),
      dshHome: fixture.dshHome,
      sidecar,
    });
    const records = await provider.listWorktrees({ workspaceId: 'ws_one' });

    assert.equal(records[0].worktreeId, worktreeId);
    assert.equal(records[0].status, 'active');
    assert.equal((await sidecar.read('ws_one')).pendingOperation, undefined);
  } finally {
    await rm(fixture.tempRoot, { recursive: true, force: true });
  }
});

test('clears a pending create when recovery proves Git had no effect', async () => {
  await withGitFixture(async ({ dshHome, workspaceRoot, provider, sidecar }) => {
    const git = new LocalGitAdapter();
    const identity = await git.resolveRepositoryIdentity(workspaceRoot);
    const worktreeId = 'wt_recover_no_effect';
    const targetPath = path.join(dshHome, 'clutch-dsh-worktree', 'worktree', worktreeId);
    const shardPath = sidecar.getShardPath('ws_one');
    await mkdir(path.dirname(shardPath), { recursive: true });
    await writeFile(shardPath, `${JSON.stringify({
      schemaVersion: 3,
      workspaceId: 'ws_one',
      revision: '0',
      repository: identity.identity,
      worktrees: [],
      bindings: [],
      pendingOperation: {
        id: 'op_recover_no_effect',
        type: 'create-worktree',
        phase: 'prepared',
        workspaceId: 'ws_one',
        worktreeId,
        targetPath,
        branch: 'feature/recover-no-effect',
        baseRef: 'main',
        repository: identity.identity,
        startedAt: new Date().toISOString(),
      },
    })}\n`);

    await provider.recoverWorktrees({ workspaceId: 'ws_one' });
    const snapshot = await sidecar.read('ws_one');
    assert.equal(snapshot.pendingOperation, undefined);
    assert.deepEqual(snapshot.worktrees, []);
    assert.equal((await git.listBranches(workspaceRoot)).includes('feature/recover-no-effect'), false);
  });
});

test('finalizes a pending remove and detaches bindings after Git already removed the Worktree', async () => {
  await withGitFixture(async ({ dsh, dshHome, workspaceRoot, provider, sidecar }) => {
    await runGit(workspaceRoot, ['branch', 'feature/recover-remove']);
    const record = await provider.createWorktree({ workspaceId: 'ws_one', branch: 'feature/recover-remove' });
    dsh.addSession({
      sessionId: 'session_recover_remove',
      workspaceId: 'ws_one',
      projectId: 'project_one',
      cwd: record.absolutePath,
    });
    await provider.bindSession({
      workspaceId: 'ws_one',
      worktreeId: record.worktreeId,
      sessionId: 'session_recover_remove',
    });

    const git = new LocalGitAdapter();
    const identity = await git.resolveRepositoryIdentity(workspaceRoot);
    await git.removeWorktree(workspaceRoot, record.absolutePath);
    const current = await sidecar.read('ws_one');
    const shardPath = sidecar.getShardPath('ws_one');
    await writeFile(shardPath, `${JSON.stringify({
      ...current,
      repository: identity.identity,
      pendingOperation: {
        id: 'op_recover_remove',
        type: 'remove-worktree',
        phase: 'executing',
        workspaceId: 'ws_one',
        worktreeId: record.worktreeId,
        targetPath: record.absolutePath,
        branch: record.branch,
        source: record.source,
        repository: identity.identity,
        startedAt: new Date().toISOString(),
      },
    })}\n`);

    await provider.recoverWorktrees({ workspaceId: 'ws_one' });
    const snapshot = await sidecar.read('ws_one');
    assert.equal(snapshot.pendingOperation, undefined);
    assert.equal(snapshot.worktrees[0].status, 'removed');
    assert.equal(snapshot.bindings[0].status, 'detached');
    assert.equal(await exists(path.join(dshHome, 'clutch-dsh-worktree', 'worktree', record.worktreeId)), false);
  });
});

test('blocks ordinary sidecar mutation while a pending operation needs recovery', async () => {
  await withGitFixture(async ({ dshHome, workspaceRoot, sidecar }) => {
    const git = new LocalGitAdapter();
    const identity = await git.resolveRepositoryIdentity(workspaceRoot);
    const shardPath = sidecar.getShardPath('ws_one');
    await mkdir(path.dirname(shardPath), { recursive: true });
    await writeFile(shardPath, `${JSON.stringify({
      schemaVersion: 3,
      workspaceId: 'ws_one',
      revision: '0',
      repository: identity.identity,
      worktrees: [],
      bindings: [],
      pendingOperation: {
        id: 'op_blocks_mutation',
        type: 'create-worktree',
        phase: 'recovery-needed',
        workspaceId: 'ws_one',
        worktreeId: 'wt_blocks_mutation',
        targetPath: path.join(dshHome, 'clutch-dsh-worktree', 'worktree', 'wt_blocks_mutation'),
        branch: 'feature/blocks-mutation',
        repository: identity.identity,
        startedAt: new Date().toISOString(),
      },
    })}\n`);

    await expectCode(
      sidecar.mutate('ws_one', (snapshot) => ({ result: undefined, snapshot })),
      'WORKTREE_RECOVERY_REQUIRED',
    );
  });
});

test('serializes concurrent sidecar mutations and leaves an atomically replaced shard', async () => {
  await withGitFixture(async ({ dshHome, sidecar }) => {
    const worktreeRoot = path.join(dshHome, 'clutch-dsh-worktree', 'worktree');
    const records = [
      makeRecord({ worktreeId: 'wt_one', absolutePath: path.join(worktreeRoot, 'wt_one') }),
      makeRecord({ worktreeId: 'wt_two', absolutePath: path.join(worktreeRoot, 'wt_two') }),
    ];

    await Promise.all(
      records.map((record) =>
        sidecar.mutate('ws_one', async (snapshot) => {
          await delay(5);
          return {
            result: record,
            snapshot: {
              ...snapshot,
              worktrees: [...snapshot.worktrees, record],
            },
          };
        }),
      ),
    );

    const shardPath = path.join(dshHome, 'clutch-dsh-worktree', 'workspaces', 'ws_one.json');
    const snapshot = JSON.parse(await readFile(shardPath, 'utf8'));
    const workspaceFiles = await readdir(path.dirname(shardPath));

    assert.deepEqual(
      snapshot.worktrees.map((record) => record.worktreeId).sort(),
      ['wt_one', 'wt_two'],
    );
    assert.deepEqual(workspaceFiles, ['ws_one.json']);
  });
});

test('serializes sidecar mutations across independent Node processes without lost updates', async () => {
  await withGitFixture(async ({ dshHome, tempRoot, sidecar }) => {
    const readyFile = path.join(tempRoot, 'first-child-ready');
    const first = runSidecarChild({
      dshHome,
      worktreeId: 'wt_child_one',
      readyFile,
      delayMs: 250,
    });
    await waitForFile(readyFile);
    const second = runSidecarChild({
      dshHome,
      worktreeId: 'wt_child_two',
    });
    await Promise.all([first, second]);

    assert.deepEqual(
      (await sidecar.read('ws_one')).worktrees.map((record) => record.worktreeId).sort(),
      ['wt_child_one', 'wt_child_two'],
    );
  });
});

test('serializes concurrent Git creates and rejects a duplicate checked-out branch', async () => {
  await withGitFixture(async ({ dshHome, workspaceRoot, dsh }) => {
    const first = createWorktreeManager({
      dsh,
      dshHome,
      sidecar: new WorkspaceShardedSidecarRepository({ dshHome }),
      idFactory: () => 'wt_concurrent_one',
    });
    const second = createWorktreeManager({
      dsh,
      dshHome,
      sidecar: new WorkspaceShardedSidecarRepository({ dshHome }),
      idFactory: () => 'wt_concurrent_two',
    });

    const results = await Promise.allSettled([
      first.createWorktree({ workspaceId: 'ws_one', branch: 'main', newBranch: 'feature/concurrent' }),
      second.createWorktree({ workspaceId: 'ws_one', branch: 'main', newBranch: 'feature/concurrent' }),
    ]);
    assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
    const rejected = results.find((result) => result.status === 'rejected');
    assert.equal(rejected?.reason?.code, 'WORKTREE_BRANCH_CONFLICT');
    assert.deepEqual((await new WorkspaceShardedSidecarRepository({ dshHome }).read('ws_one')).worktrees.map(
      (record) => record.branch,
    ), ['feature/concurrent']);
    assert.equal((await runGit(workspaceRoot, ['worktree', 'list', '--porcelain'])).stdout
      .split('\n')
      .filter((line) => line === 'branch refs/heads/feature/concurrent').length, 1);
  });
});

test('reclaims an ownerless stale mutation lock after an interrupted acquisition', async () => {
  await withGitFixture(async ({ dshHome }) => {
    const lock = new CrossProcessMutationLock({
      lockRoot: path.join(dshHome, 'clutch-dsh-worktree', 'locks'),
      acquisitionTimeoutMs: 1_000,
      leaseMs: 25,
      heartbeatMs: 5,
    });
    const lockPath = lock.getLockPath('workspace:ownerless');
    await mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 });
    await mkdir(lockPath, { recursive: false, mode: 0o700 });
    const stale = new Date(Date.now() - 1_000);
    await utimes(lockPath, stale, stale);

    await lock.run('workspace:ownerless', async (handle) => {
      handle.assertHeld();
    });
  });
});

test('rejects a shard whose filename and stored Workspace identity disagree', async () => {
  await withGitFixture(async ({ dshHome, sidecar }) => {
    const shardPath = path.join(dshHome, 'clutch-dsh-worktree', 'workspaces', 'ws_one.json');
    await mkdir(path.dirname(shardPath), { recursive: true });
    await writeFile(
      shardPath,
      `${JSON.stringify({
        schemaVersion: SIDECAR_SCHEMA_VERSION,
        workspaceId: 'ws_other',
        worktrees: [],
        bindings: [],
      })}\n`,
    );

    await expectCode(sidecar.read('ws_one'), 'SIDECAR_CORRUPT');
  });
});

test('rejects a sidecar Worktree path outside the generated DSH Home root', async () => {
  await withGitFixture(async ({ dshHome, provider }) => {
    const shardPath = path.join(dshHome, 'clutch-dsh-worktree', 'workspaces', 'ws_one.json');
    await mkdir(path.dirname(shardPath), { recursive: true });
    await writeFile(
      shardPath,
      `${JSON.stringify({
        schemaVersion: SIDECAR_SCHEMA_VERSION,
        workspaceId: 'ws_one',
        worktrees: [makeRecord({ absolutePath: path.join(dshHome, '..', 'outside', 'wt_path') })],
        bindings: [],
      })}\n`,
    );

    await expectCode(provider.listWorktrees({ workspaceId: 'ws_one' }), 'SIDECAR_CORRUPT');
  });
});

test('repeated identical Worktree upsert is idempotent', async () => {
  await withGitFixture(async ({ sidecar, dshHome }) => {
    const record = makeRecord({
      absolutePath: path.join(dshHome, 'clutch-dsh-worktree', 'worktree', 'wt_seed'),
    });

    assert.deepEqual(await sidecar.upsertWorktree(record), record);
    const shardPath = path.join(dshHome, 'clutch-dsh-worktree', 'workspaces', 'ws_one.json');
    const firstWrite = await readFile(shardPath, 'utf8');
    assert.deepEqual(await sidecar.upsertWorktree(record), record);
    assert.equal(await readFile(shardPath, 'utf8'), firstWrite);
    assert.deepEqual((await sidecar.read('ws_one')).worktrees, [record]);
  });
});

test('preserves compatibility metadata across writes and rejects conflicting upserts', async () => {
  await withGitFixture(async ({ sidecar, dshHome }) => {
    const record = {
      ...makeRecord({ absolutePath: path.join(dshHome, 'clutch-dsh-worktree', 'worktree', 'wt_seed') }),
      instructions: 'preserve only',
      createdAt: '2026-09-10T13:00:52.192Z',
      importedAt: '2026-09-10T18:03:35.694Z',
      baseBranch: 'main',
    };
    await sidecar.upsertWorktree(record);
    assert.deepEqual(await sidecar.upsertWorktree(record), record);
    for (const metadata of [
      { instructions: 'different' }, { createdAt: '2026-09-11T13:00:52.192Z' },
      { importedAt: '2026-09-11T18:03:35.694Z' }, { baseBranch: 'other' },
    ]) {
      await expectCode(sidecar.upsertWorktree({ ...record, ...metadata }), 'SIDECAR_CORRUPT');
    }
    await sidecar.upsertWorktree(makeRecord({
      worktreeId: 'wt_other',
      absolutePath: path.join(dshHome, 'clutch-dsh-worktree', 'worktree', 'wt_other'),
    }));
    const reloaded = new WorkspaceShardedSidecarRepository({ dshHome });
    assert.deepEqual((await reloaded.read('ws_one')).worktrees.find(
      (candidate) => candidate.worktreeId === record.worktreeId,
    ), record);
  });
});

test('prepends new Worktrees in sidecar order and preserves an existing record position', async () => {
  await withGitFixture(async ({ dshHome, sidecar }) => {
    const root = path.join(dshHome, 'clutch-dsh-worktree', 'worktree');
    const first = makeRecord({
      worktreeId: 'wt_first',
      absolutePath: path.join(root, 'wt_first'),
    });
    const second = makeRecord({
      worktreeId: 'wt_second',
      absolutePath: path.join(root, 'wt_second'),
    });

    await sidecar.upsertWorktree(first);
    await sidecar.upsertWorktree(second);
    const multiRecordWrite = await readFile(
      path.join(dshHome, 'clutch-dsh-worktree', 'workspaces', 'ws_one.json'),
      'utf8',
    );
    await sidecar.upsertWorktree(first);
    assert.equal(
      await readFile(path.join(dshHome, 'clutch-dsh-worktree', 'workspaces', 'ws_one.json'), 'utf8'),
      multiRecordWrite,
    );

    assert.deepEqual(
      (await sidecar.read('ws_one')).worktrees.map((record) => record.worktreeId),
      ['wt_second', 'wt_first'],
    );

    const reloaded = new WorkspaceShardedSidecarRepository({ dshHome });
    assert.deepEqual(
      (await reloaded.read('ws_one')).worktrees.map((record) => record.worktreeId),
      ['wt_second', 'wt_first'],
    );
  });
});

test('reorders Worktrees with native insertBefore semantics and survives reload', async () => {
  await withGitFixture(async ({ dshHome, sidecar }) => {
    const root = path.join(dshHome, 'clutch-dsh-worktree', 'worktree');
    const records = ['wt_one', 'wt_two', 'wt_three'].map((worktreeId) =>
      makeRecord({
        worktreeId,
        absolutePath: path.join(root, worktreeId),
      }),
    );
    for (const record of [...records].reverse()) await sidecar.upsertWorktree(record);

    assert.deepEqual(
      await sidecar.insertWorktreeBefore('ws_one', 'wt_one', 'wt_three'),
      ['wt_two', 'wt_one', 'wt_three'],
    );
    assert.deepEqual(
      await sidecar.insertWorktreeBefore('ws_one', 'wt_one'),
      ['wt_two', 'wt_three', 'wt_one'],
    );

    const reloaded = new WorkspaceShardedSidecarRepository({ dshHome });
    assert.deepEqual(
      (await reloaded.read('ws_one')).worktrees.map((record) => record.worktreeId),
      ['wt_two', 'wt_three', 'wt_one'],
    );
  });
});

test('does not rewrite the sidecar for no-op or invalid Worktree moves', async () => {
  await withGitFixture(async ({ dshHome, sidecar }) => {
    const root = path.join(dshHome, 'clutch-dsh-worktree', 'worktree');
    for (const worktreeId of ['wt_one', 'wt_two'].reverse()) {
      await sidecar.upsertWorktree(makeRecord({
        worktreeId,
        absolutePath: path.join(root, worktreeId),
      }));
    }
    const shardPath = path.join(dshHome, 'clutch-dsh-worktree', 'workspaces', 'ws_one.json');
    const before = await readFile(shardPath, 'utf8');

    await sidecar.insertWorktreeBefore('ws_one', 'wt_one', 'wt_two');
    assert.equal(await readFile(shardPath, 'utf8'), before);
    await assert.rejects(
      sidecar.insertWorktreeBefore('ws_one', 'wt_missing', 'wt_one'),
      (error) => error?.code === 'WORKTREE_ORDER_INVALID',
    );
    await assert.rejects(
      sidecar.insertWorktreeBefore('ws_one', 'wt_one', 'wt_missing'),
      (error) => error?.code === 'WORKTREE_ORDER_INVALID',
    );
    assert.equal(await readFile(shardPath, 'utf8'), before);
  });
});

test('rejects relative workspace roots before invoking Git', async () => {
  await withGitFixture(async ({ dshHome }) => {
    const dsh = createDshReader({ rootPath: 'relative/workspace' });
    const provider = createWorktreeManager({ dsh, dshHome, idFactory: () => 'wt_relative' });

    await expectCode(provider.createWorktree({ workspaceId: 'ws_one', branch: 'main' }), 'WORKSPACE_NOT_FOUND');
  });
});

test('rejects a non-Git Workspace', async () => {
  const fixture = await createGitWorkspace();
  const nonGitRoot = path.join(fixture.tempRoot, 'not-a-repository');
  await mkdir(nonGitRoot);
  try {
    const dsh = createDshReader({ rootPath: nonGitRoot });
    const provider = createWorktreeManager({ dsh, dshHome: fixture.dshHome });

    await expectCode(provider.createWorktree({ workspaceId: 'ws_one', branch: 'main' }), 'WORKSPACE_NOT_GIT_REPOSITORY');
  } finally {
    await rm(fixture.tempRoot, { recursive: true, force: true });
  }
});

test('Create readiness propagates Git configuration errors and recovers after repair', async () => {
  await withGitFixture(async ({ provider, workspaceRoot }) => {
    const config = path.join(workspaceRoot, '.git', 'config');
    const original = await readFile(config, 'utf8');
    await writeFile(config, original + '\n[invalid section\n');
    await assert.rejects(loadWorktreeView(provider, 'ws_one'), (error) => {
      assert.equal(error.code, 'GIT_OPERATION_FAILED');
      assert.match(error.details.gitStderr, /bad config line/);
      assert.deepEqual(error.details.gitArgs, ['rev-parse', '--is-inside-work-tree']);
      return true;
    });
    await writeFile(config, original);
    assert.equal((await loadWorktreeView(provider, 'ws_one')).readiness.status, 'ready');
  });
});

test('reports a missing Git executable separately from a non-Git Workspace', async () => {
  await withGitFixture(async ({ dsh, dshHome, workspaceRoot, tempRoot }) => {
    const git = new LocalGitAdapter({ executable: path.join(tempRoot, 'missing-git') });
    const provider = createWorktreeManager({ dsh, dshHome, git });

    await assert.rejects(
      provider.listBranches({ workspaceId: 'ws_one' }),
      (error) => {
        assert.equal(error?.code, 'GIT_NOT_INSTALLED');
        assert.equal(error?.details?.workspaceRoot, workspaceRoot);
        assert.equal(error?.details?.gitExitCode, 'ENOENT');
        assert.deepEqual(error?.details?.gitArgs, ['rev-parse', '--is-inside-work-tree']);
        assert.equal(error?.details?.gitStdout, '');
        assert.equal(error?.details?.gitStderr, '');
        return true;
      },
    );

    await assert.rejects(
      git.removeWorktree(workspaceRoot, path.join(tempRoot, 'missing-worktree')),
      (error) => error?.code === 'GIT_NOT_INSTALLED' && error?.details?.operation === 'remove worktree',
    );
  });
});

test('bounds Git subprocess lifetime and diagnostic output without invoking a shell', async () => {
  await withGitFixture(async ({ workspaceRoot }) => {
    const hangingGit = new LocalGitAdapter({
      executable: process.execPath,
      executableArgs: ['--input-type=module', '-e', 'setTimeout(() => {}, 250)'],
      timeoutMs: 40,
    });
    const startedAt = Date.now();
    await assert.rejects(hangingGit.listBranches(workspaceRoot), (error) => {
      assert.equal(error?.code, 'GIT_OPERATION_FAILED');
      assert.equal(error?.details?.gitTimedOut, true);
      return true;
    });
    assert.ok(Date.now() - startedAt < 2_000);

    const controller = new globalThis.AbortController();
    const abortableGit = new LocalGitAdapter({
      executable: process.execPath,
      executableArgs: ['--input-type=module', '-e', 'setTimeout(() => {}, 250)'],
      timeoutMs: 5_000,
    });
    const pending = abortableGit.listBranches(workspaceRoot, { signal: controller.signal });
    globalThis.setTimeout(() => controller.abort(), 20).unref?.();
    await assert.rejects(pending, (error) => {
      assert.equal(error?.code, 'GIT_OPERATION_FAILED');
      assert.equal(error?.details?.gitAborted, true);
      return true;
    });

    const noisyGit = new LocalGitAdapter({
      executable: process.execPath,
      executableArgs: ['--input-type=module', '-e', "process.stdout.write('x'.repeat(200_000))"],
      maxOutputBytes: 1_024,
    });
    await assert.rejects(noisyGit.listBranches(workspaceRoot), (error) => {
      assert.equal(error?.code, 'GIT_OPERATION_FAILED');
      assert.equal(error?.details?.gitOutputTruncated, true);
      return true;
    });
  });
});

test('rejects a Git repository without an initial commit', async () => {
  await withGitFixture(async ({ provider }) => {
    await expectCode(provider.createWorktree({ workspaceId: 'ws_one', branch: 'main' }), 'WORKTREE_REQUIRES_INITIAL_COMMIT');
  }, { initialCommit: false });
});

test('rejects invalid and already checked-out branches without using force', async () => {
  await withGitFixture(async ({ provider }) => {
    await expectCode(provider.createWorktree({ workspaceId: 'ws_one', branch: 'main' }), 'WORKTREE_BRANCH_CONFLICT');
    await expectCode(provider.createWorktree({ workspaceId: 'ws_one', branch: 'feature name' }), 'GIT_OPERATION_FAILED');
  });
});

test('legacy sidecar creation enforces a new local branch for remote bases', async () => {
  await withGitFixture(async ({ workspaceRoot, dshHome, dsh, sidecar }) => {
    const head = (await runGit(workspaceRoot, ['rev-parse', 'HEAD'])).stdout.trim();
    await runGit(workspaceRoot, ['update-ref', 'refs/remotes/origin/main', head]);
    const legacy = createWorktreeManager({
      dsh, dshHome,
      sidecar: { read: (...args) => sidecar.read(...args), mutate: (...args) => sidecar.mutate(...args) },
    });
    try {
      await expectCode(legacy.createWorktree({ workspaceId: 'ws_one', branch: 'origin/main' }), 'GIT_OPERATION_FAILED');
      const record = await legacy.createWorktree({
        workspaceId: 'ws_one', branch: 'origin/main', newBranch: 'legacy/remote',
      });
      assert.equal(record.baseBranch, 'refs/remotes/origin/main');
      assert.equal(record.baseCommit, head);
      assert.equal((await runGit(record.absolutePath, ['symbolic-ref', '--short', 'HEAD'])).stdout.trim(), 'legacy/remote');
      const sameName = await legacy.createWorktree({
        workspaceId: 'ws_one', branch: 'origin/main', newBranch: 'origin/main',
      });
      assert.equal(sameName.branch, 'origin/main');
      assert.equal(sameName.baseBranch, 'refs/remotes/origin/main');
      assert.equal(sameName.baseCommit, head);
      const before = await sidecar.read('ws_one');
      await expectCode(legacy.createWorktree({
        workspaceId: 'ws_one', branch: 'refs/remotes/origin/main', newBranch: 'origin/main',
      }), 'WORKTREE_BRANCH_CONFLICT');
      assert.deepEqual(await sidecar.read('ws_one'), before);
    } finally {
      await legacy.close();
    }
  });
});

test('creates a new Worktree branch from an already checked-out base branch', async () => {
  await withGitFixture(async ({ provider, workspaceRoot }) => {
    const record = await provider.createWorktree({
      workspaceId: 'ws_one',
      branch: 'main',
      newBranch: 'worktree/main',
    });

    assert.equal(record.branch, 'worktree/main');
    assert.equal(await exists(record.absolutePath), true);
    assert.equal((await runGit(workspaceRoot, ['branch', '--show-current'])).stdout.trim(), 'main');

    const branches = await provider.listBranches({ workspaceId: 'ws_one' });
    assert.deepEqual(
      branches.map((branch) => ({ name: branch.name, checkedOut: branch.checkedOut })),
      [
        { name: 'main', checkedOut: true },
        { name: 'worktree/main', checkedOut: true },
      ],
    );
  });
});

test('marks the containing Git Worktree branch current for an imported subdirectory Workspace', async () => {
  await withGitFixture(async ({ dshHome, workspaceRoot }) => {
    const importedRoot = path.join(workspaceRoot, 'packages', 'nested');
    await mkdir(importedRoot, { recursive: true });
    const gitAdapter = new LocalGitAdapter();
    await gitAdapter.validateRepository(importedRoot);
    assert.equal(await gitAdapter.resolveRepositoryRoot(importedRoot), await realpath(workspaceRoot));

    const provider = createWorktreeManager({
      dsh: createDshReader({ rootPath: importedRoot }),
      dshHome,
    });

    assert.deepEqual(await provider.listBranches({ workspaceId: 'ws_one' }), [
      { name: 'main', ref: 'refs/heads/main', kind: 'local', isCurrent: true, checkedOut: true },
    ]);
  });
});

test('filters the repository root when listing import candidates for a subdirectory Workspace', async () => {
  await withGitFixture(async ({ dshHome, workspaceRoot, tempRoot }) => {
    const importedRoot = path.join(workspaceRoot, 'packages', 'nested');
    await mkdir(importedRoot, { recursive: true });
    await writeFile(path.join(importedRoot, 'tracked.txt'), 'nested workspace\n');
    await runGit(workspaceRoot, ['add', '.']);
    await runGit(workspaceRoot, ['commit', '-m', 'Add nested workspace']);
    const externalPath = await addExternalWorktree(workspaceRoot, tempRoot, 'feature/subdir-candidate');
    const provider = createWorktreeManager({
      dsh: createDshReader({ rootPath: importedRoot }),
      dshHome,
    });

    assert.deepEqual(await provider.listImportCandidates({ workspaceId: 'ws_one' }), [{
      absolutePath: await realpath(externalPath),
      branch: 'feature/subdir-candidate',
    }]);
  });
});

test('reports canonical repository identity and detached Worktree facts', async () => {
  await withGitFixture(async ({ workspaceRoot, tempRoot }) => {
    const git = new LocalGitAdapter();
    const identity = await git.resolveRepositoryIdentity(workspaceRoot);

    assert.equal(identity.identity.topLevel, await realpath(workspaceRoot));
    assert.equal(identity.identity.commonDirectory, await realpath(path.join(workspaceRoot, '.git')));
    assert.match(identity.headCommit, /^[0-9a-f]{40}$/);

    const detachedPath = path.join(tempRoot, 'detached-facts');
    await runGit(workspaceRoot, ['worktree', 'add', '--detach', detachedPath, 'HEAD']);
    const worktrees = await git.listWorktrees(workspaceRoot);
    const canonicalWorkspaceRoot = await realpath(workspaceRoot);
    const canonicalDetachedPath = await realpath(detachedPath);
    const main = worktrees.find((worktree) => path.resolve(worktree.absolutePath) === canonicalWorkspaceRoot);
    const detached = worktrees.find((worktree) => path.resolve(worktree.absolutePath) === canonicalDetachedPath);

    assert.equal(main?.detached, false);
    assert.match(main?.headCommit, /^[0-9a-f]{40}$/);
    assert.equal(detached?.branch, undefined);
    assert.equal(detached?.detached, true);
    assert.equal(detached?.headCommit, identity.headCommit);
  });
});

test('resolves the Git root before reading branch facts for a subdirectory Workspace', async () => {
  await withGitFixture(async ({ dshHome, workspaceRoot }) => {
    const importedRoot = path.join(workspaceRoot, 'packages', 'nested');
    await mkdir(importedRoot, { recursive: true });
    const calls = [];
    const git = {
      async validateRepository(root) {
        calls.push(['validateRepository', root]);
      },
      async resolveRepositoryRoot(root) {
        calls.push(['resolveRepositoryRoot', root]);
        return workspaceRoot;
      },
      async listBranches(root) {
        calls.push(['listBranches', root]);
        assert.equal(root, workspaceRoot);
        return ['main'];
      },
      async listWorktrees(root) {
        calls.push(['listWorktrees', root]);
        assert.equal(root, workspaceRoot);
        return [{ absolutePath: workspaceRoot, branch: 'main' }];
      },
      async createWorktree() {},
      async removeWorktree() {},
    };
    const provider = createWorktreeManager({
      dsh: createDshReader({ rootPath: importedRoot }),
      dshHome,
      git,
    });

    assert.deepEqual(await provider.listBranches({ workspaceId: 'ws_one' }), [
      { name: 'main', isCurrent: true, checkedOut: true },
    ]);
    assert.deepEqual(calls, [
      ['validateRepository', importedRoot],
      ['resolveRepositoryRoot', importedRoot],
      ['listBranches', workspaceRoot],
      ['listWorktrees', workspaceRoot],
    ]);
  });
});

test('uses combined branch checkout facts for a subdirectory Workspace when available', async () => {
  await withGitFixture(async ({ dshHome, workspaceRoot }) => {
    const importedRoot = path.join(workspaceRoot, 'packages', 'nested');
    await mkdir(importedRoot, { recursive: true });
    const calls = [];
    const git = {
      async validateRepository(root) {
        calls.push(['validateRepository', root]);
      },
      async resolveRepositoryRoot(root) {
        calls.push(['resolveRepositoryRoot', root]);
        return workspaceRoot;
      },
      async listBranchesWithWorktreePaths(root) {
        calls.push(['listBranchesWithWorktreePaths', root]);
        assert.equal(root, workspaceRoot);
        return [{ name: 'main', worktreePath: workspaceRoot }];
      },
      async listBranches() {
        throw new Error('legacy branch read should not be called');
      },
      async listWorktrees() {
        throw new Error('legacy worktree read should not be called');
      },
      async createWorktree() {},
      async removeWorktree() {},
    };
    const provider = createWorktreeManager({
      dsh: createDshReader({ rootPath: importedRoot }),
      dshHome,
      git,
    });

    assert.deepEqual(await provider.listBranches({ workspaceId: 'ws_one' }), [
      { name: 'main', isCurrent: true, checkedOut: true },
    ]);
    assert.deepEqual(calls, [
      ['validateRepository', importedRoot],
      ['resolveRepositoryRoot', importedRoot],
      ['listBranchesWithWorktreePaths', workspaceRoot],
    ]);
  });
});

test('preserves the Workspace subdirectory in created Worktree cwd and public path', async () => {
  await withGitFixture(async ({ dshHome, workspaceRoot, sidecar }) => {
    const relativeDirectory = path.join('packages', 'nested');
    const nestedRoot = path.join(workspaceRoot, relativeDirectory);
    await mkdir(nestedRoot, { recursive: true });
    await writeFile(path.join(nestedRoot, 'tracked.txt'), 'nested workspace\n');
    await runGit(workspaceRoot, ['add', '.']);
    await runGit(workspaceRoot, ['commit', '-m', 'Add nested workspace']);
    const dsh = createDshReader({ rootPath: nestedRoot });
    const provider = createWorktreeManager({ dsh, dshHome, sidecar });
    const record = await provider.createWorktree({
      workspaceId: 'ws_one', branch: 'main', newBranch: 'feature/nested-cwd',
    });
    const expectedCwd = path.join(await realpath(workspaceRoot), '.agents', 'worktrees', 'clutch', record.worktreeId, relativeDirectory);
    assert.equal(record.absolutePath, expectedCwd);
    assert.equal(record.gitRootPath, path.dirname(path.dirname(expectedCwd)));
    assert.equal((await provider.listWorktrees({ workspaceId: 'ws_one' }))[0].absolutePath, expectedCwd);
    dsh.addSession({ sessionId: 'nested_session', workspaceId: 'ws_one', cwd: expectedCwd });
    await provider.bindSession({ workspaceId: 'ws_one', worktreeId: record.worktreeId, sessionId: 'nested_session' });
    assert.equal(await provider.resolveRuntimeCwd({ workspaceId: 'ws_one', sessionId: 'nested_session' }), expectedCwd);
    assert.equal((await sidecar.read('ws_one')).worktrees[0].absolutePath, expectedCwd);
    assert.equal((await provider.listWorktrees({ workspaceId: 'ws_one' }))[0].health, 'ready');
    assert.ok(Array.isArray((await provider.listWorktreeCommits({ workspaceId: 'ws_one', worktreeId: record.worktreeId })).commits));
    // Both lifecycle steps must target the checkout root, not the nested cwd.
    await provider.removeWorktree({ workspaceId: 'ws_one', worktreeId: record.worktreeId, mutationToken: await mutationTokenFor(provider, 'ws_one', record.worktreeId) });
    await provider.cleanWorktree({ workspaceId: 'ws_one', worktreeId: record.worktreeId, mutationToken: await mutationTokenFor(provider, 'ws_one', record.worktreeId) });
    await assert.rejects(stat(record.gitRootPath), { code: 'ENOENT' });
    assert.equal((await dsh.getSession('nested_session')).cwd, expectedCwd);
    assert.equal(await provider.resolveRuntimeCwd({ workspaceId: 'ws_one', sessionId: 'nested_session' }), nestedRoot);
  });
});

test('maps imported and legacy Worktrees to a symlinked nested Workspace without rewriting DSH or legacy paths', async () => {
  await withGitFixture(async ({ dshHome, workspaceRoot, tempRoot, sidecar }) => {
    const nested = path.join(workspaceRoot, 'packages', 'nested');
    await mkdir(nested, { recursive: true });
    await writeFile(path.join(nested, 'tracked.txt'), 'nested\n');
    await runGit(workspaceRoot, ['add', '.']);
    await runGit(workspaceRoot, ['commit', '-m', 'Nested fixture']);
    const alias = path.join(tempRoot, 'workspace-alias');
    await symlink(nested, alias, 'dir');
    const dsh = createDshReader({ rootPath: alias });
    const provider = createWorktreeManager({ dsh, dshHome, sidecar });
    const external = await addExternalWorktree(workspaceRoot, tempRoot, 'feature/nested-import');
    const imported = await provider.importWorktree({ workspaceId: 'ws_one', absolutePath: external });
    assert.equal(imported.absolutePath, path.join(await realpath(external), 'packages', 'nested'));
    assert.equal(imported.gitRootPath, await realpath(external));
    assert.deepEqual(await provider.importWorktree({ workspaceId: 'ws_one', absolutePath: external }), imported);
    assert.deepEqual(await provider.listImportCandidates({ workspaceId: 'ws_one' }), []);
    // Emulate a pre-v7 record and its already-bound DSH Session at the Git root.
    await sidecar.mutate('ws_one', (snapshot) => ({
      result: undefined,
      snapshot: { ...snapshot, worktrees: snapshot.worktrees.map(({ gitRootPath, ...record }) => ({ ...record, absolutePath: gitRootPath })) },
    }));
    await sidecar.upsertBinding(makeBinding({ worktreeId: imported.worktreeId, sessionId: 'legacy_nested' }));
    dsh.addSession({ sessionId: 'legacy_nested', workspaceId: 'ws_one', cwd: imported.gitRootPath });
    const before = await sidecar.read('ws_one');
    const projected = (await provider.listWorktrees({ workspaceId: 'ws_one' }))[0];
    assert.equal(projected.absolutePath, imported.absolutePath);
    assert.equal(projected.health, 'ready');
    assert.equal(await provider.resolveRuntimeCwd({ workspaceId: 'ws_one', sessionId: 'legacy_nested' }), imported.absolutePath);
    assert.deepEqual(await sidecar.read('ws_one'), before);
    assert.equal((await dsh.getSession('legacy_nested')).cwd, imported.gitRootPath);
    assert.equal((await provider.importWorktree({ workspaceId: 'ws_one', absolutePath: external })).absolutePath, imported.absolutePath);
    await provider.removeWorktree({ workspaceId: 'ws_one', worktreeId: imported.worktreeId, mutationToken: projected.mutationToken });
  });
});

test('rejects a missing or escaping nested cwd without falling back to the checkout root', async () => {
  await withGitFixture(async ({ dshHome, workspaceRoot, tempRoot, sidecar }) => {
    const nested = path.join(workspaceRoot, 'packages', 'nested');
    await mkdir(nested, { recursive: true });
    await writeFile(path.join(nested, 'tracked.txt'), 'nested\n');
    await runGit(workspaceRoot, ['add', '.']);
    await runGit(workspaceRoot, ['commit', '-m', 'Nested fixture']);
    const dsh = createDshReader({ rootPath: nested });
    const provider = createWorktreeManager({ dsh, dshHome, sidecar });
    const record = await provider.createWorktree({ workspaceId: 'ws_one', branch: 'main', newBranch: 'feature/nested-missing' });
    dsh.addSession({ sessionId: 'missing_nested', workspaceId: 'ws_one', cwd: record.absolutePath });
    await provider.bindSession({ workspaceId: 'ws_one', worktreeId: record.worktreeId, sessionId: 'missing_nested' });
    await rm(record.absolutePath, { recursive: true });
    await expectCode(provider.resolveRuntimeCwd({ workspaceId: 'ws_one', sessionId: 'missing_nested' }), 'WORKTREE_NOT_FOUND');
    const outside = path.join(tempRoot, 'outside');
    await mkdir(outside);
    await symlink(outside, record.absolutePath, 'dir');
    assert.equal((await provider.listWorktrees({ workspaceId: 'ws_one' }))[0].health, 'repair');
    await expectCode(provider.resolveRuntimeCwd({ workspaceId: 'ws_one', sessionId: 'missing_nested' }), 'WORKTREE_NOT_FOUND');
  });
});

test('recovers a captured nested Workspace directory after interrupted create publication', async () => {
  await withGitFixture(async ({ dshHome, workspaceRoot, sidecar }) => {
    const nested = path.join(workspaceRoot, 'packages', 'nested');
    await mkdir(nested, { recursive: true });
    await writeFile(path.join(nested, 'tracked.txt'), 'nested\n');
    await runGit(workspaceRoot, ['add', '.']);
    await runGit(workspaceRoot, ['commit', '-m', 'Nested fixture']);
    const provider = createWorktreeManager({ dsh: createDshReader({ rootPath: nested }), dshHome, sidecar });
    const record = await provider.createWorktree({ workspaceId: 'ws_one', branch: 'main', newBranch: 'feature/nested-recovery' });
    const repository = await new LocalGitAdapter().resolveRepositoryIdentity(nested);
    await sidecar.mutate('ws_one', (snapshot) => ({
      result: undefined,
      snapshot: {
        ...snapshot, worktrees: [],
        pendingOperation: {
          id: 'nested-create-interrupted', type: 'create-worktree', phase: 'executing',
          workspaceId: 'ws_one', worktreeId: record.worktreeId,
          targetPath: record.gitRootPath, workspacePath: record.absolutePath,
          branch: record.branch, baseRef: 'main', baseCommit: record.baseCommit,
          repositoryFingerprint: createRepositoryFingerprint(repository.identity),
          startedAt: record.createdAt,
        },
      },
    }));
    await provider.recoverWorktrees({ workspaceId: 'ws_one' });
    const recovered = await sidecar.read('ws_one');
    assert.equal(recovered.pendingOperation, undefined);
    assert.deepEqual(recovered.worktrees, [record]);
    assert.equal((await provider.listWorktrees({ workspaceId: 'ws_one' }))[0].health, 'ready');
  });
});

test('preserves the nested directory through compatibility create and import stores', async () => {
  await withGitFixture(async ({ dshHome, workspaceRoot, tempRoot, sidecar }) => {
    const nested = path.join(workspaceRoot, 'packages', 'nested');
    await mkdir(nested, { recursive: true });
    await writeFile(path.join(nested, 'tracked.txt'), 'nested\n');
    await runGit(workspaceRoot, ['add', '.']);
    await runGit(workspaceRoot, ['commit', '-m', 'Nested fixture']);
    const provider = createWorktreeManager({
      dsh: createDshReader({ rootPath: nested }), dshHome,
      sidecar: { read: (...args) => sidecar.read(...args), mutate: (...args) => sidecar.mutate(...args) },
    });
    const created = await provider.createWorktree({ workspaceId: 'ws_one', branch: 'main', newBranch: 'feature/nested-compat' });
    assert.equal(created.absolutePath, path.join(created.gitRootPath, 'packages', 'nested'));
    const external = await addExternalWorktree(workspaceRoot, tempRoot, 'feature/nested-compat-import');
    const imported = await provider.importWorktree({ workspaceId: 'ws_one', absolutePath: external });
    assert.equal(imported.absolutePath, path.join(imported.gitRootPath, 'packages', 'nested'));
    assert.deepEqual(await provider.importWorktree({ workspaceId: 'ws_one', absolutePath: external }), imported);
    assert.ok((await provider.listWorktrees({ workspaceId: 'ws_one' })).every((row) => row.health === 'ready'));
  });
});

test('uses the resolved repository root and reports a missing Workspace subdirectory as repair', async () => {
  await withGitFixture(async ({ dshHome, workspaceRoot, sidecar }) => {
    const importedRoot = path.join(workspaceRoot, 'packages', 'nested');
    await mkdir(importedRoot, { recursive: true });
    const record = makeRecord({
      worktreeId: 'wt_subdir_health',
      absolutePath: path.join(dshHome, 'clutch-dsh-worktree', 'worktree', 'wt_subdir_health'),
    });
    await runGit(workspaceRoot, ['worktree', 'add', '-b', record.branch, record.absolutePath]);
    await sidecar.upsertWorktree(record);
    const calls = [];
    const git = {
      async resolveRepositoryRoot(root) {
        calls.push(['resolveRepositoryRoot', root]);
        return workspaceRoot;
      },
      async listWorktrees(root) {
        calls.push(['listWorktrees', root]);
        return root === workspaceRoot ? [{ absolutePath: record.absolutePath, branch: record.branch }] : [];
      },
    };
    const provider = createWorktreeManager({
      dsh: createDshReader({ rootPath: importedRoot }),
      dshHome,
      sidecar,
      git,
    });

    const result = await provider.listWorktrees({ workspaceId: 'ws_one' });
    assert.deepEqual(calls, [
      ['resolveRepositoryRoot', importedRoot],
      ['listWorktrees', workspaceRoot],
    ]);
    assert.equal(result[0].health, 'repair');
    assert.equal(result[0].absolutePath, path.join(record.absolutePath, 'packages', 'nested'));
  });
});

test('reuses the resolved repository root across transaction Git operations', async () => {
  await withGitFixture(async ({ dshHome, workspaceRoot, tempRoot, sidecar }) => {
    const baseGit = new LocalGitAdapter();
    const calls = { resolveRepositoryRoot: 0 };
    const git = {
      validateRepository: (...args) => baseGit.validateRepository(...args),
      async resolveRepositoryRoot(...args) {
        calls.resolveRepositoryRoot += 1;
        return baseGit.resolveRepositoryRoot(...args);
      },
      resolveRepositoryIdentity: (...args) => baseGit.resolveRepositoryIdentity(...args),
      listBranches: (...args) => baseGit.listBranches(...args),
      listWorktrees: (...args) => baseGit.listWorktrees(...args),
      createWorktree: (...args) => baseGit.createWorktree(...args),
      removeWorktree: (...args) => baseGit.removeWorktree(...args),
    };
    const transaction = new WorktreeMutationTransaction({ dshHome, git, sidecar });
    const generatedRoot = path.join(dshHome, 'clutch-dsh-worktree', 'worktree');
    const targetPath = path.join(generatedRoot, 'wt_transaction_root_create');
    await mkdir(generatedRoot, { recursive: true });

    const created = await transaction.create({
      workspaceId: 'ws_one',
      workspaceRoot,
      targetPath,
      worktreeId: 'wt_transaction_root_create',
      baseBranch: 'main',
      newBranch: 'feature/transaction-root-create',
      targetBranch: 'feature/transaction-root-create',
    });
    assert.equal(calls.resolveRepositoryRoot, 0);
    const createdSnapshot = await sidecar.read('ws_one');

    await transaction.remove({
      workspaceId: 'ws_one',
      workspaceRoot,
      worktreeId: created.worktreeId,
      mutationToken: createWorktreeMutationToken(createdSnapshot, created),
    });
    assert.equal(calls.resolveRepositoryRoot, 0);

    const externalPath = await addExternalWorktree(workspaceRoot, tempRoot, 'feature/transaction-root-import');
    await transaction.import({
      workspaceId: 'ws_one',
      workspaceRoot,
      absolutePath: externalPath,
      worktreeId: 'wt_transaction_root_import',
    });
    assert.equal(calls.resolveRepositoryRoot, 0);

    await transaction.recover({ workspaceId: 'ws_one', workspaceRoot });
    assert.equal(calls.resolveRepositoryRoot, 0);
  });
});

test('does not repeat Git preflight before the transactional create path', async () => {
  await withGitFixture(async ({ dsh, dshHome, workspaceRoot, sidecar }) => {
    await runGit(workspaceRoot, ['branch', 'feature/transaction-preflight']);
    const baseGit = new LocalGitAdapter();
    const calls = {
      validateRepository: 0,
      resolveRepositoryIdentity: 0,
      resolveRepositoryRoot: 0,
      listBranches: 0,
      listBranchesWithWorktreePaths: 0,
      listWorktrees: 0,
      createWorktree: 0,
    };
    const git = {
      async validateRepository(...args) {
        calls.validateRepository += 1;
        return baseGit.validateRepository(...args);
      },
      async resolveRepositoryIdentity(...args) {
        calls.resolveRepositoryIdentity += 1;
        return baseGit.resolveRepositoryIdentity(...args);
      },
      async resolveRepositoryRoot(...args) {
        calls.resolveRepositoryRoot += 1;
        return baseGit.resolveRepositoryRoot(...args);
      },
      async listBranches(...args) {
        calls.listBranches += 1;
        return baseGit.listBranches(...args);
      },
      async listBranchesWithWorktreePaths(...args) {
        calls.listBranchesWithWorktreePaths += 1;
        return baseGit.listBranchesWithWorktreePaths(...args);
      },
      async listWorktrees(...args) {
        calls.listWorktrees += 1;
        return baseGit.listWorktrees(...args);
      },
      async createWorktree(...args) {
        calls.createWorktree += 1;
        return baseGit.createWorktree(...args);
      },
      removeWorktree: (...args) => baseGit.removeWorktree(...args),
    };
    const provider = createWorktreeManager({
      dsh,
      dshHome,
      sidecar,
      git,
      idFactory: () => 'wt_transaction_preflight',
    });

    await provider.createWorktree({ workspaceId: 'ws_one', branch: 'feature/transaction-preflight' });
    assert.deepEqual(calls, {
      validateRepository: 1,
      resolveRepositoryIdentity: 1,
      // Pool placement needs the source Git root before transactional validation.
      resolveRepositoryRoot: 1,
      listBranches: 0,
      listBranchesWithWorktreePaths: 1,
      // One preflight includes prunable registrations; one verifies the created Worktree.
      listWorktrees: 2,
      createWorktree: 1,
    });
  });
});

test('keeps injected Git adapters without a root resolver compatible', async () => {
  await withGitFixture(async ({ dshHome, workspaceRoot }) => {
    const baseGit = new LocalGitAdapter();
    const legacyGit = {
      validateRepository: (...args) => baseGit.validateRepository(...args),
      listBranches: (...args) => baseGit.listBranches(...args),
      listWorktrees: (...args) => baseGit.listWorktrees(...args),
      createWorktree: (...args) => baseGit.createWorktree(...args),
      removeWorktree: (...args) => baseGit.removeWorktree(...args),
    };
    const provider = createWorktreeManager({
      dsh: createDshReader({ rootPath: workspaceRoot }),
      dshHome,
      git: legacyGit,
    });

    assert.deepEqual(await provider.listBranches({ workspaceId: 'ws_one' }), [
      { name: 'main', isCurrent: true, checkedOut: true },
    ]);
  });
});

test('retries an occupied pool name but rejects Sidecar storage inside the Workspace', async () => {
  await withGitFixture(async ({ dshHome, workspaceRoot, dsh }) => {
    await runGit(workspaceRoot, ['branch', 'feature/existing']);
    await runGit(workspaceRoot, ['branch', 'feature/inside']);
    const existingId = 'wt_existing';
    const existingPath = path.join(workspaceRoot, '.agents', 'worktrees', 'clutch', existingId);
    await mkdir(existingPath, { recursive: true });
    const existingProvider = createWorktreeManager({
      dsh,
      dshHome,
      idFactory: () => existingId,
    });
    const created = await existingProvider.createWorktree({ workspaceId: 'ws_one', branch: 'feature/existing' });
    assert.equal(created.worktreeId, 'wt_existing_1');
    assert.deepEqual(await readdir(existingPath), []);

    const insideProvider = createWorktreeManager({
      dsh: createDshReader({ rootPath: workspaceRoot }),
      dshHome: workspaceRoot,
      idFactory: () => 'wt_inside',
    });
    await expectCode(
      insideProvider.createWorktree({ workspaceId: 'ws_one', branch: 'feature/inside' }),
      'GIT_OPERATION_FAILED',
    );
  });
});

test('rejects a symlinked DSH Home before creating a Worktree', async () => {
  await withGitFixture(async ({ dshHome, tempRoot, workspaceRoot }) => {
    await runGit(workspaceRoot, ['branch', 'feature/symlink']);
    const linkedHome = path.join(tempRoot, 'dsh-home-link');
    await symlink(dshHome, linkedHome, 'dir');
    const provider = createWorktreeManager({
      dsh: createDshReader({ rootPath: workspaceRoot }),
      dshHome: linkedHome,
      idFactory: () => 'wt_symlink',
    });

    await expectCode(
      provider.createWorktree({ workspaceId: 'ws_one', branch: 'feature/symlink' }),
      'GIT_OPERATION_FAILED',
    );
  });
});

test('retries a reused Worktree ID even when the old record is removed', async () => {
  await withGitFixture(async ({ dshHome, workspaceRoot, provider, sidecar }) => {
    await runGit(workspaceRoot, ['branch', 'feature/reused-id']);
    const worktreeId = 'wt_reused';
    await sidecar.upsertWorktree({
      ...makeRecord({
        worktreeId,
        absolutePath: path.join(dshHome, 'clutch-dsh-worktree', 'worktree', worktreeId),
        branch: 'feature/old',
      }),
      status: 'removed',
    });
    const reusedProvider = createWorktreeManager({
      dsh: createDshReader({ rootPath: workspaceRoot }),
      dshHome,
      sidecar,
      idFactory: () => worktreeId,
    });

    const created = await reusedProvider.createWorktree({ workspaceId: 'ws_one', branch: 'feature/reused-id' });
    assert.equal(created.worktreeId, 'wt_reused_1');
    assert.equal(await exists(path.join(dshHome, 'clutch-dsh-worktree', 'worktree', worktreeId)), false);
    assert.deepEqual((await sidecar.read('ws_one')).worktrees.map((record) => record.worktreeId), [created.worktreeId, worktreeId]);
    void provider;
  });
});

test('creates a generated Worktree and persists only approved relation metadata', async () => {
  await withGitFixture(async ({ dshHome, workspaceRoot, provider, sidecar, dsh }) => {
    await runGit(workspaceRoot, ['branch', 'feature/example']);
    const dshFixturePath = path.join(dshHome, 'dsh-project-session-fixture.json');
    await writeFile(dshFixturePath, '{"title":"DSH-owned","messages":["history"],"cwd":"original"}\n');
    const dshFixtureBefore = await readFile(dshFixturePath);
    const record = await provider.createWorktree({ workspaceId: 'ws_one', branch: 'feature/example' });
    const expectedPath = path.join(await realpath(workspaceRoot), '.agents', 'worktrees', 'clutch', record.worktreeId);

    assert.equal(record.absolutePath, expectedPath);
    assert.match(record.worktreeId, /^wt_[a-f0-9]{12}$/);
    assert.equal(record.source, 'plugin');
    assert.equal(path.isAbsolute(record.absolutePath), true);
    assert.equal(await exists(record.absolutePath), true);
    const snapshot = await sidecar.read('ws_one');
    assert.equal(snapshot.schemaVersion, SIDECAR_SCHEMA_VERSION);
    assert.equal(snapshot.workspaceId, 'ws_one');
    assert.equal(snapshot.revision, '2');
    assert.deepEqual(snapshot.worktrees, [record]);
    assert.deepEqual(snapshot.bindings, []);
    assert.match(snapshot.repositoryFingerprint, /^v1-[a-f0-9]{64}$/);
    assert.equal(snapshot.repository, undefined);
    assert.equal((await provider.listBranches({ workspaceId: 'ws_one' })).find((branch) => branch.name === 'main').checkedOut, true);
    assert.equal((await provider.listBranches({ workspaceId: 'ws_one' })).find((branch) => branch.name === 'feature/example').checkedOut, true);
    assert.deepEqual(await readFile(dshFixturePath), dshFixtureBefore);

    dsh.addSession({
      sessionId: 'session_content',
      workspaceId: 'ws_one',
      projectId: 'project_one',
      cwd: record.absolutePath,
      title: 'must stay in DSH',
      messages: ['not sidecar data'],
    });
    await provider.bindSession({ workspaceId: 'ws_one', worktreeId: record.worktreeId, sessionId: 'session_content' });
    assert.deepEqual(await readFile(dshFixturePath), dshFixtureBefore);
    const sidecarText = await readFile(path.join(dshHome, 'clutch-dsh-worktree', 'workspaces', 'ws_one.json'), 'utf8');
    assert.equal(sidecarText.includes('must stay in DSH'), false);
    assert.equal(sidecarText.includes('messages'), false);
    const saved = JSON.parse(sidecarText);
    assert.equal(Object.hasOwn(saved, 'rootPath'), false);
    const withoutCheckoutPaths = saved.worktrees.map((record) => Object.fromEntries(
      Object.entries(record).filter(([key]) => key !== 'absolutePath' && key !== 'gitRootPath')));
    assert.equal(JSON.stringify({ ...saved, worktrees: withoutCheckoutPaths }).includes(workspaceRoot), false);
    await provider.removeWorktree({
      workspaceId: 'ws_one',
      worktreeId: record.worktreeId,
      mutationToken: await mutationTokenFor(provider, 'ws_one', record.worktreeId),
    });
    assert.deepEqual(await readFile(dshFixturePath), dshFixtureBefore);
  });
});

test('rejects a destructive Worktree action with a stale mutation token', async () => {
  await withGitFixture(async ({ dsh, workspaceRoot, provider, sidecar }) => {
    await runGit(workspaceRoot, ['branch', 'feature/stale-token']);
    const record = await provider.createWorktree({ workspaceId: 'ws_one', branch: 'feature/stale-token' });
    const listed = (await provider.listWorktrees({ workspaceId: 'ws_one' }))[0];
    assert.equal(typeof listed.mutationToken, 'string');

    await sidecar.mutate('ws_one', (snapshot) => ({
      result: undefined,
      snapshot: {
        ...snapshot,
        bindings: [{
          workspaceId: 'ws_one',
          worktreeId: record.worktreeId,
          sessionId: 'detached-history',
          status: 'detached',
        }, ...snapshot.bindings],
      },
    }));

    await expectCode(
      provider.removeWorktree({
        workspaceId: 'ws_one',
        worktreeId: record.worktreeId,
        mutationToken: listed.mutationToken,
      }),
      'WORKTREE_STATE_CONFLICT',
    );
    assert.equal(await exists(record.absolutePath), true);
    assert.equal((await sidecar.read('ws_one')).worktrees[0].status, 'active');
    void dsh;
  });
});

test('rejects a destructive Worktree action when its mutation token is omitted', async () => {
  await withGitFixture(async ({ workspaceRoot, provider, sidecar }) => {
    await runGit(workspaceRoot, ['branch', 'feature/missing-token']);
    const record = await provider.createWorktree({ workspaceId: 'ws_one', branch: 'feature/missing-token' });

    await expectCode(
      provider.removeWorktree({ workspaceId: 'ws_one', worktreeId: record.worktreeId }),
      'WORKTREE_STATE_CONFLICT',
    );
    assert.equal(await exists(record.absolutePath), true);
    assert.equal((await sidecar.read('ws_one')).worktrees[0].status, 'active');
  });
});

test('refuses to remove a Worktree after its registered path is replaced', async () => {
  await withGitFixture(async ({ dshHome, workspaceRoot, provider, sidecar, tempRoot }) => {
    await runGit(workspaceRoot, ['branch', 'feature/replaced-path']);
    const record = await provider.createWorktree({ workspaceId: 'ws_one', branch: 'feature/replaced-path' });
    const mutationToken = await mutationTokenFor(provider, 'ws_one', record.worktreeId);
    const replacement = path.join(tempRoot, 'replacement-directory');
    await rename(record.absolutePath, replacement);
    await symlink(replacement, record.absolutePath, 'dir');

    await provider.removeWorktree({
      workspaceId: 'ws_one',
      worktreeId: record.worktreeId,
      mutationToken,
    });
    const archivedToken = await mutationTokenFor(provider, 'ws_one', record.worktreeId);
    await expectCode(
      provider.cleanWorktree({
        workspaceId: 'ws_one',
        worktreeId: record.worktreeId,
        mutationToken: archivedToken,
      }),
      'WORKTREE_IDENTITY_CHANGED',
    );
    assert.equal((await sidecar.read('ws_one')).worktrees[0].status, 'removed');
    assert.equal((await sidecar.read('ws_one')).worktrees[0].diskCleanup, undefined);
    assert.equal(await exists(replacement), true);
    void dshHome;
  });
});

test('rejects a destructive action when the Workspace repository identity changes', async () => {
  await withGitFixture(async ({ dsh, dshHome, workspaceRoot, provider, sidecar, tempRoot }) => {
    await runGit(workspaceRoot, ['branch', 'feature/repository-change']);
    const record = await provider.createWorktree({ workspaceId: 'ws_one', branch: 'feature/repository-change' });
    const mutationToken = await mutationTokenFor(provider, 'ws_one', record.worktreeId);
    await new LocalGitAdapter().removeWorktree(workspaceRoot, record.absolutePath);

    const otherRoot = path.join(tempRoot, 'other-repository');
    await mkdir(otherRoot, { recursive: true });
    await runGit(otherRoot, ['init']);
    await runGit(otherRoot, ['config', 'user.email', 'test@example.invalid']);
    await runGit(otherRoot, ['config', 'user.name', 'Test User']);
    await runGit(otherRoot, ['branch', '-M', 'main']);
    await writeFile(path.join(otherRoot, 'README.md'), '# other\n');
    await runGit(otherRoot, ['add', 'README.md']);
    await runGit(otherRoot, ['commit', '-m', 'initial']);

    const originalGetWorkspace = dsh.getWorkspace;
    dsh.getWorkspace = async (workspaceId) => {
      const current = await originalGetWorkspace(workspaceId);
      return current === undefined ? undefined : { ...current, rootPath: otherRoot };
    };

    await provider.removeWorktree({
      workspaceId: 'ws_one',
      worktreeId: record.worktreeId,
      mutationToken,
    });
    const archivedToken = await mutationTokenFor(provider, 'ws_one', record.worktreeId);
    await expectCode(
      provider.cleanWorktree({
        workspaceId: 'ws_one',
        worktreeId: record.worktreeId,
        mutationToken: archivedToken,
      }),
      'WORKTREE_IDENTITY_CHANGED',
    );
    assert.equal((await sidecar.read('ws_one')).worktrees[0].status, 'removed');
    assert.equal(await exists(path.join(dshHome, 'clutch-dsh-worktree', 'worktree', record.worktreeId)), false);
  });
});

test('lists only unmanaged branch-attached external Worktrees in Git list order', async () => {
  await withGitFixture(async ({ provider, workspaceRoot, tempRoot }) => {
    const externalPath = await addExternalWorktree(workspaceRoot, tempRoot, 'feature/external');
    const detachedPath = path.join(tempRoot, 'detached');
    await runGit(workspaceRoot, ['worktree', 'add', '--detach', detachedPath, 'HEAD']);
    await runGit(workspaceRoot, ['branch', 'feature/plugin']);
    await provider.createWorktree({ workspaceId: 'ws_one', branch: 'feature/plugin' });

    assert.deepEqual(await provider.listImportCandidates({ workspaceId: 'ws_one' }), [
      { absolutePath: await realpath(externalPath), branch: 'feature/external' },
    ]);
  });
});

test('imports an external Worktree without mutating Git or its directory and is idempotent', async () => {
  await withGitFixture(async ({ provider, workspaceRoot, tempRoot, sidecar }) => {
    const externalPath = await addExternalWorktree(workspaceRoot, tempRoot);
    const directoryBefore = await readFile(path.join(externalPath, 'README.md'));
    const gitBefore = (await runGit(workspaceRoot, ['worktree', 'list', '--porcelain'])).stdout;

    const imported = await provider.importWorktree({ workspaceId: 'ws_one', absolutePath: externalPath });
    assert.ok(Number.isFinite(Date.parse(imported.importedAt)));
    assert.deepEqual(imported, {
      worktreeId: imported.worktreeId,
      importedAt: imported.importedAt,
      workspaceId: 'ws_one',
      absolutePath: await realpath(externalPath),
      branch: 'feature/external',
      source: 'external',
      status: 'active',
    });
    assert.deepEqual(await readFile(path.join(externalPath, 'README.md')), directoryBefore);
    assert.equal((await runGit(workspaceRoot, ['worktree', 'list', '--porcelain'])).stdout, gitBefore);
    assert.deepEqual(
      await provider.importWorktree({ workspaceId: 'ws_one', absolutePath: externalPath }),
      imported,
    );
    assert.equal((await sidecar.read('ws_one')).worktrees.length, 1);
  });
});

test('prepends Worktrees created and imported through the compatibility path', async () => {
  await withGitFixture(async ({ dsh, dshHome, tempRoot, workspaceRoot, sidecar }) => {
    await runGit(workspaceRoot, ['branch', 'feature/legacy-create-one']);
    await runGit(workspaceRoot, ['branch', 'feature/legacy-create-two']);
    const firstExternalPath = await addExternalWorktree(workspaceRoot, tempRoot, 'feature/legacy-import-one');
    const secondExternalPath = await addExternalWorktree(workspaceRoot, tempRoot, 'feature/legacy-import-two');
    const ids = [
      'wt_legacy_create_one',
      'wt_legacy_create_two',
      'wt_legacy_import_one',
      'wt_legacy_import_two',
    ];
    const legacySidecar = {
      read: (...args) => sidecar.read(...args),
      mutate: (...args) => sidecar.mutate(...args),
      insertWorktreeBefore: (...args) => sidecar.insertWorktreeBefore(...args),
    };
    const provider = createWorktreeManager({
      dsh,
      dshHome,
      sidecar: legacySidecar,
      idFactory: () => ids.shift(),
    });

    const created = await provider.createWorktree({
      workspaceId: 'ws_one',
      branch: ' feature/legacy-create-one ',
    });
    assert.equal(created.baseBranch, 'feature/legacy-create-one');
    assert.ok(Number.isFinite(Date.parse(created.createdAt)));
    const secondCreated = await provider.createWorktree({
      workspaceId: 'ws_one',
      branch: 'feature/legacy-create-two',
    });
    assert.deepEqual(
      (await sidecar.read('ws_one')).worktrees.map((record) => record.worktreeId),
      [secondCreated.worktreeId, created.worktreeId],
    );
    const imported = await provider.importWorktree({
      workspaceId: 'ws_one',
      absolutePath: firstExternalPath,
    });
    const secondImported = await provider.importWorktree({
      workspaceId: 'ws_one',
      absolutePath: secondExternalPath,
    });

    assert.deepEqual(
      (await sidecar.read('ws_one')).worktrees.map((record) => record.worktreeId),
      [secondImported.worktreeId, imported.worktreeId, secondCreated.worktreeId, created.worktreeId],
    );
    assert.deepEqual(
      await provider.importWorktree({ workspaceId: 'ws_one', absolutePath: firstExternalPath }),
      imported,
    );
    assert.deepEqual(
      (await sidecar.read('ws_one')).worktrees.map((record) => record.worktreeId),
      [secondImported.worktreeId, imported.worktreeId, secondCreated.worktreeId, created.worktreeId],
    );
    const reloaded = new WorkspaceShardedSidecarRepository({ dshHome });
    assert.deepEqual(
      (await reloaded.read('ws_one')).worktrees.map((record) => record.worktreeId),
      [secondImported.worktreeId, imported.worktreeId, secondCreated.worktreeId, created.worktreeId],
    );
  });
});

test('serializes external import behind the repository mutation lock', async () => {
  await withGitFixture(async ({ dshHome, workspaceRoot, tempRoot, sidecar }) => {
    const externalPath = await addExternalWorktree(workspaceRoot, tempRoot, 'feature/import-lock');
    const git = new LocalGitAdapter();
    const identity = await git.resolveRepositoryIdentity(workspaceRoot);
    const transaction = new WorktreeMutationTransaction({ dshHome, git, sidecar });
    const lock = new CrossProcessMutationLock({
      lockRoot: path.join(dshHome, 'clutch-dsh-worktree', 'locks'),
      acquisitionTimeoutMs: 500,
    });
    let release;
    const held = lock.run(`repository:${createRepositoryFingerprint(identity.identity)}`, async () => {
      await new Promise((resolve) => {
        release = resolve;
      });
    });

    const importing = transaction.import({
      workspaceId: 'ws_one',
      workspaceRoot,
      absolutePath: externalPath,
      worktreeId: 'wt_import_lock',
    });
    await delay(80);
    assert.deepEqual((await sidecar.read('ws_one')).worktrees, []);
    release();
    await held;
    const record = await importing;
    assert.equal(record.worktreeId, 'wt_import_lock');
    assert.equal(record.source, 'external');
  });
});

test('imports an external Worktree through a physical-path alias and stores its canonical path', async () => {
  await withGitFixture(async ({ provider, workspaceRoot, tempRoot }) => {
    const externalPath = await addExternalWorktree(workspaceRoot, tempRoot);
    const aliasPath = path.join(tempRoot, 'external-alias');
    await symlink(externalPath, aliasPath, 'dir');

    const imported = await provider.importWorktree({ workspaceId: 'ws_one', absolutePath: aliasPath });
    assert.equal(imported.absolutePath, await realpath(externalPath));
  });
});

test('revalidates Git membership inside the serialized import mutation', async () => {
  await withGitFixture(async ({ dsh, dshHome, workspaceRoot, tempRoot, sidecar }) => {
    const externalPath = await addExternalWorktree(workspaceRoot, tempRoot);
    const raceSidecar = {
      read: (...args) => sidecar.read(...args),
      async mutate(workspaceId, mutation) {
        await runGit(workspaceRoot, ['worktree', 'remove', '--force', externalPath]);
        return sidecar.mutate(workspaceId, mutation);
      },
    };
    const provider = createWorktreeManager({ dsh, dshHome, sidecar: raceSidecar });

    await expectCode(
      provider.importWorktree({ workspaceId: 'ws_one', absolutePath: externalPath }),
      'WORKTREE_IMPORT_INVALID',
    );
    assert.deepEqual((await sidecar.read('ws_one')).worktrees, []);
  });
});

test('keeps historical sidecar records out of import candidates', async () => {
  await withGitFixture(async ({ provider, workspaceRoot, tempRoot, sidecar }) => {
    const externalPath = await addExternalWorktree(workspaceRoot, tempRoot);
    const imported = await provider.importWorktree({ workspaceId: 'ws_one', absolutePath: externalPath });
    await sidecar.mutate('ws_one', (snapshot) => ({
      result: undefined,
      snapshot: {
        ...snapshot,
        worktrees: snapshot.worktrees.map((record) =>
          record.worktreeId === imported.worktreeId ? { ...record, status: 'removed' } : record,
        ),
      },
    }));

    assert.deepEqual(await provider.listImportCandidates({ workspaceId: 'ws_one' }), []);
  });
});

test('removes an imported Worktree before detaching its active binding without touching DSH bytes', async () => {
  await withGitFixture(async ({ dsh, dshHome, provider, sidecar, workspaceRoot, tempRoot }) => {
    const externalPath = await addExternalWorktree(workspaceRoot, tempRoot);
    const fixturePath = path.join(dshHome, 'dsh-owned.json');
    await writeFile(fixturePath, '{"session":"owned","messages":["keep"]}\n');
    const fixtureBefore = await readFile(fixturePath);
    const imported = await provider.importWorktree({ workspaceId: 'ws_one', absolutePath: externalPath });
    dsh.addSession({
      sessionId: 'session_external_remove',
      workspaceId: 'ws_one',
      projectId: 'project_one',
      cwd: imported.absolutePath,
    });
    await provider.bindSession({
      workspaceId: 'ws_one',
      worktreeId: imported.worktreeId,
      sessionId: 'session_external_remove',
    });

    await provider.removeWorktree({
      workspaceId: 'ws_one',
      worktreeId: imported.worktreeId,
      mutationToken: await mutationTokenFor(provider, 'ws_one', imported.worktreeId),
    });
    await provider.cleanWorktree({
      workspaceId: 'ws_one',
      worktreeId: imported.worktreeId,
      mutationToken: await mutationTokenFor(provider, 'ws_one', imported.worktreeId),
    });
    const snapshot = await sidecar.read('ws_one');
    assert.equal(await exists(externalPath), false);
    assert.equal(snapshot.worktrees[0].status, 'removed');
    assert.equal(snapshot.worktrees[0].diskCleanup, 'completed');
    assert.equal(snapshot.bindings[0].status, 'detached');
    assert.deepEqual(await readFile(fixturePath), fixtureBefore);
  });
});

test('rejects import validation failures and managed physical paths', async () => {
  await withGitFixture(async ({ provider, workspaceRoot, tempRoot }) => {
    await addExternalWorktree(workspaceRoot, tempRoot);
    const outsidePath = path.join(tempRoot, 'outside');
    const filePath = path.join(tempRoot, 'not-a-directory');
    await mkdir(outsidePath);
    await writeFile(filePath, 'not a directory');

    for (const absolutePath of [
      'relative/path',
      path.join(tempRoot, 'missing'),
      filePath,
      outsidePath,
      workspaceRoot,
    ]) {
      await expectCode(provider.importWorktree({ workspaceId: 'ws_one', absolutePath }), 'WORKTREE_IMPORT_INVALID');
    }

    const detachedPath = path.join(tempRoot, 'detached-import');
    await runGit(workspaceRoot, ['worktree', 'add', '--detach', detachedPath, 'HEAD']);
    await expectCode(
      provider.importWorktree({ workspaceId: 'ws_one', absolutePath: detachedPath }),
      'WORKTREE_IMPORT_INVALID',
    );
    const otherRepository = await createGitWorkspace();
    try {
      await expectCode(
        provider.importWorktree({ workspaceId: 'ws_one', absolutePath: otherRepository.workspaceRoot }),
        'WORKTREE_IMPORT_INVALID',
      );
    } finally {
      await rm(otherRepository.tempRoot, { recursive: true, force: true });
    }

    await runGit(workspaceRoot, ['branch', 'feature/plugin-path']);
    const plugin = await provider.createWorktree({ workspaceId: 'ws_one', branch: 'feature/plugin-path' });
    await expectCode(provider.importWorktree({ workspaceId: 'ws_one', absolutePath: plugin.absolutePath }), 'WORKTREE_ALREADY_MANAGED');
  });
});

test('normalizes v1 reads and writes source-aware schema v6 on mutation', async () => {
  await withGitFixture(async ({ dshHome, sidecar }) => {
    const worktreeRoot = path.join(dshHome, 'clutch-dsh-worktree', 'worktree');
    const shardPath = path.join(dshHome, 'clutch-dsh-worktree', 'workspaces', 'ws_one.json');
    await mkdir(path.dirname(shardPath), { recursive: true });
    await writeFile(shardPath, `${JSON.stringify({
      schemaVersion: 1,
      workspaceId: 'ws_one',
      worktrees: [{
        worktreeId: 'wt_v1',
        workspaceId: 'ws_one',
        absolutePath: path.join(worktreeRoot, 'wt_v1'),
        branch: 'feature/v1',
        status: 'active',
      }],
      bindings: [],
    })}\n`);
    assert.equal((await sidecar.read('ws_one')).worktrees[0].source, 'plugin');
    assert.equal(JSON.parse(await readFile(shardPath, 'utf8')).schemaVersion, 1);

    await sidecar.mutate('ws_one', (snapshot) => ({ result: undefined, snapshot }));
    const persisted = JSON.parse(await readFile(shardPath, 'utf8'));
    assert.equal(persisted.schemaVersion, SIDECAR_SCHEMA_VERSION);
    assert.equal(typeof persisted.revision, 'string');
    assert.equal(persisted.worktrees[0].source, 'plugin');
  });
});

test('cleans up a newly created Worktree when sidecar persistence fails', async () => {
  await withGitFixture(async ({ dshHome, dsh, workspaceRoot }) => {
    await runGit(workspaceRoot, ['branch', 'feature/sidecar-failure']);
    const sidecar = {
      async read() {
        return { schemaVersion: SIDECAR_SCHEMA_VERSION, workspaceId: 'ws_one', worktrees: [], bindings: [] };
      },
      async mutate() {
        throw new WorktreeProviderError('SIDECAR_UNAVAILABLE', 'sidecar write failed', { reason: 'test' });
      },
    };
    const provider = createWorktreeManager({
      dsh,
      dshHome,
      sidecar,
      idFactory: () => 'wt_sidecar_failure',
    });

    await expectCode(provider.createWorktree({ workspaceId: 'ws_one', branch: 'feature/sidecar-failure' }), 'SIDECAR_UNAVAILABLE');
    assert.equal(await exists(path.join(dshHome, 'clutch-dsh-worktree', 'worktree', 'wt_sidecar_failure')), false);
  });
});

test('returns sync-required when cleanup after sidecar failure also fails', async () => {
  await withGitFixture(async ({ dshHome, dsh, workspaceRoot }) => {
    await runGit(workspaceRoot, ['branch', 'feature/cleanup-failure']);
    const baseGit = new LocalGitAdapter();
    const git = {
      listBranches: (...args) => baseGit.listBranches(...args),
      listWorktrees: (...args) => baseGit.listWorktrees(...args),
      validateRepository: (...args) => baseGit.validateRepository(...args),
      createWorktree: (...args) => baseGit.createWorktree(...args),
      async removeWorktree() {
        throw new Error('cleanup blocked');
      },
    };
    const sidecar = {
      async read() {
        return { schemaVersion: SIDECAR_SCHEMA_VERSION, workspaceId: 'ws_one', worktrees: [], bindings: [] };
      },
      async mutate() {
        throw new WorktreeProviderError('SIDECAR_UNAVAILABLE', 'sidecar write failed', { reason: 'test' });
      },
    };
    const provider = createWorktreeManager({
      dsh,
      dshHome,
      git,
      sidecar,
      idFactory: () => 'wt_cleanup_failure',
    });

    await expectCode(provider.createWorktree({ workspaceId: 'ws_one', branch: 'feature/cleanup-failure' }), 'SIDECAR_SYNC_REQUIRED');
    assert.equal(await exists(path.join(workspaceRoot, '.agents', 'worktrees', 'clutch', 'wt_cleanup_failure')), true);
  });
});

test('compatibility creation persists the created Worktree HEAD after the base branch moves', async () => {
  await withGitFixture(async ({ dsh, dshHome, workspaceRoot, sidecar }) => {
    await runGit(workspaceRoot, ['branch', 'feature/compat-baseline']);
    const baseGit = new LocalGitAdapter();
    const legacySidecar = {
      read: (...args) => sidecar.read(...args),
      mutate: (...args) => sidecar.mutate(...args),
      insertWorktreeBefore: (...args) => sidecar.insertWorktreeBefore(...args),
    };
    const git = {
      validateRepository: (...args) => baseGit.validateRepository(...args),
      listBranches: (...args) => baseGit.listBranches(...args),
      listWorktrees: (...args) => baseGit.listWorktrees(...args),
      resolveCommit: (...args) => baseGit.resolveCommit(...args),
      async createWorktree(root, targetPath, baseBranch, newBranch) {
        const previous = (await runGit(root, ['rev-parse', baseBranch])).stdout.trim();
        const tree = (await runGit(root, ['rev-parse', `${previous}^{tree}`])).stdout.trim();
        const moved = (await runGit(root, ['commit-tree', tree, '-p', previous, '-m', 'move base branch during create'])).stdout.trim();
        await runGit(root, ['update-ref', `refs/heads/${baseBranch}`, moved]);
        return baseGit.createWorktree(root, targetPath, baseBranch, newBranch);
      },
      removeWorktree: (...args) => baseGit.removeWorktree(...args),
    };
    const provider = createWorktreeManager({
      dsh,
      dshHome,
      git,
      sidecar: legacySidecar,
      idFactory: () => 'wt_compat_baseline',
    });
    const created = await provider.createWorktree({
      workspaceId: 'ws_one',
      branch: 'feature/compat-baseline',
    });
    const actualHead = (await runGit(created.absolutePath, ['rev-parse', 'HEAD'])).stdout.trim();
    assert.match(actualHead, /^[0-9a-f]{40}$/u);
    assert.equal(created.baseCommit, actualHead);
  });
});

test('binds a Session idempotently and rejects a second active Worktree', async () => {
  await withGitFixture(async ({ provider, workspaceRoot, dsh }) => {
    await runGit(workspaceRoot, ['branch', 'feature/one']);
    await runGit(workspaceRoot, ['branch', 'feature/two']);
    const first = await provider.createWorktree({ workspaceId: 'ws_one', branch: 'feature/one' });
    const second = await provider.createWorktree({ workspaceId: 'ws_one', branch: 'feature/two' });
    dsh.addSession({ sessionId: 'session_bound', workspaceId: 'ws_one', projectId: 'project_one', cwd: first.absolutePath });

    const binding = await provider.bindSession({ workspaceId: 'ws_one', worktreeId: first.worktreeId, sessionId: 'session_bound' });
    assert.deepEqual(
      await provider.bindSession({ workspaceId: 'ws_one', worktreeId: first.worktreeId, sessionId: 'session_bound' }),
      binding,
    );
    await expectCode(
      provider.bindSession({ workspaceId: 'ws_one', worktreeId: second.worktreeId, sessionId: 'session_bound' }),
      'SESSION_ALREADY_BOUND',
    );
  });
});

test('puts the newest Session binding at the head of its Worktree group', async () => {
  await withGitFixture(async ({ provider, workspaceRoot, dsh }) => {
    await runGit(workspaceRoot, ['branch', 'feature/session-order']);
    const worktree = await provider.createWorktree({
      workspaceId: 'ws_one',
      branch: 'feature/session-order',
    });
    dsh.addSession({
      sessionId: 'session-old',
      workspaceId: 'ws_one',
      projectId: 'project_one',
      cwd: worktree.absolutePath,
    });
    dsh.addSession({
      sessionId: 'session-new',
      workspaceId: 'ws_one',
      projectId: 'project_one',
      cwd: worktree.absolutePath,
    });

    await provider.bindSession({
      workspaceId: 'ws_one',
      worktreeId: worktree.worktreeId,
      sessionId: 'session-old',
    });
    await provider.bindSession({
      workspaceId: 'ws_one',
      worktreeId: worktree.worktreeId,
      sessionId: 'session-new',
    });

    assert.deepEqual(await provider.listBindings({ workspaceId: 'ws_one' }), [
      {
        workspaceId: 'ws_one',
        worktreeId: worktree.worktreeId,
        sessionId: 'session-new',
        status: 'active',
      },
      {
        workspaceId: 'ws_one',
        worktreeId: worktree.worktreeId,
        sessionId: 'session-old',
        status: 'active',
      },
    ]);
  });
});

test('sidecar upsert rejects a Session binding conflict with a stable error', async () => {
  await withGitFixture(async ({ dshHome, workspaceRoot, sidecar }) => {
    await runGit(workspaceRoot, ['branch', 'feature/binding-one']);
    await runGit(workspaceRoot, ['branch', 'feature/binding-two']);
    const first = await createWorktreeManager({
      dsh: createDshReader({ rootPath: workspaceRoot }),
      dshHome,
      sidecar,
      idFactory: () => 'wt_binding_one',
    }).createWorktree({ workspaceId: 'ws_one', branch: 'feature/binding-one' });
    const second = await createWorktreeManager({
      dsh: createDshReader({ rootPath: workspaceRoot }),
      dshHome,
      sidecar,
      idFactory: () => 'wt_binding_two',
    }).createWorktree({ workspaceId: 'ws_one', branch: 'feature/binding-two' });

    await sidecar.upsertBinding(makeBinding({ worktreeId: first.worktreeId, sessionId: 'session_conflict' }));
    await expectCode(
      sidecar.upsertBinding(makeBinding({ worktreeId: second.worktreeId, sessionId: 'session_conflict' })),
      'SESSION_ALREADY_BOUND',
    );
  });
});

test('rejects missing, mismatched, and relative Session bindings', async () => {
  await withGitFixture(async ({ provider, workspaceRoot, dsh }) => {
    await runGit(workspaceRoot, ['branch', 'feature/bind']);
    const record = await provider.createWorktree({ workspaceId: 'ws_one', branch: 'feature/bind' });

    await expectCode(
      provider.bindSession({ workspaceId: 'ws_one', worktreeId: record.worktreeId, sessionId: 'missing' }),
      'SESSION_NOT_FOUND',
    );
    dsh.addSession({ sessionId: 'wrong_workspace', workspaceId: 'ws_other', cwd: record.absolutePath });
    await expectCode(
      provider.bindSession({ workspaceId: 'ws_one', worktreeId: record.worktreeId, sessionId: 'wrong_workspace' }),
      'SESSION_CWD_MISMATCH',
    );
    dsh.addSession({ sessionId: 'relative_cwd', workspaceId: 'ws_one', cwd: 'relative/path' });
    await expectCode(
      provider.bindSession({ workspaceId: 'ws_one', worktreeId: record.worktreeId, sessionId: 'relative_cwd' }),
      'SESSION_CWD_MISMATCH',
    );
    dsh.addSession({ sessionId: 'wrong_cwd', workspaceId: 'ws_one', cwd: workspaceRoot });
    await expectCode(
      provider.bindSession({ workspaceId: 'ws_one', worktreeId: record.worktreeId, sessionId: 'wrong_cwd' }),
      'SESSION_CWD_MISMATCH',
    );
  });
});

test('binds a Session when Worktree and DSH use physical path aliases', async () => {
  await withGitFixture(async ({ provider, workspaceRoot, tempRoot, dsh, sidecar }) => {
    const externalPath = await addExternalWorktree(workspaceRoot, tempRoot, 'feature/bind-alias');
    const record = await provider.importWorktree({ workspaceId: 'ws_one', absolutePath: externalPath });
    const aliasPath = path.join(tempRoot, 'wt-bind-alias');
    await symlink(record.absolutePath, aliasPath, 'dir');
    await sidecar.mutate('ws_one', (snapshot) => ({
      result: undefined,
      snapshot: {
        ...snapshot,
        worktrees: snapshot.worktrees.map((candidate) =>
          candidate.worktreeId === record.worktreeId ? { ...candidate, absolutePath: aliasPath } : candidate,
        ),
      },
    }));
    dsh.addSession({
      sessionId: 'session-bind-alias',
      workspaceId: 'ws_one',
      projectId: 'project_one',
      cwd: record.absolutePath,
    });

    assert.deepEqual(
      await provider.bindSession({
        workspaceId: 'ws_one',
        worktreeId: record.worktreeId,
        sessionId: 'session-bind-alias',
      }),
      {
        workspaceId: 'ws_one',
        worktreeId: record.worktreeId,
        sessionId: 'session-bind-alias',
        status: 'active',
      },
    );
  });
});

test('keeps stable sidecar relations unchanged when Git Worktree removal fails', async () => {
  await withGitFixture(async ({ dshHome, dsh, workspaceRoot, provider, sidecar }) => {
    await runGit(workspaceRoot, ['branch', 'feature/remove-failure']);
    const record = await provider.createWorktree({ workspaceId: 'ws_one', branch: 'feature/remove-failure' });
    const mutationToken = await mutationTokenFor(provider, 'ws_one', record.worktreeId);
    const baseGit = new LocalGitAdapter();
    const failingGit = {
      listBranches: (...args) => baseGit.listBranches(...args),
      listWorktrees: (...args) => baseGit.listWorktrees(...args),
      validateRepository: (...args) => baseGit.validateRepository(...args),
      createWorktree: (...args) => baseGit.createWorktree(...args),
      async removeWorktree() {
        throw new Error('remove blocked');
      },
    };
    const failingProvider = createWorktreeManager({ dsh, dshHome, git: failingGit, sidecar });

    await failingProvider.removeWorktree({
      workspaceId: 'ws_one',
      worktreeId: record.worktreeId,
      mutationToken,
    });
    const archivedToken = await mutationTokenFor(failingProvider, 'ws_one', record.worktreeId);
    await expectCode(
      failingProvider.cleanWorktree({
        workspaceId: 'ws_one',
        worktreeId: record.worktreeId,
        mutationToken: archivedToken,
      }),
      'GIT_OPERATION_FAILED',
    );
    const after = await sidecar.read('ws_one');
    assert.equal(after.worktrees[0].status, 'removed');
    assert.equal(after.worktrees[0].diskCleanup, undefined);
    assert.equal(after.pendingOperation, undefined);
    assert.equal(await exists(record.absolutePath), true);
  });
});

test('reconciles a sidecar after Git removal succeeded but sidecar sync failed', async () => {
  await withGitFixture(async ({ dshHome, dsh, workspaceRoot, provider, sidecar }) => {
    await runGit(workspaceRoot, ['branch', 'feature/remove-sync']);
    const record = await provider.createWorktree({ workspaceId: 'ws_one', branch: 'feature/remove-sync' });
    const mutationToken = await mutationTokenFor(provider, 'ws_one', record.worktreeId);
    let failWrite = true;
    await provider.removeWorktree({
      workspaceId: 'ws_one',
      worktreeId: record.worktreeId,
      mutationToken,
    });
    const archivedToken = await mutationTokenFor(provider, 'ws_one', record.worktreeId);
    const flakySidecar = {
      read: (...args) => sidecar.read(...args),
      runExclusive(workspaceId, operation) {
        return sidecar.runExclusive(workspaceId, (locked) => {
          return operation({
            read: () => locked.read(),
            async mutate(mutation) {
              const current = await locked.read();
              const result = await mutation(current);
              if (failWrite && result.snapshot.pendingOperation === undefined) {
                failWrite = false;
                throw new WorktreeProviderError('SIDECAR_UNAVAILABLE', 'sidecar sync failed', { reason: 'test' });
              }
              return locked.mutate(() => result);
            },
          });
        });
      },
      mutate: (...args) => sidecar.mutate(...args),
    };
    const firstAttempt = createWorktreeManager({ dsh, dshHome, sidecar: flakySidecar });

    await expectCode(
      firstAttempt.cleanWorktree({
        workspaceId: 'ws_one',
        worktreeId: record.worktreeId,
        mutationToken: archivedToken,
      }),
      'SIDECAR_SYNC_REQUIRED',
    );
    assert.equal(await exists(record.absolutePath), false);
    assert.equal((await sidecar.read('ws_one')).worktrees[0].diskCleanup, undefined);

    const retry = createWorktreeManager({ dsh, dshHome, sidecar });
    await retry.recoverWorktrees({ workspaceId: 'ws_one' });
    assert.equal((await sidecar.read('ws_one')).worktrees[0].diskCleanup, 'completed');
  });
});

test('marks a removed Worktree and its bindings detached only after Git succeeds', async () => {
  await withGitFixture(async ({ dsh, workspaceRoot, provider, sidecar }) => {
    await runGit(workspaceRoot, ['branch', 'feature/remove']);
    const record = await provider.createWorktree({ workspaceId: 'ws_one', branch: 'feature/remove' });
    dsh.addSession({ sessionId: 'session_remove', workspaceId: 'ws_one', projectId: 'project_one', cwd: record.absolutePath });
    await provider.bindSession({ workspaceId: 'ws_one', worktreeId: record.worktreeId, sessionId: 'session_remove' });

    await provider.removeWorktree({
      workspaceId: 'ws_one',
      worktreeId: record.worktreeId,
      mutationToken: await mutationTokenFor(provider, 'ws_one', record.worktreeId),
    });
    await provider.cleanWorktree({
      workspaceId: 'ws_one',
      worktreeId: record.worktreeId,
      mutationToken: await mutationTokenFor(provider, 'ws_one', record.worktreeId),
    });
    const snapshot = await sidecar.read('ws_one');
    assert.equal(await exists(record.absolutePath), false);
    assert.equal(snapshot.worktrees[0].status, 'removed');
    assert.equal(snapshot.worktrees[0].diskCleanup, 'completed');
    assert.deepEqual(snapshot.bindings[0], {
      workspaceId: 'ws_one',
      worktreeId: record.worktreeId,
      sessionId: 'session_remove',
      status: 'detached',
    });
  });
});

test('moves Worktrees through Manage while preserving the sidecar order', async () => {
  await withGitFixture(async ({ dshHome, provider, sidecar }) => {
    await sidecar.upsertWorktree(makeRecord({
      worktreeId: 'wt_one',
      absolutePath: path.join(dshHome, 'clutch-dsh-worktree', 'worktree', 'wt_one'),
    }));
    await sidecar.upsertWorktree(makeRecord({
      worktreeId: 'wt_two',
      absolutePath: path.join(dshHome, 'clutch-dsh-worktree', 'worktree', 'wt_two'),
    }));

    assert.deepEqual(
      await provider.insertWorktreeBefore({
        workspaceId: 'ws_one',
        worktreeId: 'wt_two',
        beforeWorktreeId: 'wt_one',
      }),
      ['wt_two', 'wt_one'],
    );
  });
});

test('prepends transactional create and import records after preserving manual order', async () => {
  await withGitFixture(async ({ dshHome, provider, sidecar, workspaceRoot, tempRoot }) => {
    await runGit(workspaceRoot, ['branch', 'feature/transaction-one']);
    await runGit(workspaceRoot, ['branch', 'feature/transaction-two']);

    const first = await provider.createWorktree({
      workspaceId: 'ws_one',
      branch: 'feature/transaction-one',
    });
    const second = await provider.createWorktree({
      workspaceId: 'ws_one',
      branch: 'feature/transaction-two',
    });
    assert.deepEqual(
      (await sidecar.read('ws_one')).worktrees.map((record) => record.worktreeId),
      [second.worktreeId, first.worktreeId],
    );

    await provider.insertWorktreeBefore({
      workspaceId: 'ws_one',
      worktreeId: first.worktreeId,
      beforeWorktreeId: second.worktreeId,
    });

    const externalPath = await addExternalWorktree(workspaceRoot, tempRoot, 'feature/transaction-import');
    const gitBeforeImport = (await runGit(workspaceRoot, ['worktree', 'list', '--porcelain'])).stdout;
    const imported = await provider.importWorktree({
      workspaceId: 'ws_one',
      absolutePath: externalPath,
    });

    assert.equal(
      (await runGit(workspaceRoot, ['worktree', 'list', '--porcelain'])).stdout,
      gitBeforeImport,
    );
    assert.deepEqual(
      (await sidecar.read('ws_one')).worktrees.map((record) => record.worktreeId),
      [imported.worktreeId, first.worktreeId, second.worktreeId],
    );
    const reloaded = new WorkspaceShardedSidecarRepository({ dshHome });
    assert.deepEqual(
      (await reloaded.read('ws_one')).worktrees.map((record) => record.worktreeId),
      [imported.worktreeId, first.worktreeId, second.worktreeId],
    );
  });
});

test('derives main, active, and detached runtime cwd without writing to DSH', async () => {
  await withGitFixture(async ({ dsh, workspaceRoot, provider }) => {
    await runGit(workspaceRoot, ['branch', 'feature/cwd']);
    const record = await provider.createWorktree({ workspaceId: 'ws_one', branch: 'feature/cwd' });
    dsh.addSession({ sessionId: 'session_cwd', workspaceId: 'ws_one', projectId: 'project_one', cwd: record.absolutePath });

    assert.equal(await provider.resolveRuntimeCwd({ workspaceId: 'ws_one', sessionId: 'session_cwd' }), workspaceRoot);
    await provider.bindSession({ workspaceId: 'ws_one', worktreeId: record.worktreeId, sessionId: 'session_cwd' });
    assert.equal(await provider.resolveRuntimeCwd({ workspaceId: 'ws_one', sessionId: 'session_cwd' }), record.absolutePath);
    await provider.removeWorktree({
      workspaceId: 'ws_one',
      worktreeId: record.worktreeId,
      mutationToken: await mutationTokenFor(provider, 'ws_one', record.worktreeId),
    });
    assert.equal(await provider.resolveRuntimeCwd({ workspaceId: 'ws_one', sessionId: 'session_cwd' }), record.absolutePath);
    await provider.cleanWorktree({
      workspaceId: 'ws_one',
      worktreeId: record.worktreeId,
      mutationToken: await mutationTokenFor(provider, 'ws_one', record.worktreeId),
    });
    assert.equal(await provider.resolveRuntimeCwd({ workspaceId: 'ws_one', sessionId: 'session_cwd' }), workspaceRoot);
    assert.deepEqual(await provider.listBindings({ workspaceId: 'ws_one' }), [{
      workspaceId: 'ws_one',
      worktreeId: record.worktreeId,
      sessionId: 'session_cwd',
      status: 'detached',
    }]);
    assert.equal((await dsh.listSessions())[0].cwd, record.absolutePath);
  });
});

test('reports an explicit error for an active binding whose Worktree path disappeared', async () => {
  await withGitFixture(async ({ dshHome, dsh, provider, sidecar, workspaceRoot }) => {
    const missingPath = path.join(dshHome, 'clutch-dsh-worktree', 'worktree', 'wt_missing');
    await sidecar.upsertWorktree(makeRecord({ worktreeId: 'wt_missing', absolutePath: missingPath }));
    await sidecar.upsertBinding(makeBinding({ worktreeId: 'wt_missing', sessionId: 'session_missing_path' }));
    dsh.addSession({ sessionId: 'session_missing_path', workspaceId: 'ws_one', cwd: workspaceRoot });

    await assert.rejects(
      provider.resolveRuntimeCwd({ workspaceId: 'ws_one', sessionId: 'session_missing_path' }),
      (error) => {
        assert.equal(error.code, 'WORKTREE_NOT_FOUND');
        assert.deepEqual(error.details, {
          workspaceId: 'ws_one', worktreeId: 'wt_missing',
          sessionId: 'session_missing_path', absolutePath: missingPath,
        });
        return true;
      },
    );
    dsh.addSession({ sessionId: 'session_bind_missing_path', workspaceId: 'ws_one', cwd: missingPath });
    await assert.rejects(
      provider.bindSession({ workspaceId: 'ws_one', worktreeId: 'wt_missing', sessionId: 'session_bind_missing_path' }),
      (error) => {
        assert.equal(error.code, 'WORKTREE_NOT_FOUND');
        assert.deepEqual(error.details, {
          workspaceId: 'ws_one', worktreeId: 'wt_missing',
          sessionId: 'session_bind_missing_path', absolutePath: missingPath,
        });
        return true;
      },
    );
  });
});

test('keeps the raw DSH Session read path available when sidecar data is corrupt', async () => {
  await withGitFixture(async ({ dshHome, dsh, provider }) => {
    const fixturePath = path.join(dshHome, 'dsh-sessions.json');
    const fixtureBytes = '{"title":"DSH-owned","messages":["history"],"transcript":"raw"}\n';
    await writeFile(fixturePath, fixtureBytes);
    dsh.addSession({ sessionId: 'session_raw', workspaceId: 'ws_one', cwd: '/tmp/raw' });
    const before = await readFile(fixturePath);
    await mkdir(path.join(dshHome, 'clutch-dsh-worktree', 'workspaces'), { recursive: true });
    await writeFile(path.join(dshHome, 'clutch-dsh-worktree', 'workspaces', 'ws_one.json'), '{not-json}\n');

    await expectCode(provider.listWorktrees({ workspaceId: 'ws_one' }), 'SIDECAR_CORRUPT');
    assert.deepEqual(await dsh.listSessions(), [{ sessionId: 'session_raw', workspaceId: 'ws_one', cwd: '/tmp/raw' }]);
    assert.deepEqual(await readFile(fixturePath), before);
  });
});

test('projects repair health when an active Worktree path is missing from Git', async () => {
  await withGitFixture(async ({ dsh, dshHome, workspaceRoot, sidecar }) => {
    const record = makeRecord({
      worktreeId: 'wt_missing_health',
      absolutePath: path.join(dshHome, 'clutch-dsh-worktree', 'worktree', 'wt_missing_health'),
    });
    await sidecar.upsertWorktree(record);
    const baseGit = new LocalGitAdapter();
    const git = {
      validateRepository: (...args) => baseGit.validateRepository(...args),
      listBranches: (...args) => baseGit.listBranches(...args),
      listWorktrees: async () => [{ absolutePath: workspaceRoot }],
      createWorktree: (...args) => baseGit.createWorktree(...args),
      removeWorktree: (...args) => baseGit.removeWorktree(...args),
    };
    const manager = createWorktreeManager({ dsh, dshHome, sidecar, git });

    const result = await manager.listWorktrees({ workspaceId: 'ws_one' });
    assert.equal(result[0].health, 'repair');
  });
});

test('projects ready health when an active Worktree path is present in Git', async () => {
  await withGitFixture(async ({ provider, workspaceRoot }) => {
    await runGit(workspaceRoot, ['branch', 'feature/health']);
    const record = await provider.createWorktree({
      workspaceId: 'ws_one',
      branch: 'feature/health',
    });

    const result = await provider.listWorktrees({ workspaceId: 'ws_one' });
    assert.equal(
      result.find((candidate) => candidate.worktreeId === record.worktreeId).health,
      'ready',
    );
  });
});

test('projects repair on Git health failure and keeps removed records uncolored', async () => {
  await withGitFixture(async ({ dsh, dshHome, workspaceRoot, sidecar }) => {
    await sidecar.upsertWorktree({
      ...makeRecord({
        worktreeId: 'wt_failed_health',
        absolutePath: path.join(dshHome, 'clutch-dsh-worktree', 'worktree', 'wt_failed_health'),
      }),
      status: 'active',
    });
    await sidecar.upsertWorktree({
      ...makeRecord({
        worktreeId: 'wt_removed_health',
        absolutePath: path.join(dshHome, 'clutch-dsh-worktree', 'worktree', 'wt_removed_health'),
      }),
      status: 'removed',
    });
    const baseGit = new LocalGitAdapter();
    const git = {
      validateRepository: (...args) => baseGit.validateRepository(...args),
      listBranches: (...args) => baseGit.listBranches(...args),
      async listWorktrees() {
        throw new Error('git health unavailable');
      },
      createWorktree: (...args) => baseGit.createWorktree(...args),
      removeWorktree: (...args) => baseGit.removeWorktree(...args),
    };
    const manager = createWorktreeManager({ dsh, dshHome, sidecar, git });

    const result = await manager.listWorktrees({ workspaceId: 'ws_one' });
    assert.equal(result.find((record) => record.worktreeId === 'wt_failed_health').health, 'repair');
    assert.equal(result.find((record) => record.worktreeId === 'wt_removed_health').health, 'repair');
    void workspaceRoot;
  });
});

test('does not persist transient Worktree health', async () => {
  await withGitFixture(async ({ dshHome, sidecar }) => {
    const record = makeRecord({
      worktreeId: 'wt_health',
      absolutePath: path.join(dshHome, 'clutch-dsh-worktree', 'worktree', 'wt_health'),
    });

    await sidecar.upsertWorktree({ ...record, health: 'repair' });
    const raw = await readFile(sidecar.getShardPath('ws_one'), 'utf8');
    const snapshot = JSON.parse(raw);
    assert.equal('health' in snapshot.worktrees[0], false);
  });
});
test('archive preserves Git, binding and runtime cwd', async () => {
  await withGitFixture(async ({ provider, dsh, sidecar, workspaceRoot }) => {
    const record = await provider.createWorktree({
      workspaceId: 'ws_one',
      branch: 'main',
      newBranch: 'feature/archive',
    });
    dsh.addSession({ sessionId: 's1', cwd: record.absolutePath });
    await provider.bindSession({
      workspaceId: 'ws_one',
      worktreeId: record.worktreeId,
      sessionId: 's1',
    });
    await provider.removeWorktree({
      workspaceId: 'ws_one',
      worktreeId: record.worktreeId,
      mutationToken: await mutationTokenFor(provider, 'ws_one', record.worktreeId),
    });
    assert.equal(await exists(record.absolutePath), true);
    assert.equal((await sidecar.read('ws_one')).bindings[0].status, 'active');
    assert.equal(
      await provider.resolveRuntimeCwd({ workspaceId: 'ws_one', sessionId: 's1' }),
      record.absolutePath,
    );
    const live = await new LocalGitAdapter().listWorktrees(workspaceRoot);
    const canonicalRecordPath = await realpath(record.absolutePath);
    assert.ok(live.some((item) => path.resolve(item.absolutePath) === canonicalRecordPath));
  });
});

test('repair worktree can be archived without changing Git or its active binding', async () => {
  await withGitFixture(async ({ provider, dsh, sidecar, workspaceRoot }) => {
    const record = await provider.createWorktree({
      workspaceId: 'ws_one', branch: 'main', newBranch: 'feature/archive-repair',
    });
    dsh.addSession({ sessionId: 's_repair', cwd: record.absolutePath });
    await provider.bindSession({
      workspaceId: 'ws_one', worktreeId: record.worktreeId, sessionId: 's_repair',
    });
    await runGit(workspaceRoot, ['worktree', 'remove', record.absolutePath]);
    const before = await sidecar.read('ws_one');
    const gitBefore = await runGit(workspaceRoot, ['worktree', 'list', '--porcelain']);
    const [repair] = await provider.listWorktrees({ workspaceId: 'ws_one' });
    assert.equal(repair.health, 'repair');
    await provider.removeWorktree({
      workspaceId: 'ws_one', worktreeId: record.worktreeId,
      mutationToken: repair.mutationToken,
    });
    const after = await sidecar.read('ws_one');
    assert.equal(after.worktrees[0].status, 'removed');
    assert.equal(after.worktrees[0].diskCleanup, undefined);
    assert.deepEqual(after.bindings, before.bindings);
    assert.equal(after.pendingOperation, undefined);
    assert.equal(after.recoveryIssues, undefined);
    assert.equal((await runGit(workspaceRoot, ['worktree', 'list', '--porcelain'])).stdout, gitBefore.stdout);
    assert.equal((await provider.listWorktrees({ workspaceId: 'ws_one' }))[0].health, 'repair');
  });
});

test('cleanWorktree removes disk and marks cleaned', async () => {
  await withGitFixture(async ({ provider, dsh, sidecar }) => {
    const record = await provider.createWorktree({
      workspaceId: 'ws_one',
      branch: 'main',
      newBranch: 'feature/clean-lifecycle',
    });
    dsh.addSession({ sessionId: 's1', cwd: record.absolutePath });
    await provider.bindSession({
      workspaceId: 'ws_one',
      worktreeId: record.worktreeId,
      sessionId: 's1',
    });
    await provider.removeWorktree({
      workspaceId: 'ws_one',
      worktreeId: record.worktreeId,
      mutationToken: await mutationTokenFor(provider, 'ws_one', record.worktreeId),
    });
    await provider.cleanWorktree({
      workspaceId: 'ws_one',
      worktreeId: record.worktreeId,
      mutationToken: await mutationTokenFor(provider, 'ws_one', record.worktreeId),
    });
    const snapshot = await sidecar.read('ws_one');
    assert.equal(snapshot.worktrees[0].diskCleanup, 'completed');
    assert.equal(snapshot.bindings[0].status, 'detached');
    assert.equal(await exists(record.absolutePath), false);
    const listed = await provider.listWorktrees({ workspaceId: 'ws_one' });
    assert.equal(listed[0].health, 'cleaned');
  });
});

test('cleanWorktree rejects active worktree but permits archived cleanup with unknown activity', async () => {
  await withGitFixture(async ({ provider, dsh }) => {
    const record = await provider.createWorktree({
      workspaceId: 'ws_one',
      branch: 'main',
      newBranch: 'feature/clean-rejects',
    });
    const token = await mutationTokenFor(provider, 'ws_one', record.worktreeId);

    // Active cannot be cleaned directly
    await expectCode(
      provider.cleanWorktree({
        workspaceId: 'ws_one',
        worktreeId: record.worktreeId,
        mutationToken: token,
      }),
      'WORKTREE_STATE_CONFLICT',
    );

    // Archive it first
    await provider.removeWorktree({
      workspaceId: 'ws_one',
      worktreeId: record.worktreeId,
      mutationToken: token,
    });

    dsh.addSession({ sessionId: 's_busy', cwd: record.absolutePath });
    await provider.bindSession({
      workspaceId: 'ws_one',
      worktreeId: record.worktreeId,
      sessionId: 's_busy',
    });

    // The caller confirms cleanup; unknown activity is not a deletion gate.
    dsh.readWorktreeActivity = async () => ({ state: 'unknown' });
    const sessionsBefore = await dsh.listSessions();
    await provider.cleanWorktree({
        workspaceId: 'ws_one',
        worktreeId: record.worktreeId,
        mutationToken: await mutationTokenFor(provider, 'ws_one', record.worktreeId),
      });
    assert.equal(await exists(record.absolutePath), false);
    assert.deepEqual(await dsh.listSessions(), sessionsBefore);
  });
});

test('cleaned worktree rejects bindSession and resolveRuntimeCwd with WORKTREE_REMOVED', async () => {
  await withGitFixture(async ({ provider, dsh }) => {
    const record = await provider.createWorktree({
      workspaceId: 'ws_one',
      branch: 'main',
      newBranch: 'feature/cleaned-bind',
    });
    await provider.removeWorktree({
      workspaceId: 'ws_one',
      worktreeId: record.worktreeId,
      mutationToken: await mutationTokenFor(provider, 'ws_one', record.worktreeId),
    });
    await provider.cleanWorktree({
      workspaceId: 'ws_one',
      worktreeId: record.worktreeId,
      mutationToken: await mutationTokenFor(provider, 'ws_one', record.worktreeId),
    });

    dsh.addSession({ sessionId: 's_new', cwd: record.absolutePath });
    await expectCode(
      provider.bindSession({
        workspaceId: 'ws_one',
        worktreeId: record.worktreeId,
        sessionId: 's_new',
      }),
      'WORKTREE_REMOVED',
    );

    // Idempotent clean call on already cleaned record
    await provider.cleanWorktree({
      workspaceId: 'ws_one',
      worktreeId: record.worktreeId,
      mutationToken: await mutationTokenFor(provider, 'ws_one', record.worktreeId),
    });
  });
});

test('forgetWorktree removes sidecar record and all bindings while preserving disk and DSH session', async () => {
  await withGitFixture(async ({ provider, dsh, sidecar }) => {
    const record = await provider.createWorktree({
      workspaceId: 'ws_one',
      branch: 'main',
      newBranch: 'feature/forget',
    });
    dsh.addSession({ sessionId: 's_forget', cwd: record.absolutePath });
    await provider.bindSession({
      workspaceId: 'ws_one',
      worktreeId: record.worktreeId,
      sessionId: 's_forget',
    });

    const activeToken = await mutationTokenFor(provider, 'ws_one', record.worktreeId);
    // Cannot forget active worktree
    await expectCode(
      provider.forgetWorktree({
        workspaceId: 'ws_one',
        worktreeId: record.worktreeId,
        mutationToken: activeToken,
      }),
      'WORKTREE_STATE_CONFLICT',
    );

    // Archive worktree first
    await provider.removeWorktree({
      workspaceId: 'ws_one',
      worktreeId: record.worktreeId,
      mutationToken: activeToken,
    });

    const archivedToken = await mutationTokenFor(provider, 'ws_one', record.worktreeId);

    // Forget is index-only and must not depend on unavailable activity coverage.
    const sessionsBefore = await dsh.listSessions();
    const gitBefore = await runGit(record.absolutePath, ['status', '--porcelain=v1']);
    dsh.readWorktreeActivity = async () => ({ state: 'unknown' });
    await provider.forgetWorktree({
      workspaceId: 'ws_one',
      worktreeId: record.worktreeId,
      mutationToken: archivedToken,
    });

    // Sidecar record and bindings are gone
    const snapshot = await sidecar.read('ws_one');
    assert.equal(snapshot.worktrees.length, 0);
    assert.equal(snapshot.bindings.length, 0);

    // Disk and DSH session are preserved
    assert.equal(await exists(record.absolutePath), true);
    const session = await dsh.getSession('s_forget');
    assert.ok(session !== undefined);
    assert.deepEqual(await dsh.listSessions(), sessionsBefore);
    assert.equal((await runGit(record.absolutePath, ['status', '--porcelain=v1'])).stdout, gitBefore.stdout);

    // Can be re-imported as external
    const candidates = await provider.listImportCandidates({ workspaceId: 'ws_one' });
    const canonicalRecordPath = await realpath(record.absolutePath);
    assert.ok(candidates.some((c) => path.resolve(c.absolutePath) === canonicalRecordPath));

    const reimported = await provider.importWorktree({
      workspaceId: 'ws_one',
      absolutePath: record.absolutePath,
    });
    assert.equal(reimported.source, 'external');
    assert.notEqual(reimported.worktreeId, record.worktreeId);

    // Re-import does NOT restore old bindings
    const bindings = await provider.listBindings({ workspaceId: 'ws_one' });
    assert.equal(bindings.length, 0);
  });
});

test('does not mark a valid ready Worktree as recovery-needed when recovery issues belong to another Worktree', async () => {
  await withGitFixture(async ({ provider, sidecar }) => {
    const recordReady = await provider.createWorktree({
      workspaceId: 'ws_one',
      branch: 'main',
      newBranch: 'feature/ready',
    });

    // Manually append a recovery issue for an unrelated worktree
    await sidecar.mutate('ws_one', (snapshot) => ({
      result: undefined,
      changed: true,
      snapshot: {
        ...snapshot,
        recoveryIssues: [
          {
            code: 'WORKTREE_RECOVERY_REQUIRED',
            worktreeId: 'wt_other_broken',
            observedAt: new Date().toISOString(),
          },
        ],
      },
    }));

    const list = await provider.listWorktrees({ workspaceId: 'ws_one' });
    const found = list.find((w) => w.worktreeId === recordReady.worktreeId);
    assert.ok(found !== undefined);
    assert.equal(found.health, 'ready');
  });
});

test('cleaned record reports busy activity but still permits index-only forget', async () => {
  await withGitFixture(async ({ dsh, provider, sidecar }) => {
    const record = await provider.createWorktree({ workspaceId: 'ws_one', branch: 'main', newBranch: 'feature/cleaned-busy' });
    dsh.addSession({ sessionId: 's_cleaned_busy', workspaceId: 'ws_one', projectId: 'project_one', cwd: record.absolutePath });
    await provider.bindSession({ workspaceId: 'ws_one', worktreeId: record.worktreeId, sessionId: 's_cleaned_busy' });

    await provider.removeWorktree({
      workspaceId: 'ws_one',
      worktreeId: record.worktreeId,
      mutationToken: await mutationTokenFor(provider, 'ws_one', record.worktreeId),
    });

    await provider.cleanWorktree({
      workspaceId: 'ws_one',
      worktreeId: record.worktreeId,
      mutationToken: await mutationTokenFor(provider, 'ws_one', record.worktreeId),
    });

    const tokenAfterClean = await mutationTokenFor(provider, 'ws_one', record.worktreeId);
    dsh.readWorktreeActivity = async () => ({ state: 'busy', sessionIds: ['s_cleaned_busy'] });

    const list = await provider.listWorktrees({ workspaceId: 'ws_one' });
    const target = list.find((w) => w.worktreeId === record.worktreeId);
    assert.ok(target !== undefined);
    assert.equal(target.activity.state, 'busy');

    const sessionsBefore = await dsh.listSessions();
    await provider.forgetWorktree({
      workspaceId: 'ws_one',
      worktreeId: record.worktreeId,
      mutationToken: tokenAfterClean,
    });
    assert.equal((await sidecar.read('ws_one')).worktrees.length, 0);
    assert.deepEqual(await dsh.listSessions(), sessionsBefore);
  });
});

test('cleaned health preserves target and shard recovery priority without affecting unrelated records', async () => {
  await withGitFixture(async ({ provider, sidecar }) => {
    const record = await provider.createWorktree({ workspaceId: 'ws_one', branch: 'main', newBranch: 'feature/cleaned-recovery' });
    await provider.removeWorktree({ workspaceId: 'ws_one', worktreeId: record.worktreeId, mutationToken: await mutationTokenFor(provider, 'ws_one', record.worktreeId) });
    await provider.cleanWorktree({ workspaceId: 'ws_one', worktreeId: record.worktreeId, mutationToken: await mutationTokenFor(provider, 'ws_one', record.worktreeId) });
    for (const [worktreeId, health] of [[record.worktreeId, 'recovery-needed'], [undefined, 'recovery-needed'], ['wt_unrelated', 'cleaned']]) {
      await sidecar.runExclusive('ws_one', (locked) => locked.mutate((snapshot) => ({
        result: undefined,
        snapshot: {
          ...snapshot,
          recoveryIssues: [{ code: 'WORKTREE_IDENTITY_CHANGED', ...(worktreeId ? { worktreeId } : {}), observedAt: new Date().toISOString() }],
        },
      })));
      assert.equal((await provider.listWorktrees({ workspaceId: 'ws_one' }))[0].health, health);
    }
  });
});

test('confirmed clean does not use activity changes during Git preflight as a gate', async () => {
  await withGitFixture(async ({ provider, sidecar, dsh, dshHome }) => {
    const record = await provider.createWorktree({ workspaceId: 'ws_one', branch: 'main', newBranch: 'feature/preflight-busy' });
    dsh.addSession({ sessionId: 's_preflight_busy', cwd: record.absolutePath });
    await provider.bindSession({ workspaceId: 'ws_one', worktreeId: record.worktreeId, sessionId: 's_preflight_busy' });
    await provider.removeWorktree({ workspaceId: 'ws_one', worktreeId: record.worktreeId, mutationToken: await mutationTokenFor(provider, 'ws_one', record.worktreeId) });
    const mutationToken = await mutationTokenFor(provider, 'ws_one', record.worktreeId);
    let busy = false;
    let removals = 0;
    dsh.readWorktreeActivity = async () => ({ state: busy ? 'busy' : 'idle' });
    class ActivityChangingGitAdapter extends LocalGitAdapter {
      async listWorktrees(root) {
        const result = await super.listWorktrees(root);
        busy = true;
        return result;
      }
      async removeWorktree(...args) {
        removals += 1;
        return super.removeWorktree(...args);
      }
    }
    const cleaner = createWorktreeManager({ dsh, dshHome, sidecar, git: new ActivityChangingGitAdapter() });
    try {
      await cleaner.cleanWorktree({ workspaceId: 'ws_one', worktreeId: record.worktreeId, mutationToken });
      assert.equal(removals, 1);
      assert.equal(await exists(record.absolutePath), false);
      assert.equal((await sidecar.read('ws_one')).worktrees[0].diskCleanup, 'completed');
    } finally {
      await cleaner.close();
    }
  });
});

test('archive clean completes an already removed directory without manufacturing a transaction', async () => {
  await withGitFixture(async ({ provider, sidecar, workspaceRoot }) => {
    const record = await provider.createWorktree({
      workspaceId: 'ws_one',
      branch: 'main',
      newBranch: 'feature/preflight-evidence',
    });
    await provider.removeWorktree({
      workspaceId: 'ws_one',
      worktreeId: record.worktreeId,
      mutationToken: await mutationTokenFor(provider, 'ws_one', record.worktreeId),
    });
    const token = await mutationTokenFor(provider, 'ws_one', record.worktreeId);
    await runGit(workspaceRoot, ['worktree', 'remove', record.absolutePath]);
    const before = await sidecar.read('ws_one');
    const shardPath = sidecar.getShardPath('ws_one');
    const bytesBefore = await readFile(shardPath, 'utf8');

    await provider.cleanWorktree({
        workspaceId: 'ws_one',
        worktreeId: record.worktreeId,
        mutationToken: token,
      });
    const completed = await sidecar.read('ws_one');
    assert.equal(completed.worktrees[0].diskCleanup, 'completed');
    assert.equal(completed.pendingOperation, undefined);
    assert.equal(BigInt(completed.revision), BigInt(before.revision) + 1n);
    const bytesAfter = await readFile(shardPath, 'utf8');
    assert.notEqual(bytesAfter, bytesBefore);
  });
});

test('missing active worktree recovery preserves repair and admits healthy binding and archive', async () => {
  await withGitFixture(async ({ dsh, provider, sidecar, workspaceRoot }) => {
    const missing = await provider.createWorktree({ workspaceId: 'ws_one', branch: 'main', newBranch: 'feature/missing-active' });
    const healthy = await provider.createWorktree({ workspaceId: 'ws_one', branch: 'main', newBranch: 'feature/healthy-active' });
    await runGit(workspaceRoot, ['worktree', 'remove', missing.absolutePath]);
    await provider.recoverWorktrees({ workspaceId: 'ws_one' });
    assert.equal((await sidecar.read('ws_one')).recoveryIssues, undefined);
    assert.equal((await provider.listWorktrees({ workspaceId: 'ws_one' })).find((w) => w.worktreeId === missing.worktreeId).health, 'repair');
    dsh.addSession({ sessionId: 's_healthy_recovery', workspaceId: 'ws_one', projectId: 'project_one', cwd: healthy.absolutePath });
    await provider.bindSession({ workspaceId: 'ws_one', worktreeId: healthy.worktreeId, sessionId: 's_healthy_recovery' });
    await provider.removeWorktree({ workspaceId: 'ws_one', worktreeId: missing.worktreeId, mutationToken: await mutationTokenFor(provider, 'ws_one', missing.worktreeId) });
    assert.equal((await sidecar.read('ws_one')).worktrees.find((w) => w.worktreeId === missing.worktreeId).status, 'removed');
  });
});

test('legacy active observation is retired before healthy binding and stays retired on recovery', async () => {
  await withGitFixture(async ({ dsh, provider, sidecar, workspaceRoot }) => {
    const missing = await provider.createWorktree({ workspaceId: 'ws_one', branch: 'main', newBranch: 'feature/legacy-active' });
    const healthy = await provider.createWorktree({ workspaceId: 'ws_one', branch: 'main', newBranch: 'feature/legacy-healthy' });
    await runGit(workspaceRoot, ['worktree', 'remove', missing.absolutePath]);
    const snapshot = await sidecar.read('ws_one');
    await writeFile(sidecar.getShardPath('ws_one'), JSON.stringify({ ...snapshot, recoveryIssues: [{ code: 'WORKTREE_RECOVERY_REQUIRED', worktreeId: missing.worktreeId, observedAt: new Date().toISOString() }] }));
    dsh.addSession({ sessionId: 's_legacy_healthy', workspaceId: 'ws_one', projectId: 'project_one', cwd: healthy.absolutePath });
    await provider.bindSession({ workspaceId: 'ws_one', worktreeId: healthy.worktreeId, sessionId: 's_legacy_healthy' });
    await provider.recoverWorktrees({ workspaceId: 'ws_one' });
    assert.equal((await sidecar.read('ws_one')).recoveryIssues, undefined);
  });
});

test('legacy observation cleanup preserves transactional, identity, unknown and cleaned blockers', async () => {
  await withGitFixture(async ({ provider, sidecar }) => {
    const record = await provider.createWorktree({ workspaceId: 'ws_one', branch: 'main', newBranch: 'feature/observation-guards' });
    const base = await sidecar.read('ws_one');
    for (const variant of [
      { issue: { operationId: 'op_unresolved' } },
      { issue: { code: 'WORKTREE_IDENTITY_CHANGED' } },
      { issue: { worktreeId: 'wt_unknown' } },
      { issue: { worktreeId: undefined } },
      { issue: {}, cleaned: true },
    ]) {
      const snapshot = {
        ...base,
        worktrees: variant.cleaned ? [{ ...record, status: 'removed', diskCleanup: 'completed' }] : base.worktrees,
        recoveryIssues: [{ code: 'WORKTREE_RECOVERY_REQUIRED', worktreeId: record.worktreeId, observedAt: new Date().toISOString(), ...variant.issue }],
      };
      const bytes = JSON.stringify(snapshot);
      await writeFile(sidecar.getShardPath('ws_one'), bytes);
      await expectCode(sidecar.mutate('ws_one', (current) => ({ result: undefined, snapshot: current, changed: false })), 'WORKTREE_RECOVERY_REQUIRED');
      assert.equal(await readFile(sidecar.getShardPath('ws_one'), 'utf8'), bytes);
    }
  });
});

test('startup retires legacy active observations before projecting missing worktree health', async () => {
  await withGitFixture(async ({ dsh, dshHome, provider, sidecar, workspaceRoot }) => {
    const record = await provider.createWorktree({ workspaceId: 'ws_one', branch: 'main', newBranch: 'feature/startup-observation' });
    await runGit(workspaceRoot, ['worktree', 'remove', record.absolutePath]);
    const snapshot = await sidecar.read('ws_one');
    await writeFile(sidecar.getShardPath('ws_one'), JSON.stringify({ ...snapshot, recoveryIssues: [{ code: 'WORKTREE_RECOVERY_REQUIRED', worktreeId: record.worktreeId, observedAt: new Date().toISOString() }] }));
    dsh.listWorkspaces = async () => [{ workspaceId: 'ws_one', rootPath: workspaceRoot, title: 'ws_one' }];
    const restarted = createWorktreeManager({ dsh, dshHome, sidecar });
    try {
      const [projected] = await restarted.listWorktrees({ workspaceId: 'ws_one' });
      assert.equal(projected.health, 'repair');
      await restarted.removeWorktree({ workspaceId: 'ws_one', worktreeId: record.worktreeId, mutationToken: projected.mutationToken });
      const after = await sidecar.read('ws_one');
      assert.equal(after.worktrees[0].status, 'removed');
      assert.equal(after.recoveryIssues, undefined);
      assert.equal(after.pendingOperation, undefined);
      assert.equal(after.worktrees[0].diskCleanup, undefined);
    } finally {
      await restarted.close();
    }
  });
});

test('archived missing worktree on external remove remains repair without manufacturing recovery and can be forgotten', async () => {
  await withGitFixture(async ({ dsh, dshHome, provider, sidecar, workspaceRoot }) => {
    const record = await provider.createWorktree({
      workspaceId: 'ws_one',
      branch: 'main',
      newBranch: 'feature/archived-missing',
    });
    dsh.addSession({ sessionId: 's_archived_missing', workspaceId: 'ws_one', projectId: 'project_one', cwd: record.absolutePath });
    await provider.bindSession({ workspaceId: 'ws_one', worktreeId: record.worktreeId, sessionId: 's_archived_missing' });

    await provider.removeWorktree({
      workspaceId: 'ws_one',
      worktreeId: record.worktreeId,
      mutationToken: await mutationTokenFor(provider, 'ws_one', record.worktreeId),
    });

    // Externally remove git worktree
    await runGit(workspaceRoot, ['worktree', 'remove', record.absolutePath]);

    // Restart manager with listWorkspaces enabled
    dsh.listWorkspaces = async () => [{ workspaceId: 'ws_one', rootPath: workspaceRoot, title: 'ws_one' }];
    const restarted = createWorktreeManager({ dsh, dshHome, sidecar });
    await restarted.recoverWorktrees({ workspaceId: 'ws_one' });

    const snapshot = await sidecar.read('ws_one');
    assert.equal(snapshot.pendingOperation, undefined);
    assert.equal(snapshot.recoveryIssues, undefined);

    const list = await restarted.listWorktrees({ workspaceId: 'ws_one' });
    const target = list.find((w) => w.worktreeId === record.worktreeId);
    assert.ok(target !== undefined);
    assert.equal(target.health, 'repair');

    // Can be forgotten when idle
    dsh.readWorktreeActivity = async () => ({ state: 'idle' });
    const token = await mutationTokenFor(restarted, 'ws_one', record.worktreeId);
    await restarted.forgetWorktree({
      workspaceId: 'ws_one',
      worktreeId: record.worktreeId,
      mutationToken: token,
    });

    const finalSnapshot = await sidecar.read('ws_one');
    assert.equal(finalSnapshot.worktrees.length, 0);
  });
});
test('recovery matrix: clean-worktree with recovery-needed phase and missing dir rejects recovery without completed status', async () => {
  await withGitFixture(async ({ dsh, workspaceRoot, provider, sidecar }) => {
    const record = await provider.createWorktree({ workspaceId: 'ws_one', branch: 'main', newBranch: 'feature/ambig-clean' });
    dsh.addSession({ sessionId: 's_ambig', workspaceId: 'ws_one', projectId: 'project_one', cwd: record.absolutePath });
    await provider.bindSession({ workspaceId: 'ws_one', worktreeId: record.worktreeId, sessionId: 's_ambig' });

    await provider.removeWorktree({
      workspaceId: 'ws_one',
      worktreeId: record.worktreeId,
      mutationToken: await mutationTokenFor(provider, 'ws_one', record.worktreeId),
    });

    const git = new LocalGitAdapter();
    const identity = await git.resolveRepositoryIdentity(workspaceRoot);
    await runGit(workspaceRoot, ['worktree', 'remove', record.absolutePath]);

    const current = await sidecar.read('ws_one');
    const shardPath = sidecar.getShardPath('ws_one');
    await writeFile(shardPath, `${JSON.stringify({
      ...current,
      repository: identity.identity,
      pendingOperation: {
        id: 'op_ambig_clean',
        type: 'clean-worktree',
        phase: 'recovery-needed',
        workspaceId: 'ws_one',
        worktreeId: record.worktreeId,
        targetPath: record.absolutePath,
        branch: record.branch,
        source: record.source,
        repository: identity.identity,
        startedAt: new Date().toISOString(),
      },
    })}\n`);

    await expectCode(provider.recoverWorktrees({ workspaceId: 'ws_one' }), 'WORKTREE_RECOVERY_REQUIRED');
    const snapshot = await sidecar.read('ws_one');
    assert.equal(snapshot.worktrees[0].diskCleanup, undefined);
    assert.equal(snapshot.bindings[0].status, 'active');
  });
});

test('recovery matrix: executing clean operation safely finalizes to completed and detached upon recovery', async () => {
  await withGitFixture(async ({ dsh, workspaceRoot, provider, sidecar }) => {
    const record = await provider.createWorktree({ workspaceId: 'ws_one', branch: 'main', newBranch: 'feature/exec-clean' });
    dsh.addSession({ sessionId: 's_exec', workspaceId: 'ws_one', projectId: 'project_one', cwd: record.absolutePath });
    await provider.bindSession({ workspaceId: 'ws_one', worktreeId: record.worktreeId, sessionId: 's_exec' });

    await provider.removeWorktree({
      workspaceId: 'ws_one',
      worktreeId: record.worktreeId,
      mutationToken: await mutationTokenFor(provider, 'ws_one', record.worktreeId),
    });

    const git = new LocalGitAdapter();
    const identity = await git.resolveRepositoryIdentity(workspaceRoot);
    await runGit(workspaceRoot, ['worktree', 'remove', record.absolutePath]);

    const current = await sidecar.read('ws_one');
    const shardPath = sidecar.getShardPath('ws_one');
    await writeFile(shardPath, `${JSON.stringify({
      ...current,
      repository: identity.identity,
      pendingOperation: {
        id: 'op_exec_clean',
        type: 'clean-worktree',
        phase: 'executing',
        workspaceId: 'ws_one',
        worktreeId: record.worktreeId,
        targetPath: record.absolutePath,
        branch: record.branch,
        source: record.source,
        repository: identity.identity,
        startedAt: new Date().toISOString(),
      },
    })}\n`);

    await provider.recoverWorktrees({ workspaceId: 'ws_one' });
    const snapshot = await sidecar.read('ws_one');
    assert.equal(snapshot.pendingOperation, undefined);
    assert.equal(snapshot.worktrees[0].diskCleanup, 'completed');
    assert.equal(snapshot.bindings[0].status, 'detached');
  });
});

test('recovery matrix: legacy non-transactional archived observation is pruned while other issues remain', async () => {
  await withGitFixture(async ({ provider, sidecar }) => {
    const recArchived = await provider.createWorktree({ workspaceId: 'ws_one', branch: 'main', newBranch: 'feature/archived-obs' });
    await provider.removeWorktree({
      workspaceId: 'ws_one',
      worktreeId: recArchived.worktreeId,
      mutationToken: await mutationTokenFor(provider, 'ws_one', recArchived.worktreeId),
    });

    const recOther = await provider.createWorktree({ workspaceId: 'ws_one', branch: 'main', newBranch: 'feature/other-real' });

    const current = await sidecar.read('ws_one');
    const shardPath = sidecar.getShardPath('ws_one');
    await writeFile(shardPath, `${JSON.stringify({
      ...current,
      recoveryIssues: [
        {
          code: 'WORKTREE_RECOVERY_REQUIRED',
          worktreeId: recArchived.worktreeId,
          observedAt: new Date().toISOString(),
        },
        {
          code: 'WORKTREE_IDENTITY_CHANGED',
          operationId: 'op_real_other',
          worktreeId: recOther.worktreeId,
          observedAt: new Date().toISOString(),
        },
      ],
    })}\n`);

    // Sidecar mutation admission prunes legacy archived observation but keeps real other issue
    await expectCode(
      provider.cleanWorktree({
        workspaceId: 'ws_one',
        worktreeId: recArchived.worktreeId,
        mutationToken: 'token',
      }),
      'WORKTREE_RECOVERY_REQUIRED',
    );

    const snapshot = await sidecar.read('ws_one');
    assert.equal(snapshot.recoveryIssues.length, 1);
    assert.equal(snapshot.recoveryIssues[0].operationId, 'op_real_other');
  });
});
for (const operation of ['cleanWorktree', 'forgetWorktree']) {
  test(`${operation} does not read Session activity during mutation`, async () => {
    await withGitFixture(async ({ provider, dsh, sidecar }) => {
      const record = await provider.createWorktree({ workspaceId: 'ws_one', branch: 'main', newBranch: 'feature/no-activity-gate' });
      dsh.addSession({ sessionId: 's_no_activity', cwd: record.absolutePath });
      await provider.bindSession({ workspaceId: 'ws_one', worktreeId: record.worktreeId, sessionId: 's_no_activity' });
      await provider.removeWorktree({ workspaceId: 'ws_one', worktreeId: record.worktreeId, mutationToken: await mutationTokenFor(provider, 'ws_one', record.worktreeId) });
      const mutationToken = await mutationTokenFor(provider, 'ws_one', record.worktreeId);
      const sessionsBefore = await dsh.listSessions();
      let activityReads = 0;
      dsh.readWorktreeActivity = async () => {
        activityReads += 1;
        throw new Error('Activity unavailable');
      };
      await provider[operation]({ workspaceId: 'ws_one', worktreeId: record.worktreeId, mutationToken });
      assert.equal(activityReads, 0);
      assert.deepEqual(await dsh.listSessions(), sessionsBefore);
      assert.equal(await exists(record.absolutePath), operation === 'forgetWorktree');
      const snapshot = await sidecar.read('ws_one');
      if (operation === 'forgetWorktree') {
        assert.equal(snapshot.worktrees.length, 0);
        assert.equal(snapshot.bindings.length, 0);
      } else {
        assert.equal(snapshot.worktrees[0].diskCleanup, 'completed');
        assert.equal(snapshot.bindings[0].status, 'detached');
      }
    });
  });
}
for (const source of ['plugin', 'external']) {
  for (const removedDirectory of [true, false]) {
    test(`clean ${source} worktree with missing Git file: directory absent=${removedDirectory}`, async () => {
      await withGitFixture(async ({ provider, dsh, sidecar, workspaceRoot, tempRoot, dshHome }) => {
        const record = source === 'plugin'
          ? await provider.createWorktree({ workspaceId: 'ws_one', branch: 'main', newBranch: 'feature/missing-clean' })
          : await provider.importWorktree({ workspaceId: 'ws_one', absolutePath: await addExternalWorktree(workspaceRoot, tempRoot) });
        dsh.addSession({ sessionId: 's_missing_clean', cwd: record.absolutePath });
        await provider.bindSession({ workspaceId: 'ws_one', worktreeId: record.worktreeId, sessionId: 's_missing_clean' });
        await provider.removeWorktree({ workspaceId: 'ws_one', worktreeId: record.worktreeId, mutationToken: await mutationTokenFor(provider, 'ws_one', record.worktreeId) });
        const token = await mutationTokenFor(provider, 'ws_one', record.worktreeId);
        if (removedDirectory) {
          await rm(record.absolutePath, { recursive: true });
        } else {
          await rm(path.join(record.absolutePath, '.git'));
          await writeFile(path.join(record.absolutePath, 'keep.txt'), 'uncommitted data');
        }
        const gitBefore = (await runGit(workspaceRoot, ['worktree', 'list', '--porcelain'])).stdout;
        const sessionsBefore = await dsh.listSessions();
        let removals = 0;
        class CountingGit extends LocalGitAdapter {
          async removeWorktree(...args) {
            removals += 1;
            return super.removeWorktree(...args);
          }
        }
        const cleaner = createWorktreeManager({ dsh, dshHome, sidecar, git: new CountingGit() });
        try {
          const clean = () => cleaner.cleanWorktree({ workspaceId: 'ws_one', worktreeId: record.worktreeId, mutationToken: token });
          const originalBytes = await readFile(sidecar.getShardPath('ws_one'), 'utf8');
          await expectCode(cleaner.cleanWorktree({ workspaceId: 'ws_one', worktreeId: record.worktreeId, mutationToken: 'stale' }), 'WORKTREE_STATE_CONFLICT');
          assert.equal(await readFile(sidecar.getShardPath('ws_one'), 'utf8'), originalBytes);
          await clean();
          assert.equal(removals, 0);
          const snapshot = await sidecar.read('ws_one');
          assert.equal(snapshot.worktrees[0].diskCleanup, 'completed');
          assert.equal(snapshot.bindings[0].status, 'detached');
          assert.equal(snapshot.pendingOperation, undefined);
          assert.equal(snapshot.recoveryIssues, undefined);
          const completedBytes = await readFile(sidecar.getShardPath('ws_one'), 'utf8');
          await cleaner.cleanWorktree({ workspaceId: 'ws_one', worktreeId: record.worktreeId, mutationToken: await mutationTokenFor(cleaner, 'ws_one', record.worktreeId) });
          assert.equal(await readFile(sidecar.getShardPath('ws_one'), 'utf8'), completedBytes);
          if (!removedDirectory) {
            assert.equal(await readFile(path.join(record.absolutePath, 'keep.txt'), 'utf8'), 'uncommitted data');
            assert.equal(await exists(record.absolutePath), true);
          }
          assert.deepEqual(await dsh.listSessions(), sessionsBefore);
          assert.equal((await runGit(workspaceRoot, ['worktree', 'list', '--porcelain'])).stdout, gitBefore);
        } finally {
          await cleaner.close();
        }
      });
    });
  }
}
test('clean does not classify a dangling .git symlink as missing metadata', async () => {
  await withGitFixture(async ({ provider, sidecar, tempRoot }) => {
    const record = await provider.createWorktree({ workspaceId: 'ws_one', branch: 'main', newBranch: 'feature/dangling-git' });
    await provider.removeWorktree({ workspaceId: 'ws_one', worktreeId: record.worktreeId, mutationToken: await mutationTokenFor(provider, 'ws_one', record.worktreeId) });
    const mutationToken = await mutationTokenFor(provider, 'ws_one', record.worktreeId);
    await rm(path.join(record.absolutePath, '.git'));
    await symlink(path.join(tempRoot, 'absent-git-metadata'), path.join(record.absolutePath, '.git'));
    await writeFile(path.join(record.absolutePath, 'keep.txt'), 'keep residual files');
    await assert.rejects(provider.cleanWorktree({ workspaceId: 'ws_one', worktreeId: record.worktreeId, mutationToken }));
    assert.equal((await sidecar.read('ws_one')).worktrees[0].diskCleanup, undefined);
    assert.equal(await readFile(path.join(record.absolutePath, 'keep.txt'), 'utf8'), 'keep residual files');
  });
});

test('unarchive restores an archived worktree to active status', async () => {
  await withGitFixture(async ({ provider, sidecar }) => {
    const record = await provider.createWorktree({ workspaceId: 'ws_one', branch: 'main', newBranch: 'feature/unarchive-test' });
    const archiveToken = await mutationTokenFor(provider, 'ws_one', record.worktreeId);
    await provider.removeWorktree({ workspaceId: 'ws_one', worktreeId: record.worktreeId, mutationToken: archiveToken });

    const archivedSnapshot = await sidecar.read('ws_one');
    assert.equal(archivedSnapshot.worktrees[0].status, 'removed');

    const unarchiveToken = await mutationTokenFor(provider, 'ws_one', record.worktreeId);
    await provider.unarchiveWorktree({ workspaceId: 'ws_one', worktreeId: record.worktreeId, mutationToken: unarchiveToken });

    const restoredSnapshot = await sidecar.read('ws_one');
    assert.equal(restoredSnapshot.worktrees[0].status, 'active');
    assert.equal(restoredSnapshot.worktrees[0].diskCleanup, undefined);

    const worktrees = await provider.listWorktrees({ workspaceId: 'ws_one' });
    assert.equal(worktrees[0].status, 'active');
    assert.equal(worktrees[0].health, 'ready');
  });
});

test('unarchive rejects physical path aliases that conflict with an active Worktree', async () => {
  await withGitFixture(async ({ provider, sidecar, workspaceRoot, tempRoot }) => {
    const firstPath = await addExternalWorktree(workspaceRoot, tempRoot, 'feature/unarchive-alias-one');
    const secondPath = await addExternalWorktree(workspaceRoot, tempRoot, 'feature/unarchive-alias-two');
    const first = await provider.importWorktree({ workspaceId: 'ws_one', absolutePath: firstPath });
    const second = await provider.importWorktree({ workspaceId: 'ws_one', absolutePath: secondPath });
    await provider.removeWorktree({
      workspaceId: 'ws_one',
      worktreeId: second.worktreeId,
      mutationToken: await mutationTokenFor(provider, 'ws_one', second.worktreeId),
    });

    const aliasPath = path.join(tempRoot, 'unarchive-alias');
    await symlink(first.absolutePath, aliasPath, 'junction');
    await sidecar.mutate('ws_one', (snapshot) => ({
      result: undefined,
      snapshot: {
        ...snapshot,
        worktrees: snapshot.worktrees.map((candidate) =>
          candidate.worktreeId === second.worktreeId ? { ...candidate, absolutePath: aliasPath } : candidate,
        ),
      },
    }));

    await assert.rejects(
      provider.unarchiveWorktree({
        workspaceId: 'ws_one',
        worktreeId: second.worktreeId,
        mutationToken: await mutationTokenFor(provider, 'ws_one', second.worktreeId),
      }),
      { code: 'WORKTREE_STATE_CONFLICT' },
    );
  });
});

test('unarchive rejects cleaned worktrees and conflict states', async () => {
  await withGitFixture(async ({ provider }) => {
    const record = await provider.createWorktree({ workspaceId: 'ws_one', branch: 'main', newBranch: 'feature/unarchive-conflict' });
    const archiveToken = await mutationTokenFor(provider, 'ws_one', record.worktreeId);
    await provider.removeWorktree({ workspaceId: 'ws_one', worktreeId: record.worktreeId, mutationToken: archiveToken });

    const cleanToken = await mutationTokenFor(provider, 'ws_one', record.worktreeId);
    await provider.cleanWorktree({ workspaceId: 'ws_one', worktreeId: record.worktreeId, mutationToken: cleanToken });

    const staleToken = await mutationTokenFor(provider, 'ws_one', record.worktreeId);
    await assert.rejects(
      provider.unarchiveWorktree({ workspaceId: 'ws_one', worktreeId: record.worktreeId, mutationToken: staleToken }),
      { code: 'WORKTREE_STATE_CONFLICT' }
    );
  });
});

test('missing Workspace root mid-operation classifies Git file/diff, bindSession, and unarchive as WORKSPACE_ROOT_MISSING', async () => {
  await withGitFixture(async ({ workspaceRoot, tempRoot, dshHome }) => {
    const baseGit = new LocalGitAdapter();
    let onListWorktrees;
    const wrappedGit = Object.create(baseGit);
    wrappedGit.listWorktrees = async (...args) => {
      if (onListWorktrees) {
        const hook = onListWorktrees;
        onListWorktrees = undefined;
        await hook();
      }
      return baseGit.listWorktrees(...args);
    };
    const moved = path.join(tempRoot, 'moved-race-ws');
    let boundCwd = '';
    const dsh = {
      getWorkspace: async (workspaceId) =>
        workspaceId === 'ws_one' ? { workspaceId, rootPath: workspaceRoot, title: 'Workspace One' } : undefined,
      getSession: async (sessionId) => ({
        sessionId,
        workspaceId: 'ws_one',
        cwd: boundCwd,
      }),
    };
    const provider = createWorktreeManager({ dsh, dshHome, git: wrappedGit });
    const record = await provider.createWorktree({ workspaceId: 'ws_one', branch: 'main', newBranch: 'feature/race-check' });
    await writeFile(path.join(record.absolutePath, 'change.txt'), 'hello\n');
    await runGit(record.absolutePath, ['add', 'change.txt']);
    await runGit(record.absolutePath, ['commit', '-m', 'add change']);
    const head = (await runGit(record.absolutePath, ['rev-parse', 'HEAD'])).stdout.trim();
    boundCwd = record.absolutePath;

    // 1. listWorktreeCommitFiles when root disappears during listWorktrees inside resolveWorktree
    onListWorktrees = () => rename(workspaceRoot, moved);
    await assert.rejects(
      provider.listWorktreeCommitFiles({ workspaceId: 'ws_one', worktreeId: record.worktreeId, commit: head, baseBranch: 'main' }),
      { code: 'WORKSPACE_ROOT_MISSING', details: { workspaceId: 'ws_one', rootPath: workspaceRoot } },
    );
    await rename(moved, workspaceRoot);

    // 2. getWorktreeCommitFileDiff when root disappears during listWorktrees inside resolveWorktree
    onListWorktrees = () => rename(workspaceRoot, moved);
    await assert.rejects(
      provider.getWorktreeCommitFileDiff({ workspaceId: 'ws_one', worktreeId: record.worktreeId, commit: head, path: 'change.txt', baseBranch: 'main' }),
      { code: 'WORKSPACE_ROOT_MISSING', details: { workspaceId: 'ws_one', rootPath: workspaceRoot } },
    );
    await rename(moved, workspaceRoot);

    // 3. unarchiveWorktree when root disappears during listWorktrees inside mutate
    const archiveToken = await mutationTokenFor(provider, 'ws_one', record.worktreeId);
    await provider.removeWorktree({ workspaceId: 'ws_one', worktreeId: record.worktreeId, mutationToken: archiveToken });
    const unarchiveToken = await mutationTokenFor(provider, 'ws_one', record.worktreeId);
    onListWorktrees = () => rename(workspaceRoot, moved);
    await assert.rejects(
      provider.unarchiveWorktree({ workspaceId: 'ws_one', worktreeId: record.worktreeId, mutationToken: unarchiveToken }),
      { code: 'WORKSPACE_ROOT_MISSING', details: { workspaceId: 'ws_one', rootPath: workspaceRoot } },
    );
    await rename(moved, workspaceRoot);

    // Restore and test bindSession race inside resolveWorktreeWorkspaceRecord
    await provider.unarchiveWorktree({ workspaceId: 'ws_one', worktreeId: record.worktreeId, mutationToken: unarchiveToken });
    const origGetSession = dsh.getSession;
    dsh.getSession = async (sessionId) => {
      const result = await origGetSession(sessionId);
      await rename(workspaceRoot, moved);
      return result;
    };
    await assert.rejects(
      provider.bindSession({ workspaceId: 'ws_one', worktreeId: record.worktreeId, sessionId: 'session-race' }),
      { code: 'WORKSPACE_ROOT_MISSING', details: { workspaceId: 'ws_one', rootPath: workspaceRoot } },
    );
    await rename(moved, workspaceRoot);
  });
});

test('aborted Git history reads do not misclassify concurrent Workspace root disappearance as WORKSPACE_ROOT_MISSING', async () => {
  await withGitFixture(async ({ workspaceRoot, tempRoot, dshHome }) => {
    const moved = path.join(tempRoot, 'moved-abort-ws');
    const dsh = {
      getWorkspace: async (workspaceId) =>
        workspaceId === 'ws_one' ? { workspaceId, rootPath: workspaceRoot, title: 'Workspace One' } : undefined,
      getSession: async () => undefined,
    };
    const makeAbortingProvider = (hookFn) => {
      const baseGit = new LocalGitAdapter();
      const wrappedGit = Object.create(baseGit);
      let armed = true;
      wrappedGit.listWorktrees = async (...args) => {
        if (armed) {
          armed = false;
          await hookFn();
        }
        return baseGit.listWorktrees(...args);
      };
      return createWorktreeManager({ dsh, dshHome, git: wrappedGit });
    };

    // Seed a managed Worktree and commit first using a clean manager.
    const setup = createWorktreeManager({ dsh, dshHome, git: new LocalGitAdapter() });
    const record = await setup.createWorktree({ workspaceId: 'ws_one', branch: 'main', newBranch: 'feature/abort-check' });
    await writeFile(path.join(record.absolutePath, 'abort.txt'), 'hello\n');
    await runGit(record.absolutePath, ['add', 'abort.txt']);
    await runGit(record.absolutePath, ['commit', '-m', 'add abort test file']);
    const head = (await runGit(record.absolutePath, ['rev-parse', 'HEAD'])).stdout.trim();
    await setup.close();

    // 1. Aborted listWorktreeCommitFiles when Workspace root disappears concurrently.
    let closingFiles;
    const filesProvider = makeAbortingProvider(async () => {
      await rename(workspaceRoot, moved);
      closingFiles = filesProvider.close();
    });
    await assert.rejects(
      filesProvider.listWorktreeCommitFiles({ workspaceId: 'ws_one', worktreeId: record.worktreeId, commit: head, baseBranch: 'main' }),
      (error) => {
        assert.notEqual(error?.code, 'WORKSPACE_ROOT_MISSING', 'aborted read must not be rewritten as WORKSPACE_ROOT_MISSING');
        return true;
      },
    );
    await closingFiles;
    await rename(moved, workspaceRoot);

    // 2. Aborted listWorktreeCommits when Workspace root disappears concurrently.
    let closingCommits;
    const commitsProvider = makeAbortingProvider(async () => {
      await rename(workspaceRoot, moved);
      closingCommits = commitsProvider.close();
    });
    await assert.rejects(
      commitsProvider.listWorktreeCommits({ workspaceId: 'ws_one', worktreeId: record.worktreeId, baseBranch: 'main' }),
      (error) => {
        assert.notEqual(error?.code, 'WORKSPACE_ROOT_MISSING', 'aborted read must not be rewritten as WORKSPACE_ROOT_MISSING');
        return true;
      },
    );
    await closingCommits;
    await rename(moved, workspaceRoot);
  });
});
