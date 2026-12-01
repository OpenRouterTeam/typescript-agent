import type { OpenRouterCore } from '@openrouter/sdk/core';
import type * as models from '@openrouter/sdk/models';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';

const mockBetaResponsesSend = vi.hoisted(() => vi.fn());

vi.mock('@openrouter/sdk/funcs/betaResponsesSend', () => ({
  betaResponsesSend: mockBetaResponsesSend,
}));

import { callModel } from '../../src/inner-loop/call-model.js';
import { extractToolCallsFromResponse as extractStateToolCalls } from '../../src/lib/conversation-state.js';
import { stepCountIs } from '../../src/lib/stop-conditions.js';
import {
  extractToolCallsFromResponse,
  responseHasToolCalls,
} from '../../src/lib/stream-transformers.js';
import { executeToolLoop } from '../../src/lib/tool-orchestrator.js';
import { ToolType } from '../../src/lib/tool-types.js';

function makeToolCallResponse(overrides: {
  id?: string;
  status: models.OpenAIResponsesResponseStatus;
  incompleteDetails?: models.IncompleteDetails | null;
  error?: models.OpenResponsesErrorField | null;
  toolName?: string;
  callId?: string;
  args?: string;
}): models.OpenResponsesResult {
  const toolName = overrides.toolName ?? 'run_shell';
  const callId = overrides.callId ?? 'call_1';
  return {
    id: overrides.id ?? `resp_${overrides.status}`,
    object: 'response',
    createdAt: 1_783_462_506,
    completedAt: overrides.status === 'completed' ? 1_783_462_520 : null,
    model: 'test-model',
    status: overrides.status,
    incompleteDetails: overrides.incompleteDetails ?? null,
    error: overrides.error ?? null,
    output: [
      {
        type: 'function_call',
        id: `fc_${callId}`,
        callId,
        name: toolName,
        arguments:
          overrides.args ??
          JSON.stringify({
            command: 'echo hi',
          }),
        status: 'completed',
      },
    ],
    usage: {
      inputTokens: 100,
      inputTokensDetails: {
        cachedTokens: 0,
      },
      outputTokens: 20,
      totalTokens: 120,
      outputTokensDetails: {
        reasoningTokens: 0,
      },
    },
    temperature: null,
    topP: null,
    presencePenalty: null,
    frequencyPenalty: null,
    metadata: null,
    instructions: null,
    tools: [],
    toolChoice: 'auto',
    parallelToolCalls: false,
  } as models.OpenResponsesResult;
}

function makeTextResponse(id = 'resp_done'): models.OpenResponsesResult {
  return {
    id,
    object: 'response',
    createdAt: 1_783_462_506,
    completedAt: 1_783_462_520,
    model: 'test-model',
    status: 'completed',
    incompleteDetails: null,
    error: null,
    output: [
      {
        type: 'message',
        id: `msg_${id}`,
        role: 'assistant',
        status: 'completed',
        content: [
          {
            type: 'output_text',
            text: 'done',
            annotations: [],
          },
        ],
      },
    ],
    usage: {
      inputTokens: 100,
      inputTokensDetails: {
        cachedTokens: 0,
      },
      outputTokens: 10,
      totalTokens: 110,
      outputTokensDetails: {
        reasoningTokens: 0,
      },
    },
    temperature: null,
    topP: null,
    presencePenalty: null,
    frequencyPenalty: null,
    metadata: null,
    instructions: null,
    tools: [],
    toolChoice: 'auto',
    parallelToolCalls: false,
  } as models.OpenResponsesResult;
}

function makeEventStream(events: models.StreamEvents[]): ReadableStream<models.StreamEvents> {
  return new ReadableStream<models.StreamEvents>({
    start(controller) {
      for (const event of events) {
        controller.enqueue(event);
      }
      controller.close();
    },
  });
}

