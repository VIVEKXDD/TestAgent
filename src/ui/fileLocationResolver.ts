import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { assertNoSymlinkEscape, resolveSafePath } from '../tools/pathUtils.js';

const SKIP_WALK_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'out',
  'out-test',
  '.next',
  '.nuxt',
  '.output',
  '.svelte-kit',
  '.astro',
  '.vercel',
  '.netlify',
  '.turbo',
  '.cache',
  '.parcel-cache',
  '.vite',
  '.open-next',
  '.wrangler',
  '.expo',
  'storybook-static',
  'build',
  'coverage',
  '.venv',
  'venv',
  '__pycache__',
  'target',
]);

export interface ResolvedWorkspaceFile {
  rootDir: string;
  absPath: string;
  relPath: string;
}

export type ResolveFileLocationOutcome =
  | { status: 'resolved'; match: ResolvedWorkspaceFile }
  | { status: 'ambiguous'; candidates: ResolvedWorkspaceFile[] }
  | { status: 'not_found'; cleanedInput: string; reason: string };

/**
 * Clean a raw file path or file:// URI clicked in the webview into a normalized path string.
 */
export function normalizeRawFileReference(rawFile: string): string {
  let clean = String(rawFile ?? '').trim();
  clean = clean.replace(/^[`"'(\[<]+|[`"')\]>,.;!?]+$/g, '').trim();

  if (/^file:\/\//i.test(clean)) {
    clean = clean.replace(/^file:\/\//i, '');
    // Handle file:///c%3A/... -> /c:/... -> c:/...
    try {
      clean = decodeURIComponent(clean);
    } catch {
      // Keep original if percent-decoding fails
    }
    if (/^\/[a-zA-Z]:/.test(clean)) {
      clean = clean.slice(1);
    } else if (!clean.startsWith('/') && /^\/+/.test(clean) === false) {
      // keep as-is
    }
    // Trim leading slashes before drive letter or convert file://localhost/
    clean = clean.replace(/^localhost\//i, '/').replace(/^\/+([a-zA-Z]:[\\/])/, '$1');
  }

  // Strip trailing :line / :line:col / #Lline if somehow included
  clean = clean.replace(/(?::\d+(?::\d+|-\d+)?|#L\d+(?:-L?\d+)?)$/i, '');
  clean = clean.replace(/\\/g, '/').replace(/^\.\//, '');
  return clean;
}

async function isExistingSafeFile(rootDir: string, absPath: string): Promise<boolean> {
  try {
    await assertNoSymlinkEscape(rootDir, absPath);
    const stat = await fs.stat(absPath);
    return stat.isFile();
  } catch {
    return false;
  }
}

async function walkWorkspaceFiles(rootDir: string, maxFiles = 20_000): Promise<string[]> {
  const results: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    if (results.length >= maxFiles) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (results.length >= maxFiles) return;
      if (entry.isDirectory()) {
        if (SKIP_WALK_DIRS.has(entry.name)) continue;
        await walk(path.join(dir, entry.name));
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        results.push(path.relative(rootDir, path.join(dir, entry.name)).replace(/\\/g, '/'));
      }
    }
  };
  await walk(rootDir);
  return results;
}

function suffixMatchScore(relPath: string, queryNorm: string): number {
  const relCmp = process.platform === 'win32' ? relPath.toLowerCase() : relPath;
  const queryCmp = process.platform === 'win32' ? queryNorm.toLowerCase() : queryNorm;
  if (relCmp === queryCmp) return 10_000 + queryCmp.length;
  if (relCmp.endsWith(`/${queryCmp}`)) return 5_000 + queryCmp.length;

  const queryParts = queryCmp.split('/').filter(Boolean);
  const relParts = relCmp.split('/').filter(Boolean);
  // Count matching trailing segments from the right (at least basename must match)
  let matchedSegments = 0;
  while (
    matchedSegments < queryParts.length &&
    matchedSegments < relParts.length &&
    queryParts[queryParts.length - 1 - matchedSegments] === relParts[relParts.length - 1 - matchedSegments]
  ) {
    matchedSegments += 1;
  }
  if (matchedSegments === 0) return 0;
  // Prefer matches where full basename matched (always true when matchedSegments >= 1)
  return matchedSegments * 100 - relParts.length;
}

/**
 * Resolve a clicked file reference generally across any single-root, nested-monorepo, or multi-root workspace.
 * Handles:
 *  - Exact workspace-relative paths
 *  - Absolute paths & file:// URIs inside any workspace root
 *  - Duplicated workspace root folder prefixes (e.g. `myrepo/src/a.ts` when `myrepo` is open)
 *  - Parent prefixes stripped when user opened a nested subfolder (e.g. `apps/web/src/a.ts` when `apps/web` is open)
 *  - Subfolder monorepo paths missing leading folders (e.g. `deploy/supabase/setup.test.ts` -> `apps/api/deploy/supabase/setup.test.ts`)
 *  - Bare filenames matched uniquely across the workspace
 */
export async function resolveWorkspaceFilePath(
  workspaceRoots: string[],
  rawFile: string,
  options?: {
    findFilesFallback?: (globPattern: string) => Promise<string[]>;
  }
): Promise<ResolveFileLocationOutcome> {
  const cleaned = normalizeRawFileReference(rawFile);
  if (!cleaned || workspaceRoots.length === 0) {
    return {
      status: 'not_found',
      cleanedInput: cleaned,
      reason: 'No open workspace folder or empty file reference.',
    };
  }

  const normalizedRoots = workspaceRoots.map((r) => path.resolve(r));

  // 1. Absolute path or URI pointing directly inside one of the workspace roots
  if (path.isAbsolute(cleaned) || /^[a-zA-Z]:\//.test(cleaned)) {
    const absQuery = path.resolve(cleaned);
    for (const rootDir of normalizedRoots) {
      const rel = path.relative(rootDir, absQuery);
      const isInside = rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
      if (isInside && (await isExistingSafeFile(rootDir, absQuery))) {
        return {
          status: 'resolved',
          match: { rootDir, absPath: absQuery, relPath: rel.replace(/\\/g, '/') },
        };
      }
    }
  }

  // 2. Direct / prefix-adjusted relative path checks inside each workspace root
  const parts = cleaned.split('/').filter(Boolean);
  for (const rootDir of normalizedRoots) {
    const rootBase = path.basename(rootDir).toLowerCase();
    const candidates: string[] = [cleaned];

    // If path begins with the opened root folder name (e.g., Brandbid/apps/web/...)
    if (parts.length > 1 && parts[0].toLowerCase() === rootBase) {
      candidates.push(parts.slice(1).join('/'));
    }

    // If user opened a nested subdirectory and reference came from parent git diff (strip leading folders)
    for (let i = 1; i < parts.length; i++) {
      candidates.push(parts.slice(i).join('/'));
    }

    for (const cand of candidates) {
      try {
        const absPath = resolveSafePath(rootDir, cand);
        if (await isExistingSafeFile(rootDir, absPath)) {
          return {
            status: 'resolved',
            match: { rootDir, absPath, relPath: cand },
          };
        }
      } catch {
        // Ignore traversal/invalid candidate
      }
    }
  }

  // 3. Suffix / basename search across workspace (supports monorepo sub-packages & missing folder prefixes)
  const basename = parts[parts.length - 1] ?? cleaned;
  const candidateMap = new Map<string, { item: ResolvedWorkspaceFile; score: number }>();

  if (options?.findFilesFallback && basename) {
    try {
      const foundPaths = await options.findFilesFallback(`**/${basename}`);
      for (const abs of foundPaths) {
        const resolvedAbs = path.resolve(abs);
        for (const rootDir of normalizedRoots) {
          const rel = path.relative(rootDir, resolvedAbs);
          if (!rel.startsWith('..') && !path.isAbsolute(rel) && (await isExistingSafeFile(rootDir, resolvedAbs))) {
            const relPosix = rel.replace(/\\/g, '/');
            const score = suffixMatchScore(relPosix, cleaned);
            if (score > 0) {
              candidateMap.set(resolvedAbs, {
                item: { rootDir, absPath: resolvedAbs, relPath: relPosix },
                score,
              });
            }
            break;
          }
        }
      }
    } catch {
      // Fall back to direct FS walk below
    }
  }

  if (candidateMap.size === 0) {
    for (const rootDir of normalizedRoots) {
      const files = await walkWorkspaceFiles(rootDir);
      for (const relPosix of files) {
        const score = suffixMatchScore(relPosix, cleaned);
        if (score <= 0) continue;
        try {
          const absPath = resolveSafePath(rootDir, relPosix);
          if (await isExistingSafeFile(rootDir, absPath)) {
            candidateMap.set(absPath, {
              item: { rootDir, absPath, relPath: relPosix },
              score,
            });
          }
        } catch {
          // Ignore unsafe symlink
        }
      }
    }
  }

  if (candidateMap.size === 0) {
    return {
      status: 'not_found',
      cleanedInput: cleaned,
      reason: `File "${cleaned}" does not exist in the current workspace (it may have been moved, deleted, or excluded).`,
    };
  }

  const ranked = [...candidateMap.values()].sort((a, b) => b.score - a.score);
  const topScore = ranked[0].score;
  const topMatches = ranked.filter((r) => r.score === topScore).map((r) => r.item);
  if (topMatches.length === 1) {
    return { status: 'resolved', match: topMatches[0] };
  }
  return { status: 'ambiguous', candidates: topMatches.slice(0, 15) };
}
