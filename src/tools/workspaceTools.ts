import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { Type } from '@google/genai';
import { assertNoSymlinkEscape, resolveSafePath, toWorkspaceRelative } from './pathUtils.js';
import { detectPromptInjectionSignals } from './promptGuard.js';
import type { ToolContext, ToolDefinition } from './types.js';

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'out',
  'out-test',
  '.venv',
  'venv',
  '__pycache__',
  '.next',
  'target',
  'build',
]);

async function collectFiles(
  rootDir: string,
  startDir: string,
  recursive: boolean,
  maxEntries: number,
  results: string[]
): Promise<void> {
  if (results.length >= maxEntries) {
    return;
  }
  const entries = await fs.readdir(startDir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    if (results.length >= maxEntries) {
      break;
    }
    if (IGNORED_DIRS.has(entry.name)) {
      continue;
    }
    const fullPath = path.join(startDir, entry.name);
    const rel = toWorkspaceRelative(rootDir, fullPath);
    if (entry.isDirectory()) {
      results.push(`${rel}/`);
      if (recursive) {
        await collectFiles(rootDir, fullPath, true, maxEntries, results);
      }
    } else {
      results.push(rel);
    }
  }
}

async function confirmWrite(
  ctx: ToolContext,
  toolName: string,
  summary: string,
  details?: string
): Promise<boolean> {
  if (!ctx.requestApproval) {
    return true;
  }
  return ctx.requestApproval({
    id: `${ctx.agentId}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    toolName,
    risk: 'write',
    summary,
    details,
  });
}

export function createWorkspaceTools(): ToolDefinition[] {
  const listFiles: ToolDefinition = {
    risk: 'read',
    declaration: {
      name: 'list_files',
      description: 'List files and directories inside the workspace (ignores node_modules, .git, dist).',
      parameters: {
        type: Type.OBJECT,
        properties: {
          path: { type: Type.STRING, description: 'Relative directory path (defaults to ".").' },
          recursive: { type: Type.BOOLEAN, description: 'Whether to list recursively (default true).' },
          maxEntries: { type: Type.INTEGER, description: 'Maximum entries to return (default 200).' },
        },
      },
    },
    execute: async (args, ctx) => {
      const target = resolveSafePath(ctx.rootDir, String(args.path ?? '.'));
      await assertNoSymlinkEscape(ctx.rootDir, target);
      const recursive = args.recursive !== false;
      const maxEntries = Math.min(Math.max(Number(args.maxEntries ?? 200), 1), 500);
      const entries: string[] = [];
      await collectFiles(ctx.rootDir, target, recursive, maxEntries, entries);
      return {
        directory: toWorkspaceRelative(ctx.rootDir, target),
        count: entries.length,
        truncated: entries.length >= maxEntries,
        entries,
      };
    },
  };

  const readFile: ToolDefinition = {
    risk: 'read',
    declaration: {
      name: 'read_file',
      description: 'Read a text file in the workspace with line numbers.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          path: { type: Type.STRING, description: 'Relative path to the file.' },
          startLine: { type: Type.INTEGER, description: '1-based start line (default 1).' },
          endLine: { type: Type.INTEGER, description: '1-based inclusive end line (default startLine + 199).' },
        },
        required: ['path'],
      },
    },
    execute: async (args, ctx) => {
      const target = resolveSafePath(ctx.rootDir, String(args.path));
      await assertNoSymlinkEscape(ctx.rootDir, target);
      const raw = await fs.readFile(target, 'utf8');
      const lines = raw.split(/\r?\n/);
      const startLine = Math.max(1, Number(args.startLine ?? 1));
      const endLine = Math.min(lines.length, Number(args.endLine ?? startLine + 199));
      const slice = lines.slice(startLine - 1, endLine);
      const numbered = slice.map((line, i) => `${startLine + i}: ${line}`).join('\n');
      const injectionWarnings = detectPromptInjectionSignals(numbered);
      return {
        path: toWorkspaceRelative(ctx.rootDir, target),
        totalLines: lines.length,
        startLine,
        endLine,
        content: numbered,
        ...(injectionWarnings.length > 0 ? { promptInjectionWarnings: injectionWarnings } : {}),
      };
    },
  };

  const searchText: ToolDefinition = {
    risk: 'read',
    declaration: {
      name: 'search_text',
      description: 'Search for text or a regex pattern across workspace source files.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          query: { type: Type.STRING, description: 'Substring or regex pattern to search for.' },
          path: { type: Type.STRING, description: 'Optional relative subdirectory or file (default ".").' },
          isRegex: { type: Type.BOOLEAN, description: 'Treat query as regular expression (default false).' },
          maxMatches: { type: Type.INTEGER, description: 'Maximum matching lines to return (default 50).' },
        },
        required: ['query'],
      },
    },
    execute: async (args, ctx) => {
      const query = String(args.query);
      const target = resolveSafePath(ctx.rootDir, String(args.path ?? '.'));
      await assertNoSymlinkEscape(ctx.rootDir, target);
      const isRegex = Boolean(args.isRegex);
      const maxMatches = Math.min(Math.max(Number(args.maxMatches ?? 50), 1), 200);
      const regex = isRegex ? new RegExp(query, 'i') : null;
      const needle = query.toLowerCase();

      const matches: Array<{ file: string; line: number; text: string }> = [];

      const scanPath = async (p: string): Promise<void> => {
        if (matches.length >= maxMatches) {
          return;
        }
        const stat = await fs.stat(p);
        if (stat.isDirectory()) {
          const entries = await fs.readdir(p, { withFileTypes: true });
          for (const entry of entries) {
            if (matches.length >= maxMatches) {
              break;
            }
            if (IGNORED_DIRS.has(entry.name)) {
              continue;
            }
            await scanPath(path.join(p, entry.name));
          }
          return;
        }
        if (stat.size > 512 * 1024) {
          return;
        }
        const content = await fs.readFile(p, 'utf8');
        if (content.includes('\u0000')) {
          return;
        }
        const rel = toWorkspaceRelative(ctx.rootDir, p);
        const lines = content.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          const lineText = lines[i];
          const hit = regex ? regex.test(lineText) : lineText.toLowerCase().includes(needle);
          if (hit) {
            matches.push({ file: rel, line: i + 1, text: lineText.trim().slice(0, 240) });
            if (matches.length >= maxMatches) {
              break;
            }
          }
        }
      };

      await scanPath(target);
      return { query, count: matches.length, truncated: matches.length >= maxMatches, matches };
    },
  };

  const writeFile: ToolDefinition = {
    risk: 'write',
    declaration: {
      name: 'write_file',
      description: 'Create or overwrite a file in the workspace.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          path: { type: Type.STRING, description: 'Relative path to the file.' },
          content: { type: Type.STRING, description: 'Full file content to write.' },
        },
        required: ['path', 'content'],
      },
    },
    execute: async (args, ctx) => {
      const target = resolveSafePath(ctx.rootDir, String(args.path));
      await assertNoSymlinkEscape(ctx.rootDir, target);
      const rel = toWorkspaceRelative(ctx.rootDir, target);
      const content = String(args.content ?? '');

      const approved = await confirmWrite(
        ctx,
        'write_file',
        `Write file "${rel}" (${content.split(/\r?\n/).length} lines)`,
        content.slice(0, 800)
      );
      if (!approved) {
        return { error: `User declined write_file on "${rel}".` };
      }

      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, content, 'utf8');
      return { written: rel, bytes: Buffer.byteLength(content, 'utf8') };
    },
  };

  const editFile: ToolDefinition = {
    risk: 'write',
    declaration: {
      name: 'edit_file',
      description: 'Replace an exact text snippet inside an existing workspace file.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          path: { type: Type.STRING, description: 'Relative path to the file.' },
          target: { type: Type.STRING, description: 'Exact existing text to replace.' },
          replacement: { type: Type.STRING, description: 'New text to insert.' },
          replaceAll: { type: Type.BOOLEAN, description: 'Replace all occurrences (default false; requires unique match if false).' },
        },
        required: ['path', 'target', 'replacement'],
      },
    },
    execute: async (args, ctx) => {
      const targetPath = resolveSafePath(ctx.rootDir, String(args.path));
      await assertNoSymlinkEscape(ctx.rootDir, targetPath);
      const rel = toWorkspaceRelative(ctx.rootDir, targetPath);
      const targetText = String(args.target);
      const replacement = String(args.replacement);
      const replaceAll = Boolean(args.replaceAll);

      if (!targetText) {
        return { error: 'target must be non-empty.' };
      }

      const current = await fs.readFile(targetPath, 'utf8');
      const occurrences = current.split(targetText).length - 1;
      if (occurrences === 0) {
        return { error: `Target snippet not found in "${rel}".` };
      }
      if (!replaceAll && occurrences > 1) {
        return { error: `Target snippet matched ${occurrences} times in "${rel}". Include more context or set replaceAll=true.` };
      }

      const approved = await confirmWrite(
        ctx,
        'edit_file',
        `Edit "${rel}" (${occurrences} replacement${occurrences > 1 ? 's' : ''})`,
        `- ${targetText.slice(0, 300)}\n+ ${replacement.slice(0, 300)}`
      );
      if (!approved) {
        return { error: `User declined edit_file on "${rel}".` };
      }

      const updated = replaceAll
        ? current.split(targetText).join(replacement)
        : current.replace(targetText, replacement);

      await fs.writeFile(targetPath, updated, 'utf8');
      return { edited: rel, replacements: replaceAll ? occurrences : 1 };
    },
  };

  return [listFiles, readFile, searchText, writeFile, editFile];
}