const NON_COMPLETED_CASES: ReadonlyArray<{
  label: string;
  status: models.OpenAIResponsesResponseStatus;
  incompleteDetails?: models.IncompleteDetails | null;
  error?: models.OpenResponsesErrorField | null;
}> = [
  {
    label: 'failed',
    status: 'failed',
    error: {
      code: 'server_error',
      message: 'upstream failed',
    },
  },
  {
    label: 'cancelled',
    status: 'cancelled',
  },
  {
    label: 'incomplete (content_filter)',
    status: 'incomplete',
    incompleteDetails: {
      reason: 'content_filter',
    },
  },
  {
    label: 'incomplete (max_output_tokens)',
    status: 'incomplete',
    incompleteDetails: {
      reason: 'max_output_tokens',
    },
  },
  {
    label: 'incomplete (no details)',
    status: 'incomplete',
    incompleteDetails: null,
  },
  {
    label: 'in_progress',
    status: 'in_progress',
  },
  {
    label: 'queued',
    status: 'queued',
  },
];

const client = {} as OpenRouterCore;

function makeShellTool(executed: unknown[]) {
  return {
    type: ToolType.Function,
    function: {
      name: 'run_shell',
      description: 'Run a shell command.',
      inputSchema: z.object({
        command: z.string(),
      }),
      execute: async (params: { command: string }) => {
        executed.push(params);
        return {
          ok: true,
        };
      },
    },
  } as const;
}

