import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createAiAuditTools } from '../tools/aiAuditTools.js';
import { createCommandTools } from '../tools/commandTools.js';
import { createGitWorktree, createGitTools, removeGitWorktree, runGit } from '../tools/gitTools.js';
import { createProductSurfaceTools } from '../tools/productSurfaceTools.js';
import type { AgentEvent, ApprovalRequest, ModelClient, SubagentStatus, ToolDefinition } from '../tools/types.js';
import { createWorkspaceTools } from '../tools/workspaceTools.js';
import { runAgentLoop } from './agentLoop.js';

export type SubagentMode = 'read_only' | 'workspace_edit' | 'git_worktree';

export interface SubagentSpec {
  role: string;
  task: string;
  mode?: SubagentMode;
}

export interface SubagentOutcome {
  id: string;
  role: string;
  status: 'completed' | 'failed';
  output: string;
  worktreeBranch?: string;
  worktreePath?: string;
  stepsUsed: number;
}

export interface SubagentManagerConfig {
  modelClient: ModelClient;
  model: string;
  rootDir: string;
  maxParallel: number;
  toolScope?: 'slop' | 'full';
  signal?: AbortSignal;
  requestApproval?: (req: ApprovalRequest) => Promise<boolean>;
  onEvent?: (event: AgentEvent) => void;
}

export async function runWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  const concurrency = Math.max(1, limit);
  let nextIndex = 0;

  const runner = async () => {
    while (true) {
      const idx = nextIndex++;
      if (idx >= items.length) {
        return;
      }
      results[idx] = await worker(items[idx], idx);
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => runner()));
  return results;
}

function selectToolsForMode(mode: SubagentMode, toolScope: 'slop' | 'full' = 'full'): ToolDefinition[] {
  const allTools = [
    ...createWorkspaceTools(),
    ...(toolScope === 'slop' ? [] : createCommandTools()),
    ...createGitTools(),
    ...createAiAuditTools(),
    ...createProductSurfaceTools(),
  ];
  if (mode === 'read_only' || toolScope === 'slop') {
    return allTools.filter((t) => t.risk === 'read');
  }
  return allTools;
}

export class SubagentManager {
  constructor(private readonly config: SubagentManagerConfig) {}

  async runParallel(specs: SubagentSpec[]): Promise<SubagentOutcome[]> {
    const statuses: SubagentStatus[] = specs.map((spec, idx) => ({
      id: `sub-${idx + 1}`,
      role: spec.role,
      task: spec.task,
      status: 'queued',
    }));

    const emitUpdate = () => {
      this.config.onEvent?.({
        type: 'subagent_update',
        tasks: statuses.map((s) => ({ ...s })),
      });
    };
    emitUpdate();

    return runWithConcurrency(specs, this.config.maxParallel, async (spec, idx) => {
      const statusEntry = statuses[idx];
      const mode: SubagentMode = spec.mode ?? 'read_only';
      statusEntry.status = 'running';
      emitUpdate();

      let targetRoot = this.config.rootDir;
      let worktreeBranch: string | undefined;
      let worktreePath: string | undefined;

      try {
        if (mode === 'git_worktree') {
          const slug = spec.role.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'worker';
          const unique = `${Date.now()}-${idx + 1}`;
          worktreeBranch = `agent/${slug}-${unique}`;
          worktreePath = path.join(os.tmpdir(), 'multi-agent-coder-worktrees', `${slug}-${unique}`);
          await fs.mkdir(path.dirname(worktreePath), { recursive: true });
          const wt = await createGitWorktree(this.config.rootDir, worktreePath, worktreeBranch);
          if (!wt.ok) {
            throw new Error(`Failed to create isolated git worktree: ${wt.stderr}`);
          }
          targetRoot = worktreePath;
          statusEntry.isolatedWorktree = worktreeBranch;
          emitUpdate();
        }

        const tools = selectToolsForMode(mode, this.config.toolScope ?? 'full');
        const systemInstruction = [
          `You are a focused coding subagent with role: "${spec.role}".`,
          `Execution mode: ${mode}.`,
          'Inspect real source files directly with read_file/map_product_surface/audit_ai_slop. Hunt for real product defects: broken auth/permissions/RLS, client-trusted money/input fields, race conditions, ignored DB/API errors, mock data left in prod, and missing critical-path tests.',
          'Always cite exact `path/to/file.ext:line`, explain the concrete failure scenario, and recommend the exact test case needed. Never invent paths, symbols, or results you did not observe.',
        ].join('\n');

        const result = await runAgentLoop({
          modelClient: this.config.modelClient,
          model: this.config.model,
          systemInstruction,
          userPrompt: spec.task,
          tools,
          maxSteps: 10,
          toolContext: {
            rootDir: targetRoot,
            agentId: statusEntry.id,
            signal: this.config.signal,
            requestApproval: this.config.requestApproval,
            onEvent: this.config.onEvent,
          },
        });

        let extraNote = '';
        if (mode === 'git_worktree' && worktreePath && worktreeBranch) {
          const wtStatus = await runGit(['status', '--porcelain'], worktreePath);
          if (!wtStatus.stdout.trim()) {
            await removeGitWorktree(this.config.rootDir, worktreePath);
            worktreePath = undefined;
            worktreeBranch = undefined;
          } else {
            extraNote = `\n\n[Worktree branch "${worktreeBranch}" at "${worktreePath}" has uncommitted changes ready for review.]`;
          }
        }

        statusEntry.status = 'completed';
        statusEntry.summary = result.text.slice(0, 200);
        emitUpdate();

        return {
          id: statusEntry.id,
          role: spec.role,
          status: 'completed',
          output: `${result.text}${extraNote}`,
          worktreeBranch,
          worktreePath,
          stepsUsed: result.stepsUsed,
        };
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        statusEntry.status = 'failed';
        statusEntry.summary = message.slice(0, 200);
        emitUpdate();

        return {
          id: statusEntry.id,
          role: spec.role,
          status: 'failed',
          output: `Subagent failed: ${message}`,
          worktreeBranch,
          worktreePath,
          stepsUsed: 0,
        };
      }
    });
  }
}
