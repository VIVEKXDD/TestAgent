import { Type, type Content, type Part, type Schema } from '@google/genai';
import type { ModelClient, ToolContext, ToolDefinition } from '../tools/types.js';

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => stableStringify(v)).join(',')}]`;
  }
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify((value as Record<string, unknown>)[k])}`).join(',')}}`;
}

function validateToolArguments(
  toolName: string,
  args: Record<string, unknown>,
  schema?: Schema
): string | null {
  if (!schema) {
    return null;
  }
  const required = Array.isArray(schema.required) ? schema.required : [];
  for (const key of required) {
    if (args[key] === undefined || args[key] === null) {
      return `Invalid arguments for tool "${toolName}": missing required parameter "${key}".`;
    }
  }
  const props = schema.properties ?? {};
  for (const [key, propSchema] of Object.entries(props)) {
    const val = args[key];
    if (val === undefined || val === null) {
      continue;
    }
    switch (propSchema.type) {
      case Type.STRING:
        if (typeof val !== 'string') {
          return `Invalid arguments for tool "${toolName}": parameter "${key}" must be a string.`;
        }
        break;
      case Type.BOOLEAN:
        if (typeof val !== 'boolean') {
          return `Invalid arguments for tool "${toolName}": parameter "${key}" must be a boolean.`;
        }
        break;
      case Type.INTEGER:
        if (typeof val !== 'number' || !Number.isInteger(val)) {
          return `Invalid arguments for tool "${toolName}": parameter "${key}" must be an integer.`;
        }
        break;
      case Type.NUMBER:
        if (typeof val !== 'number' || !Number.isFinite(val)) {
          return `Invalid arguments for tool "${toolName}": parameter "${key}" must be a number.`;
        }
        break;
      case Type.ARRAY:
        if (!Array.isArray(val)) {
          return `Invalid arguments for tool "${toolName}": parameter "${key}" must be an array.`;
        }
        break;
      case Type.OBJECT:
        if (typeof val !== 'object' || Array.isArray(val)) {
          return `Invalid arguments for tool "${toolName}": parameter "${key}" must be an object.`;
        }
        break;
      default:
        break;
    }
  }
  return null;
}

export interface RunAgentLoopParams {
  modelClient: ModelClient;
  model: string;
  systemInstruction: string;
  userPrompt: string;
  history?: Content[];
  tools: ToolDefinition[];
  toolContext: ToolContext;
  maxSteps?: number;
  requireInspectionBeforeAnswer?: boolean;
}

const SUBSTANTIVE_INSPECTION_TOOLS = new Set([
  'read_file',
  'audit_ai_slop',
  'map_product_surface',
  'run_tests',
  'run_command',
  'git_diff',
  'spawn_subagents',
  'check_diff_coverage',
  'detect_flaky_tests',
  'run_mutation_test',
]);

const LAZY_PUNT_PATTERN =
  /please provide more context|what would you like me to analyze|cannot determine.*without more|there is also an issue with searching/i;

export interface RunAgentLoopResult {
  text: string;
  history: Content[];
  stepsUsed: number;
  toolCallsExecuted: number;
}

export async function runAgentLoop(params: RunAgentLoopParams): Promise<RunAgentLoopResult> {
  const maxSteps = params.maxSteps ?? 16;
  const contents: Content[] = [
    ...(params.history ?? []),
    { role: 'user', parts: [{ text: params.userPrompt }] },
  ];

  const toolMap = new Map<string, ToolDefinition>();
  for (const tool of params.tools) {
    if (tool.declaration.name) {
      toolMap.set(tool.declaration.name, tool);
    }
  }
  const declarations = params.tools.map((t) => t.declaration);

  let stepsUsed = 0;
  let toolCallsExecuted = 0;
  let substantiveCallsExecuted = 0;
  let inspectionNudgeCount = 0;
  let finalText = '';
  const succeededCallCounts = new Map<string, number>();
  const toolFailures: string[] = [];
  let consecutiveRepeatTurns = 0;

  while (stepsUsed < maxSteps) {
    if (params.toolContext.signal?.aborted) {
      throw new Error('Agent run aborted.');
    }

    stepsUsed += 1;
    const turn = await params.modelClient.generateTurn({
      model: params.model,
      systemInstruction: params.systemInstruction,
      contents,
      tools: declarations,
      signal: params.toolContext.signal,
      onStatus: (message) => params.toolContext.onEvent?.({ type: 'status', message }),
    });

    if (turn.rawContent) {
      contents.push(turn.rawContent);
    } else if (turn.text) {
      contents.push({ role: 'model', parts: [{ text: turn.text }] });
    }

    if (turn.functionCalls.length === 0) {
      const candidateText = turn.text?.trim() ?? '';
      const hasInspectionTools = declarations.some((d) => d.name && SUBSTANTIVE_INSPECTION_TOOLS.has(d.name));
      const needsInspection =
        Boolean(params.requireInspectionBeforeAnswer) &&
        hasInspectionTools &&
        inspectionNudgeCount < 1 &&
        stepsUsed < maxSteps &&
        (substantiveCallsExecuted === 0 || LAZY_PUNT_PATTERN.test(candidateText));

      if (needsInspection) {
        inspectionNudgeCount += 1;
        contents.push({
          role: 'user',
          parts: [
            {
              text: 'Do NOT stop at a file listing, ask for more context, or guess unknown functions. Call `audit_ai_slop`, `read_file` on the highest-risk product files (API routes, auth, DB/migrations, payments/core logic), or `run_tests` right now to verify real bugs and missing tests before writing your report.',
            },
          ],
        });
        continue;
      }

      finalText = candidateText;
      break;
    }

    const responseParts: Part[] = [];
    let allRepeatedInTurn = turn.functionCalls.length > 0;
    for (const call of turn.functionCalls) {
      const name = call.name ?? 'unknown_tool';
      const args = (call.args ?? {}) as Record<string, unknown>;
      const tool = toolMap.get(name);
      const callSig = `${name}:${stableStringify(args)}`;

      params.toolContext.onEvent?.({
        type: 'tool_start',
        agentId: params.toolContext.agentId,
        toolName: name,
        args,
      });

      let resultObj: Record<string, unknown>;
      let ok = true;
      if (typeof args.__malformedJson === 'string') {
        ok = false;
        allRepeatedInTurn = false;
        resultObj = {
          error: `Malformed JSON arguments for tool "${name}". Re-send valid JSON object arguments.`,
        };
      } else if (!tool) {
        ok = false;
        allRepeatedInTurn = false;
        resultObj = { error: `Unknown tool: ${name}` };
      } else if ((succeededCallCounts.get(callSig) ?? 0) >= 1) {
        ok = false;
        resultObj = {
          error: `Repeated identical tool call "${name}" blocked to prevent an execution loop. Use the previous tool output to write your final response.`,
        };
      } else {
        const schemaError = validateToolArguments(name, args, tool.declaration.parameters);
        if (schemaError) {
          ok = false;
          allRepeatedInTurn = false;
          resultObj = { error: schemaError };
        } else {
          allRepeatedInTurn = false;
          try {
            resultObj = await tool.execute(args, params.toolContext);
            if (typeof resultObj.error === 'string') {
              ok = false;
            } else {
              succeededCallCounts.set(callSig, (succeededCallCounts.get(callSig) ?? 0) + 1);
            }
          } catch (err: unknown) {
            ok = false;
            resultObj = { error: err instanceof Error ? err.message : String(err) };
          }
        }
      }

      if (!ok && typeof resultObj.error === 'string') {
        toolFailures.push(`${name}: ${resultObj.error}`);
      }

      toolCallsExecuted += 1;
      if (ok && SUBSTANTIVE_INSPECTION_TOOLS.has(name)) {
        substantiveCallsExecuted += 1;
      }
      params.toolContext.onEvent?.({
        type: 'tool_end',
        agentId: params.toolContext.agentId,
        toolName: name,
        ok,
        summary: ok ? `${name} succeeded` : String(resultObj.error ?? `${name} failed`),
      });

      responseParts.push({
        functionResponse: {
          id: call.id,
          name,
          response: resultObj,
        },
      });
    }

    contents.push({ role: 'user', parts: responseParts });
    if (allRepeatedInTurn) {
      consecutiveRepeatTurns += 1;
      if (consecutiveRepeatTurns >= 2) {
        break;
      }
    } else {
      consecutiveRepeatTurns = 0;
    }
  }

  if (!finalText && (stepsUsed >= maxSteps || consecutiveRepeatTurns >= 2)) {
    try {
      const summaryContents: Content[] = [
        ...contents,
        {
          role: 'user',
          parts: [
            {
              text: 'Do not call any more tools. Summarize all test results, tool errors, and issues found so far without claiming unverified success.',
            },
          ],
        },
      ];
      const summaryTurn = await params.modelClient.generateTurn({
        model: params.model,
        systemInstruction: params.systemInstruction,
        contents: summaryContents,
        tools: [],
        signal: params.toolContext.signal,
      });
      if (summaryTurn.text?.trim()) {
        finalText = summaryTurn.text.trim();
        contents.push({ role: 'model', parts: [{ text: finalText }] });
      }
    } catch {
      // Fall back to static notice if summary call fails
    }

    if (!finalText) {
      const failureNote =
        toolFailures.length > 0 ? ` Failures encountered: ${toolFailures.slice(0, 3).join('; ')}` : '';
      finalText = `Stopped after ${stepsUsed} step(s) and ${toolCallsExecuted} tool calls.${failureNote}`;
    }
  }

  return {
    text: finalText,
    history: contents,
    stepsUsed,
    toolCallsExecuted,
  };
}
