import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, realpath, rename, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import type { WorktreePathSettingsView } from '../contract/path-settings.js';
import { sameLexicalPath } from '../provider/path-identity.js';
import { providerError } from '../provider/types.js';

interface StoredPathSettings {
  readonly version: 1;
  readonly worktreeRoot: string;
  readonly trustedRoots: readonly string[];
}

const EMPTY_SETTINGS: StoredPathSettings = { version: 1, worktreeRoot: '', trustedRoots: [] };

function isInside(parent: string, candidate: string): boolean {
  const relative = path.relative(parent, candidate);
  return relative === '' ||
    (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function isFullyQualifiedAbsolute(value: string): boolean {
  if (!path.isAbsolute(value)) return false;
  if (path.sep !== '\\') return true;
  const root = path.win32.parse(value).root;
  if (/^[A-Za-z]:[\\/]$/u.test(root)) return true;
  return root.startsWith('\\\\') && root.length > 2;
}

/**
 * Canonicalize a storage directory that may not exist yet. The nearest existing
 * ancestor must be a real directory, and the returned path contains no symlink
 * component that existed at validation time.
 */
async function canonicalDirectory(candidate: string, raw: string): Promise<string> {
  let current = path.resolve(candidate);
  const tail: string[] = [];
  for (;;) {
    try {
      const info = await stat(current);
      if (!info.isDirectory()) {
        throw providerError('WORKTREE_PATH_INVALID', 'Worktree storage directory must be a directory', {
          worktreeRoot: raw,
        });
      }
      const physical = await realpath(current);
      return path.join(physical, ...tail.reverse());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        const parent = path.dirname(current);
        if (parent === current) {
          throw providerError('WORKTREE_PATH_INVALID', 'Worktree storage directory is unavailable', {
            worktreeRoot: raw,
          });
        }
        tail.push(path.basename(current));
        current = parent;
        continue;
      }
      if (error instanceof Error && 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOTDIR') {
        throw providerError('WORKTREE_PATH_INVALID', 'Worktree storage directory must be a directory', {
          worktreeRoot: raw,
        });
      }
      if ((error as { readonly code?: string }).code === 'WORKTREE_PATH_INVALID') throw error;
      throw providerError('WORKTREE_PATH_INVALID', 'Unable to resolve Worktree storage directory', {
        worktreeRoot: raw,
        cause: String(error),
      });
    }
  }
}

/** Normalize one user-entered relative or absolute storage directory. */
export async function normalizeWorktreeRootSetting(
  dshHome: string,
  input: string,
): Promise<string> {
  const raw = input.trim();
  if (raw === '') return '';
  if (raw.includes('\0')) {
    throw providerError('WORKTREE_PATH_INVALID', 'Worktree storage directory contains an invalid character', {
      worktreeRoot: input,
    });
  }
  if (!isFullyQualifiedAbsolute(raw)) {
    if (path.isAbsolute(raw) || (path.sep === '\\' && /^[A-Za-z]:/u.test(raw))) {
      throw providerError('WORKTREE_PATH_INVALID', 'Use a fully-qualified absolute or repository-relative path', {
        worktreeRoot: raw,
      });
    }
    const normalized = path.normalize(raw);
    if (
      normalized === '.' ||
      normalized === '..' ||
      normalized.startsWith(`..${path.sep}`) ||
      path.isAbsolute(normalized)
    ) {
      throw providerError('WORKTREE_PATH_INVALID', 'Repository-relative storage must stay inside the repository', {
        worktreeRoot: raw,
      });
    }
    return normalized;
  }
  const resolved = path.resolve(raw);
  if (sameLexicalPath(resolved, path.parse(resolved).root)) {
    throw providerError('WORKTREE_PATH_INVALID', 'Worktree storage directory cannot be a filesystem root', {
      worktreeRoot: raw,
    });
  }
  const canonical = await canonicalDirectory(resolved, raw);
  const pluginRoot = path.resolve(dshHome, 'clutch-dsh-worktree');
  if (isInside(pluginRoot, canonical)) {
    throw providerError('WORKTREE_PATH_INVALID', 'Worktree storage directory cannot be inside the plugin data directory', {
      worktreeRoot: raw,
    });
  }
  return canonical;
}

/**
 * Host-owned global preference for generated Worktree placement. The file is
 * separate from relationship shards; trusted roots retain old generated paths
 * after the preference changes so existing Worktrees stay manageable.
 */
export class WorktreePathSettings {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly dshHome: string) {}

  private get filename(): string {
    return path.join(this.dshHome, 'clutch-dsh-worktree', 'path-settings.json');
  }

  private async load(): Promise<StoredPathSettings> {
    let text: string;
    try {
      text = await readFile(this.filename, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return EMPTY_SETTINGS;
      throw providerError('SIDECAR_UNAVAILABLE', 'Unable to read Worktree path settings', {
        cause: String(error),
      });
    }
    try {
      if (text.length > 32_000) throw new Error('Worktree path settings file is too large');
      const data = JSON.parse(text) as {
        version?: unknown;
        worktreeRoot?: unknown;
        trustedRoots?: unknown;
      };
      if (
        data.version !== 1 ||
        typeof data.worktreeRoot !== 'string' ||
        !Array.isArray(data.trustedRoots) ||
        data.trustedRoots.some((root) => typeof root !== 'string' || !isFullyQualifiedAbsolute(root))
      ) {
        throw new Error('Invalid Worktree path settings');
      }
      return {
        version: 1,
        worktreeRoot: data.worktreeRoot,
        trustedRoots: [...new Set(data.trustedRoots as string[])],
      };
    } catch (error) {
      throw providerError('SIDECAR_CORRUPT', 'Invalid Worktree path settings', {
        cause: String(error),
      });
    }
  }

  private async write(next: StoredPathSettings): Promise<void> {
    const filename = this.filename;
    const directory = path.dirname(filename);
    await mkdir(directory, { recursive: true });
    const temporary = filename + '.' + randomUUID() + '.tmp';
    try {
      const handle = await open(temporary, 'wx', 0o600);
      try {
        await handle.writeFile(JSON.stringify(next) + '\n');
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temporary, filename);
      try {
        const directoryHandle = await open(directory, 'r');
        try {
          await directoryHandle.sync();
        } finally {
          await directoryHandle.close();
        }
      } catch {
        /* Filesystems may not support directory syncing. */
      }
    } finally {
      await unlink(temporary).catch(() => undefined);
    }
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(() => operation());
    this.queue = result.catch(() => undefined);
    return result;
  }

  async read(): Promise<WorktreePathSettingsView> {
    await this.queue.catch(() => undefined);
    const settings = await this.load();
    return { worktreeRoot: settings.worktreeRoot };
  }

  /** Every absolute generated root that may still own an existing Worktree. */
  async trustedRoots(): Promise<readonly string[]> {
    await this.queue.catch(() => undefined);
    const settings = await this.load();
    const roots = [...settings.trustedRoots];
    if (
      settings.worktreeRoot !== '' &&
      isFullyQualifiedAbsolute(settings.worktreeRoot) &&
      !roots.some((root) => sameLexicalPath(root, settings.worktreeRoot))
    ) {
      roots.push(settings.worktreeRoot);
    }
    return roots;
  }

  /** Record the resolved absolute root before a Worktree is created there. */
  rememberRoot(root: string): Promise<void> {
    const resolved = path.resolve(root);
    return this.enqueue(async () => {
      const current = await this.load();
      if (current.trustedRoots.some((candidate) => sameLexicalPath(candidate, resolved))) return;
      await this.write({
        ...current,
        trustedRoots: [...current.trustedRoots, resolved],
      });
    });
  }

  update(worktreeRoot: string, expectedWorktreeRoot: string): Promise<WorktreePathSettingsView> {
    return this.enqueue(async () => {
      const current = await this.load();
      if (current.worktreeRoot !== expectedWorktreeRoot) {
        throw providerError('WORKTREE_STATE_CONFLICT', 'Worktree path settings changed elsewhere; reload and try again', {});
      }
      const normalized = await normalizeWorktreeRootSetting(this.dshHome, worktreeRoot);
      const trustedRoots = [...current.trustedRoots];
      if (
        normalized !== '' &&
        isFullyQualifiedAbsolute(normalized) &&
        !trustedRoots.some((root) => sameLexicalPath(root, normalized))
      ) {
        trustedRoots.push(normalized);
      }
      await this.write({
        version: 1,
        worktreeRoot: normalized,
        trustedRoots,
      });
      return { worktreeRoot: normalized };
    });
  }
}
