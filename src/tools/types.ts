import type { Content, FunctionCall, FunctionDeclaration } from '@google/genai';

export type ToolRisk = 'read' | 'write' | 'exec' | 'git_write';

export interface ApprovalRequest {
  id: string;
  toolName: string;
  risk: Exclude<ToolRisk, 'read'>;
  summary: string;
  details?: string;
}

export interface ScoreUpdatePayload {
  score: number;
  cleanlinessScore: number;
  label: string;
  meter: string;
}

export type AgentEvent =
  | { type: 'status'; message: string }
  | { type: 'tool_start'; agentId: string; toolName: string; args: Record<string, unknown> }
  | { type: 'tool_end'; agentId: string; toolName: string; ok: boolean; summary: string }
  | { type: 'subagent_update'; tasks: SubagentStatus[] }
  | { type: 'score_update'; rating: ScoreUpdatePayload }
  | { type: 'assistant_message'; text: string };

export interface SubagentStatus {
  id: string;
  role: string;
  task: string;
  status: 'queued' | 'running' | 'completed' | 'failed';
  isolatedWorktree?: string;
  summary?: string;
}

export interface ToolContext {
  rootDir: string;
  agentId: string;
  signal?: AbortSignal;
  requestApproval?: (req: ApprovalRequest) => Promise<boolean>;
  onEvent?: (event: AgentEvent) => void;
}

export interface ToolDefinition {
  declaration: FunctionDeclaration;
  risk: ToolRisk;
  execute: (args: Record<string, unknown>, ctx: ToolContext) => Promise<Record<string, unknown>>;
}

export interface ModelTurnResult {
  text?: string;
  functionCalls: FunctionCall[];
  rawContent?: Content;
}

export interface ModelClient {
  generateTurn(params: {
    model: string;
    systemInstruction: string;
    contents: Content[];
    tools: FunctionDeclaration[];
    signal?: AbortSignal;
    onStatus?: (message: string) => void;
  }): Promise<ModelTurnResult>;
}
