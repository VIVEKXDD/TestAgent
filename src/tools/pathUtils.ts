import * as path from 'node:path';

/**
 * Resolves a user/agent-supplied path inside `rootDir` and throws if it escapes `rootDir`.
 */
export function resolveSafePath(rootDir: string, targetPath = '.'): string {
  const normalizedRoot = path.resolve(rootDir);
  const resolved = path.resolve(normalizedRoot, targetPath);
  const relative = path.relative(normalizedRoot, resolved);

  if (
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new Error(`Access denied: path "${targetPath}" escapes workspace root.`);
  }

  return resolved;
}

export function toWorkspaceRelative(rootDir: string, absPath: string): string {
  const rel = path.relative(path.resolve(rootDir), absPath);
  return (rel || '.').split(path.sep).join('/');
}
