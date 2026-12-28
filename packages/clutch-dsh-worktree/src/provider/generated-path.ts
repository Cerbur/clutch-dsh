import path from 'node:path';
import { lstat, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { providerError } from './types.js';
import { sameLexicalPath } from './path-identity.js';

/** Dedicated subpool of DSH's default pool, rooted at the source Git checkout. */
export const workspaceWorktreePool = (root: string): string => path.resolve(root, '.agents', 'worktrees', 'clutch');

/** Resolve the configured storage root; empty keeps the repository-local default. */
export function resolveWorktreeRoot(repositoryRoot: string, configuredRoot: string | undefined): string {
  const setting = configuredRoot?.trim() ?? '';
  if (setting === '') return workspaceWorktreePool(repositoryRoot);
  return path.isAbsolute(setting)
    ? path.resolve(setting)
    : path.resolve(repositoryRoot, setting);
}

export function resolveWorktreeTarget(
  repositoryRoot: string,
  worktreeId: string,
  configuredRoot: string | undefined,
): string {
  return path.join(resolveWorktreeRoot(repositoryRoot, configuredRoot), worktreeId);
}

function customRootAncestors(
  repositoryRoot: string,
  root: string,
  target: string,
): readonly string[] {
  const resolvedRoot = path.resolve(root);
  const resolvedRepository = path.resolve(repositoryRoot);
  const ancestors: string[] = [];
  const relative = path.relative(resolvedRepository, resolvedRoot);
  if (
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  ) {
    let current = resolvedRepository;
    for (const segment of relative.split(path.sep)) {
      current = path.join(current, segment);
      ancestors.push(current);
    }
  } else {
    ancestors.push(resolvedRoot);
  }
  ancestors.push(path.resolve(target));
  return ancestors;
}

export function generatedPathAncestors(
  dshHome: string,
  root: string,
  target: string,
  repositoryRoot = root,
  trustedRoots: readonly string[] = [],
): readonly string[] | undefined {
  const pool = workspaceWorktreePool(repositoryRoot);
  const resolvedTarget = path.resolve(target);
  if (sameLexicalPath(path.dirname(resolvedTarget), pool))
    return [path.join(repositoryRoot, '.agents'), path.join(repositoryRoot, '.agents', 'worktrees'), pool, resolvedTarget];
  const previousPool = path.join(root, '.agents', 'clutch-worktrees');
  if (sameLexicalPath(path.dirname(resolvedTarget), previousPool)) return [path.join(root, '.agents'), previousPool, resolvedTarget];
  const legacy = path.resolve(dshHome, 'clutch-dsh-worktree', 'worktree');
  const relative = path.relative(legacy, resolvedTarget);
  const insideWorkspace = path.relative(path.resolve(root), resolvedTarget);
  if (relative && !relative.startsWith('..') && !path.isAbsolute(relative) &&
    (insideWorkspace.startsWith(`..${path.sep}`) || insideWorkspace === '..' || path.isAbsolute(insideWorkspace)))
    return [dshHome, path.dirname(legacy), legacy, resolvedTarget];
  for (const trusted of trustedRoots) {
    const resolvedTrusted = path.resolve(trusted);
    if (sameLexicalPath(path.dirname(resolvedTarget), resolvedTrusted)) {
      return customRootAncestors(repositoryRoot, resolvedTrusted, resolvedTarget);
    }
  }
  return undefined;
}

export async function assertGeneratedPath(
  dshHome: string,
  root: string,
  target: string,
  checkTarget = true,
  repositoryRoot = root,
  trustedRoots: readonly string[] = [],
): Promise<void> {
  const ancestors = generatedPathAncestors(dshHome, root, target, repositoryRoot, trustedRoots);
  if (!ancestors) throw providerError('WORKTREE_IDENTITY_CHANGED', 'Worktree path is outside its trusted pool', { targetPath: target });
  for (const ancestor of checkTarget ? ancestors : ancestors.slice(0, -1)) {
    try {
      if ((await lstat(ancestor)).isSymbolicLink())
        throw providerError('WORKTREE_IDENTITY_CHANGED', 'Worktree pool or target is a symlink', { targetPath: target, path: ancestor });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}

/** The creator of the shared Forge pool supplies its default ignore rule. */
export async function prepareWorktreePool(
  dshHome: string,
  root: string,
  target: string,
  trustedRoots: readonly string[] = [],
): Promise<void> {
  const resolvedTarget = path.resolve(target);
  const targetPool = path.dirname(resolvedTarget);
  if (!sameLexicalPath(targetPool, workspaceWorktreePool(root))) {
    if (!trustedRoots.some((trusted) => sameLexicalPath(path.resolve(trusted), targetPool))) return;
    await assertGeneratedPath(dshHome, root, resolvedTarget, true, root, trustedRoots);
    let freshPool: boolean;
    try {
      freshPool = (await readdir(targetPool)).length === 0;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      freshPool = true;
    }
    await mkdir(targetPool, { recursive: true });
    await assertGeneratedPath(dshHome, root, resolvedTarget, true, root, trustedRoots);
    const relativeToRepository = path.relative(path.resolve(root), path.resolve(targetPool));
    if (
      relativeToRepository !== '' &&
      relativeToRepository !== '..' &&
      !relativeToRepository.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relativeToRepository)
    ) {
      const physicalRepository = await realpath(root);
      const physicalPool = await realpath(targetPool);
      if (!sameLexicalPath(physicalPool, path.resolve(physicalRepository, relativeToRepository))) {
        throw providerError('WORKTREE_IDENTITY_CHANGED', 'Worktree pool escaped its repository', {
          targetPath: resolvedTarget,
        });
      }
      if (freshPool) {
        const ignore = path.join(targetPool, '.gitignore');
        try {
          await writeFile(ignore, '*\n', { flag: 'wx' });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          let link = false;
          try {
            link = (await lstat(ignore)).isSymbolicLink();
          } catch (inspectError) {
            if ((inspectError as NodeJS.ErrnoException).code !== 'ENOENT') throw inspectError;
          }
          if (link) {
            throw providerError('WORKTREE_STATE_CONFLICT', 'Worktree pool ignore file must not be a symlink', {
              path: ignore,
            });
          }
        }
      }
    }
    return;
  }
  await assertGeneratedPath(dshHome, root, resolvedTarget);
  const pool = workspaceWorktreePool(root);
  const shared = path.dirname(pool);
  await mkdir(path.dirname(shared), { recursive: true });
  await assertGeneratedPath(dshHome, root, resolvedTarget);
  let createdShared = false;
  try {
    await mkdir(shared);
    createdShared = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  await assertGeneratedPath(dshHome, root, resolvedTarget);
  if (createdShared) {
    try { await writeFile(path.join(shared, '.gitignore'), '*\n', { flag: 'wx' }); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  await mkdir(pool, { recursive: true });
  await assertGeneratedPath(dshHome, root, resolvedTarget);
  const physicalRoot = await realpath(root);
  const physicalPool = await realpath(pool);
  if (!sameLexicalPath(physicalPool, workspaceWorktreePool(physicalRoot)))
    throw providerError('WORKTREE_IDENTITY_CHANGED', 'Worktree pool escaped its Workspace', { targetPath: resolvedTarget });
  const ignore = path.join(pool, '.gitignore');
  try {
    await writeFile(ignore, '*\n', { flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    if ((await lstat(ignore)).isSymbolicLink() || await readFile(ignore, 'utf8') !== '*\n')
      throw providerError('WORKTREE_STATE_CONFLICT', 'Worktree pool ignore file is not plugin-owned', { path: ignore });
  }
}
