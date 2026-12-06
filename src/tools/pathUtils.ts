import * as fs from 'node:fs/promises';
import * as path from 'node:path';

function isInsideRoot(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return !(
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  );
}

/**
 * Resolves a user/agent-supplied path inside `rootDir` and throws if it escapes `rootDir`.
 */
export function resolveSafePath(rootDir: string, targetPath = '.'): string {
  const normalizedRoot = path.resolve(rootDir);
  const resolved = path.resolve(normalizedRoot, targetPath);
  if (!isInsideRoot(normalizedRoot, resolved)) {
    throw new Error(`Access denied: path "${targetPath}" escapes workspace root.`);
  }
  return resolved;
}

/**
 * Verifies that `resolvedPath` (or its nearest existing ancestor) does not follow a symlink
 * outside `rootDir`.
 */
export async function assertNoSymlinkEscape(
  rootDir: string,
  resolvedPath: string,
  realpathFn: (p: string) => Promise<string> = fs.realpath
): Promise<string> {
  const realRoot = await realpathFn(path.resolve(rootDir));
  let probe = path.resolve(resolvedPath);

  while (true) {
    try {
      const realProbe = await realpathFn(probe);
      if (!isInsideRoot(realRoot, realProbe)) {
        throw new Error(`Access denied: symlink target "${probe}" escapes workspace root.`);
      }
      return realProbe;
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw err;
      }
      const parent = path.dirname(probe);
      if (parent === probe) {
        throw new Error(`Access denied: could not verify path "${resolvedPath}".`);
      }
      probe = parent;
    }
  }
}

export function toWorkspaceRelative(rootDir: string, absPath: string): string {
  const rel = path.relative(path.resolve(rootDir), absPath);
  return (rel || '.').split(path.sep).join('/');
}
