import type { Content, Part } from '@google/genai';
import type { ModelClient, ToolContext, ToolDefinition } from '../tools/types.js';

export interface RunAgentLoopParams {
  modelClient: ModelClient;
  model: string;
  systemInstruction: string;
  userPrompt: string;
  history?: Content[];
  tools: ToolDefinition[];
  toolContext: ToolContext;
  maxSteps?: number;
}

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
  let finalText = '';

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
      finalText = turn.text?.trim() ?? '';
      break;
    }

    const responseParts: Part[] = [];
    for (const call of turn.functionCalls) {
      const name = call.name ?? 'unknown_tool';
      const args = (call.args ?? {}) as Record<string, unknown>;
      const tool = toolMap.get(name);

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
        resultObj = {
          error: `Malformed JSON arguments for tool "${name}". Re-send valid JSON object arguments.`,
        };
      } else if (!tool) {
        ok = false;
        resultObj = { error: `Unknown tool: ${name}` };
      } else {
        try {
          resultObj = await tool.execute(args, params.toolContext);
          if (typeof resultObj.error === 'string') {
            ok = false;
          }
        } catch (err: unknown) {
          ok = false;
          resultObj = { error: err instanceof Error ? err.message : String(err) };
        }
      }

      toolCallsExecuted += 1;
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
  }

  if (!finalText && stepsUsed >= maxSteps) {
    try {
      const summaryContents: Content[] = [
        ...contents,
        {
          role: 'user',
          parts: [
            {
              text: 'You reached the maximum step limit. Do not call any tools. Summarize all test results, errors, and issues found in the codebase so far.',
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
      finalText = `Reached maximum step limit (${maxSteps}) after ${toolCallsExecuted} tool calls. Ask me to continue or summarize.`;
    }
  }

  return {
    text: finalText,
    history: contents,
    stepsUsed,
    toolCallsExecuted,
  };
}
