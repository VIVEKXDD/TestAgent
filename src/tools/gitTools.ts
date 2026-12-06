import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Type } from '@google/genai';
import type { ToolContext, ToolDefinition } from './types.js';

const execFileAsync = promisify(execFile);

export interface GitExecResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

export async function runGit(args: string[], cwd: string): Promise<GitExecResult> {
  try {
    const { stdout, stderr } = await execFileAsync('git', args, {
      cwd,
      windowsHide: true,
      maxBuffer: 2 * 1024 * 1024,
    });
    return { ok: true, stdout: stdout.trimEnd(), stderr: stderr.trimEnd() };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return {
      ok: false,
      stdout: (e.stdout ?? '').trimEnd(),
      stderr: (e.stderr ?? e.message ?? 'Unknown git error').trimEnd(),
    };
  }
}

export interface ParsedGitStatus {
  branch: string;
  staged: string[];
  unstaged: string[];
  untracked: string[];
}

export function parseGitPorcelain(output: string): ParsedGitStatus {
  const lines = output.split(/\r?\n/).filter(Boolean);
  let branch = 'HEAD';
  const staged: string[] = [];
  const unstaged: string[] = [];
  const untracked: string[] = [];

  for (const line of lines) {
    if (line.startsWith('## ')) {
      branch = line.slice(3).trim();
      continue;
    }
    const indexStatus = line[0];
    const workTreeStatus = line[1];
    const file = line.slice(3).trim();
    if (indexStatus === '?' && workTreeStatus === '?') {
      untracked.push(file);
    } else {
      if (indexStatus && indexStatus !== ' ') {
        staged.push(`${indexStatus} ${file}`);
      }
      if (workTreeStatus && workTreeStatus !== ' ') {
        unstaged.push(`${workTreeStatus} ${file}`);
      }
    }
  }

  return { branch, staged, unstaged, untracked };
}

export async function createGitWorktree(
  repoRoot: string,
  worktreePath: string,
  branchName: string
): Promise<GitExecResult> {
  return runGit(['worktree', 'add', '-b', branchName, worktreePath, 'HEAD'], repoRoot);
}

export async function removeGitWorktree(repoRoot: string, worktreePath: string): Promise<GitExecResult> {
  return runGit(['worktree', 'remove', '--force', worktreePath], repoRoot);
}

async function confirmGitWrite(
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
    risk: 'git_write',
    summary,
    details,
  });
}

export function createGitTools(): ToolDefinition[] {
  const gitStatusTool: ToolDefinition = {
    risk: 'read',
    declaration: {
      name: 'git_status',
      description: 'Inspect current Git branch, staged files, unstaged changes, and untracked files.',
      parameters: { type: Type.OBJECT, properties: {} },
    },
    execute: async (_args, ctx) => {
      const res = await runGit(['status', '--porcelain=v1', '-b'], ctx.rootDir);
      if (!res.ok) {
        return { error: res.stderr || 'Not a git repository.' };
      }
      return { ...parseGitPorcelain(res.stdout) };
    },
  };

  const gitDiffTool: ToolDefinition = {
    risk: 'read',
    declaration: {
      name: 'git_diff',
      description: 'Show Git diff for working tree or staged changes.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          staged: { type: Type.BOOLEAN, description: 'Show staged diff (--cached) instead of working tree.' },
          path: { type: Type.STRING, description: 'Optional file path filter.' },
        },
      },
    },
    execute: async (args, ctx) => {
      const gitArgs = ['diff'];
      if (args.staged) {
        gitArgs.push('--cached');
      }
      if (typeof args.path === 'string' && args.path.trim()) {
        gitArgs.push('--', args.path.trim());
      }
      const res = await runGit(gitArgs, ctx.rootDir);
      if (!res.ok) {
        return { error: res.stderr };
      }
      const diff = res.stdout.length > 14_000 ? `${res.stdout.slice(0, 14_000)}\n... [truncated]` : res.stdout;
      return { diff: diff || '(no diff)' };
    },
  };

  const gitLogTool: ToolDefinition = {
    risk: 'read',
    declaration: {
      name: 'git_log',
      description: 'Show recent Git commits.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          limit: { type: Type.INTEGER, description: 'Number of commits to show (default 10).' },
        },
      },
    },
    execute: async (args, ctx) => {
      const limit = Math.min(Math.max(Number(args.limit ?? 10), 1), 50);
      const res = await runGit(['log', `-n`, String(limit), '--oneline'], ctx.rootDir);
      if (!res.ok) {
        return { error: res.stderr };
      }
      return { commits: res.stdout ? res.stdout.split(/\r?\n/) : [] };
    },
  };

  const gitBranchTool: ToolDefinition = {
    risk: 'git_write',
    declaration: {
      name: 'git_branch',
      description: 'List branches, or create/switch to a branch (requires user approval for checkout/create).',
      parameters: {
        type: Type.OBJECT,
        properties: {
          action: { type: Type.STRING, description: '"list", "create", or "checkout".' },
          name: { type: Type.STRING, description: 'Branch name for create/checkout.' },
        },
        required: ['action'],
      },
    },
    execute: async (args, ctx) => {
      const action = String(args.action);
      if (action === 'list') {
        const res = await runGit(['branch', '--list'], ctx.rootDir);
        return res.ok ? { branches: res.stdout.split(/\r?\n/).filter(Boolean) } : { error: res.stderr };
      }
      const name = String(args.name ?? '').trim();
      if (!name) {
        return { error: 'Branch name is required for create/checkout.' };
      }
      const approved = await confirmGitWrite(ctx, 'git_branch', `Git ${action} branch "${name}"`);
      if (!approved) {
        return { error: `User declined git branch ${action} "${name}".` };
      }
      const gitArgs = action === 'create' ? ['checkout', '-b', name] : ['checkout', name];
      const res = await runGit(gitArgs, ctx.rootDir);
      return res.ok ? { ok: true, output: res.stdout || res.stderr } : { error: res.stderr };
    },
  };

  const gitCommitTool: ToolDefinition = {
    risk: 'git_write',
    declaration: {
      name: 'git_commit',
      description: 'Stage specified files (or all changes) and create a Git commit after user approval.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          message: { type: Type.STRING, description: 'Commit message.' },
          files: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
            description: 'Optional list of file paths to stage. If omitted, stages all tracked/untracked changes.',
          },
        },
        required: ['message'],
      },
    },
    execute: async (args, ctx) => {
      const message = String(args.message ?? '').trim();
      if (!message) {
        return { error: 'Commit message is required.' };
      }
      const files = Array.isArray(args.files) ? args.files.map(String).filter(Boolean) : [];
      const scopeLabel = files.length > 0 ? files.join(', ') : 'all changes (-A)';

      const approved = await confirmGitWrite(
        ctx,
        'git_commit',
        `Git commit: "${message}"`,
        `Files to stage: ${scopeLabel}`
      );
      if (!approved) {
        return { error: 'User declined git commit.' };
      }

      const addArgs = files.length > 0 ? ['add', '--', ...files] : ['add', '-A'];
      const addRes = await runGit(addArgs, ctx.rootDir);
      if (!addRes.ok) {
        return { error: `git add failed: ${addRes.stderr}` };
      }

      const commitRes = await runGit(['commit', '-m', message], ctx.rootDir);
      if (!commitRes.ok) {
        return { error: `git commit failed: ${commitRes.stderr || commitRes.stdout}` };
      }
      return { committed: true, summary: commitRes.stdout };
    },
  };

  return [gitStatusTool, gitDiffTool, gitLogTool, gitBranchTool, gitCommitTool];
}
