import { Type, type Content } from '@google/genai';
import { createCommandTools } from '../tools/commandTools.js';
import { createGitTools } from '../tools/gitTools.js';
import type { AgentEvent, ApprovalRequest, ModelClient, ToolDefinition } from '../tools/types.js';
import { createWorkspaceTools } from '../tools/workspaceTools.js';
import { runAgentLoop } from './agentLoop.js';
import { SubagentManager, type SubagentMode, type SubagentSpec } from './subagentManager.js';

export interface OrchestratorConfig {
  modelClient: ModelClient;
  subagentModelClient?: ModelClient;
  model: string;
  subagentModel: string;
  rootDir: string;
  maxParallelSubagents: number;
}

const SYSTEM_INSTRUCTION = `You are a senior autonomous Coding Agent running inside the user's IDE workspace.

Capabilities:
1. Explore & edit code safely inside the workspace (list_files, read_file, search_text, write_file, edit_file).
2. Run tests & debug errors (detect_test_runner, run_tests, run_command). When a test or command fails, inspect failureHighlights and relevant files, fix the root cause, and re-run tests to verify.
3. Manage Git cleanly (git_status, git_diff, git_log, git_branch, git_commit). Always review diffs before committing.
4. Spawn parallel subagents (spawn_subagents) whenever a task splits into independent investigations, multi-module reviews, or isolated parallel edits (use mode="git_worktree" when multiple writers edit files concurrently, or mode="read_only" for parallel research/review).

Rules:
- Read files before editing them; never guess file contents or test results.
- Batch independent read/search calls in a single turn whenever possible to minimize API round-trips.
- If detect_test_runner reports detected=false and topLevelFiles has no test files, tell the user clearly instead of repeatedly searching the workspace.
- Keep answers concise, factual, and clearly cite modified files, commands run, and observed test results.
- Respect user approval declines without retrying the declined action identically.`;

export class CodingOrchestrator {
  private history: Content[] = [];

  constructor(private readonly config: OrchestratorConfig) {}

  resetHistory(): void {
    this.history = [];
  }

  getHistoryLength(): number {
    return this.history.length;
  }

  async handleMessage(params: {
    userPrompt: string;
    signal?: AbortSignal;
    requestApproval?: (req: ApprovalRequest) => Promise<boolean>;
    onEvent?: (event: AgentEvent) => void;
  }): Promise<string> {
    const subagentTool: ToolDefinition = {
      risk: 'read',
      declaration: {
        name: 'spawn_subagents',
        description:
          'Spawn one or more subagents in parallel to explore modules, diagnose independent failures, review code, or make isolated changes.',
        parameters: {
          type: Type.OBJECT,
          properties: {
            tasks: {
              type: Type.ARRAY,
              description: 'List of parallel subagent tasks.',
              items: {
                type: Type.OBJECT,
                properties: {
                  role: {
                    type: Type.STRING,
                    description: 'Short role title (e.g. "Test Failure Investigator", "Auth Reviewer").',
                  },
                  task: {
                    type: Type.STRING,
                    description: 'Clear, self-contained instructions and what to report back.',
                  },
                  mode: {
                    type: Type.STRING,
                    description: '"read_only" (default), "workspace_edit", or "git_worktree" (isolated branch per worker).',
                  },
                },
                required: ['role', 'task'],
              },
            },
          },
          required: ['tasks'],
        },
      },
      execute: async (args, ctx) => {
        const rawTasks = Array.isArray(args.tasks) ? args.tasks : [];
        if (rawTasks.length === 0) {
          return { error: 'Provide at least one subagent task.' };
        }
        const specs: SubagentSpec[] = rawTasks.map((item) => {
          const obj = item as Record<string, unknown>;
          const modeVal = String(obj.mode ?? 'read_only');
          const mode: SubagentMode =
            modeVal === 'workspace_edit' || modeVal === 'git_worktree' ? modeVal : 'read_only';
          return {
            role: String(obj.role ?? 'Worker'),
            task: String(obj.task ?? ''),
            mode,
          };
        });

        const manager = new SubagentManager({
          modelClient: this.config.subagentModelClient ?? this.config.modelClient,
          model: this.config.subagentModel,
          rootDir: ctx.rootDir,
          maxParallel: this.config.maxParallelSubagents,
          signal: ctx.signal,
          requestApproval: ctx.requestApproval,
          onEvent: ctx.onEvent,
        });

        const outcomes = await manager.runParallel(specs);
        return { count: outcomes.length, outcomes };
      },
    };

    const tools: ToolDefinition[] = [
      ...createWorkspaceTools(),
      ...createCommandTools(),
      ...createGitTools(),
      subagentTool,
    ];

    params.onEvent?.({ type: 'status', message: 'Thinking...' });

    const result = await runAgentLoop({
      modelClient: this.config.modelClient,
      model: this.config.model,
      systemInstruction: SYSTEM_INSTRUCTION,
      userPrompt: params.userPrompt,
      history: this.history,
      tools,
      maxSteps: 18,
      toolContext: {
        rootDir: this.config.rootDir,
        agentId: 'orchestrator',
        signal: params.signal,
        requestApproval: params.requestApproval,
        onEvent: params.onEvent,
      },
    });

    this.history = result.history;
    params.onEvent?.({ type: 'assistant_message', text: result.text });
    return result.text;
  }
}