describe('non-completed response tool execution guard', () => {
  beforeEach(() => {
    mockBetaResponsesSend.mockReset();
  });

  it.each(NON_COMPLETED_CASES)('extractors return no tool calls for $label response', ({
    status,
    incompleteDetails,
    error,
  }) => {
    const response = makeToolCallResponse({
      status,
      incompleteDetails,
      error,
    });

    expect(responseHasToolCalls(response)).toBe(false);
    expect(extractToolCallsFromResponse(response)).toEqual([]);
    expect(extractStateToolCalls(response)).toEqual([]);
  });

  it('extractors return tool calls for a completed response', () => {
    const response = makeToolCallResponse({
      status: 'completed',
    });

    expect(responseHasToolCalls(response)).toBe(true);
    expect(extractToolCallsFromResponse(response)).toEqual([
      {
        id: 'call_1',
        name: 'run_shell',
        arguments: {
          command: 'echo hi',
        },
      },
    ]);
    expect(extractStateToolCalls(response)).toEqual([
      {
        id: 'call_1',
        name: 'run_shell',
        arguments: {
          command: 'echo hi',
        },
      },
    ]);
  });

  it.each(
    NON_COMPLETED_CASES,
  )('callModel refuses to execute tools on initial $label response', async ({
    status,
    incompleteDetails,
    error,
  }) => {
    const executed: unknown[] = [];
    const nonCompleted = makeToolCallResponse({
      status,
      incompleteDetails,
      error,
    });
    mockBetaResponsesSend.mockResolvedValue({
      ok: true,
      value: nonCompleted,
    });

    const result = callModel(client, {
      model: 'test-model',
      input: 'Run echo hi.',
      stopWhen: stepCountIs(3),
      tools: [
        makeShellTool(executed),
      ] as const,
    });

    const response = await result.getResponse();

    expect(executed).toEqual([]);
    expect(mockBetaResponsesSend).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(status);
    expect(await result.getToolCalls()).toEqual([]);
  });

  it('callModel refuses to execute tools from a streaming response.incomplete (content_filter) event', async () => {
    const executed: unknown[] = [];
    const incompleteResponse = makeToolCallResponse({
      status: 'incomplete',
      incompleteDetails: {
        reason: 'content_filter',
      },
    });
    mockBetaResponsesSend.mockResolvedValue({
      ok: true,
      value: makeEventStream([
        {
          type: 'response.incomplete',
          sequenceNumber: 1,
          response: incompleteResponse,
        } as unknown as models.StreamEvents,
      ]),
    });

    const result = callModel(client, {
      model: 'test-model',
      input: 'Run echo hi.',
      stopWhen: stepCountIs(3),
      tools: [
        makeShellTool(executed),
      ] as const,
    });

    const response = await result.getResponse();

    expect(executed).toEqual([]);
    expect(mockBetaResponsesSend).toHaveBeenCalledTimes(1);
    expect(response.status).toBe('incomplete');
    expect(response.incompleteDetails).toEqual({
      reason: 'content_filter',
    });
  });

  it('callModel refuses to execute tools when a streaming response.completed event carries a non-completed status', async () => {
    const executed: unknown[] = [];
    const cancelledResponse = makeToolCallResponse({
      status: 'cancelled',
    });
    mockBetaResponsesSend.mockResolvedValue({
      ok: true,
      value: makeEventStream([
        {
          type: 'response.completed',
          sequenceNumber: 1,
          response: cancelledResponse,
        } as unknown as models.StreamEvents,
      ]),
    });

    const result = callModel(client, {
      model: 'test-model',
      input: 'Run echo hi.',
      stopWhen: stepCountIs(3),
      tools: [
        makeShellTool(executed),
      ] as const,
    });

    const response = await result.getResponse();

    expect(executed).toEqual([]);
    expect(mockBetaResponsesSend).toHaveBeenCalledTimes(1);
    expect(response.status).toBe('cancelled');
  });

  it('callModel refuses to execute tools on a follow-up turn with non-completed status (including when stopWhen fires)', async () => {
    const executed: unknown[] = [];
    mockBetaResponsesSend
      .mockResolvedValueOnce({
        ok: true,
        value: makeToolCallResponse({
          id: 'resp_turn_0',
          status: 'completed',
          callId: 'call_turn_0',
          args: JSON.stringify({
            command: 'first',
          }),
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        value: makeToolCallResponse({
          id: 'resp_turn_1',
          status: 'incomplete',
          incompleteDetails: {
            reason: 'content_filter',
          },
          callId: 'call_turn_1',
          args: JSON.stringify({
            command: 'second',
          }),
        }),
      });

    const result = callModel(client, {
      model: 'test-model',
      input: 'Run two commands.',
      stopWhen: stepCountIs(1),
      allowFinalResponse: true,
      tools: [
        makeShellTool(executed),
      ] as const,
    });

    const response = await result.getResponse();

    expect(executed).toEqual([
      {
        command: 'first',
      },
    ]);
    expect(mockBetaResponsesSend).toHaveBeenCalledTimes(2);
    expect(response.id).toBe('resp_turn_1');
    expect(response.status).toBe('incomplete');
  });

  it('callModel still executes tools normally when response status is completed', async () => {
    const executed: unknown[] = [];
    mockBetaResponsesSend
      .mockResolvedValueOnce({
        ok: true,
        value: makeToolCallResponse({
          status: 'completed',
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        value: makeTextResponse(),
      });

    const result = callModel(client, {
      model: 'test-model',
      input: 'Run echo hi.',
      stopWhen: stepCountIs(3),
      tools: [
        makeShellTool(executed),
      ] as const,
    });

    const response = await result.getResponse();

    expect(executed).toEqual([
      {
        command: 'echo hi',
      },
    ]);
    expect(mockBetaResponsesSend).toHaveBeenCalledTimes(2);
    expect(response.status).toBe('completed');
  });

  it.each(
    NON_COMPLETED_CASES,
  )('executeToolLoop refuses to execute tools on $label response', async ({
    status,
    incompleteDetails,
    error,
  }) => {
    const executed: unknown[] = [];
    const nonCompleted = makeToolCallResponse({
      status,
      incompleteDetails,
      error,
    });
    const sendRequest = vi.fn(async () => nonCompleted);

    const loopResult = await executeToolLoop(
      sendRequest,
      [
        {
          role: 'user',
          content: 'Run echo hi.',
        },
      ],
      {
        model: 'test-model',
        input: [],
      } as unknown as models.ResponsesRequest,
      [
        makeShellTool(executed),
      ],
      [],
    );

    expect(executed).toEqual([]);
    expect(sendRequest).toHaveBeenCalledTimes(1);
    expect(loopResult.toolExecutionResults).toEqual([]);
    expect(loopResult.finalResponse.status).toBe(status);
  });
});
