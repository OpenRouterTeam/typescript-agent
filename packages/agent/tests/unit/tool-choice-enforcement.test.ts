/**
 * `toolChoice` is only a request to the server. A server or model that ignores
 * it must not get a withheld tool executed: the engine re-checks every
 * returned call against the tool choice it dispatched and answers calls
 * outside it with a denied result.
 */
import type { OpenRouterCore } from '@openrouter/sdk/core';
import type * as models from '@openrouter/sdk/models';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import type { ConversationState, StateAccessor, Tool } from '../../src/lib/tool-types.js';

const mockBetaResponsesSend = vi.hoisted(() => vi.fn());

vi.mock('@openrouter/sdk/funcs/betaResponsesSend', () => ({
  betaResponsesSend: mockBetaResponsesSend,
}));

const { callModel } = await import('../../src/inner-loop/call-model.js');
const { ModelResult } = await import('../../src/lib/model-result.js');
const { tool } = await import('../../src/lib/tool.js');

afterEach(() => {
  mockBetaResponsesSend.mockReset();
  vi.restoreAllMocks();
});

const client = {} as unknown as OpenRouterCore;

function allowed(names: string[]): models.ResponsesRequest['toolChoice'] {
  return {
    type: 'allowed_tools',
    mode: 'auto',
    tools: names.map((name) => ({
      type: 'function',
      name,
    })),
  } as unknown as models.ResponsesRequest['toolChoice'];
}

function call(callId: string, name: string): models.OutputFunctionCallItem {
  return {
    type: 'function_call',
    id: `fc_${callId}`,
    callId,
    name,
    arguments: '{}',
    status: 'completed',
  } as models.OutputFunctionCallItem;
}

function response(
  id: string,
  output: unknown[],
): {
  ok: true;
  value: models.OpenResponsesResult;
} {
  return {
    ok: true,
    value: {
      id,
      output,
    } as unknown as models.OpenResponsesResult,
  };
}

function textResponse() {
  return response('resp_text', [
    {
      type: 'message',
      id: 'msg_1',
      role: 'assistant',
      content: [
        {
          type: 'output_text',
          text: 'done',
        },
      ],
      status: 'completed',
    },
  ]);
}

function makeTool(name: string, extra: Record<string, unknown> = {}) {
  const execute = vi.fn(() => ({
    ok: true,
  }));
  return {
    execute,
    tool: tool({
      name,
      inputSchema: z.object({}),
      execute,
      ...extra,
    } as Parameters<typeof tool>[0]),
  };
}

/** function_call_output items sent back to the model on the request at `index`. */
function sentOutputs(index: number): Record<string, unknown> {
  const request = (
    mockBetaResponsesSend.mock.calls[index]?.[1] as {
      responsesRequest: models.ResponsesRequest;
    }
  ).responsesRequest;
  const input = Array.isArray(request.input) ? request.input : [];
  const outputs: Record<string, unknown> = {};
  for (const item of input as Record<string, unknown>[]) {
    if (item['type'] === 'function_call_output') {
      outputs[String(item['callId'])] = JSON.parse(String(item['output']));
    }
  }
  return outputs;
}

describe('tool calls outside the dispatched toolChoice', () => {
  it('does not run a tool missing from allowed_tools and reports the denial', async () => {
    const search = makeTool('tool_search');
    const weather = makeTool('get_weather');
    mockBetaResponsesSend
      .mockResolvedValueOnce(
        response('resp_1', [
          call('call_search', 'tool_search'),
          call('call_weather', 'get_weather'),
        ]),
      )
      .mockResolvedValue(textResponse());

    await callModel(client, {
      model: 'test-model',
      input: 'hi',
      tools: [
        search.tool,
        weather.tool,
      ],
      toolChoice: allowed([
        'tool_search',
      ]),
    }).getText();

    expect(search.execute).toHaveBeenCalledTimes(1);
    expect(weather.execute).not.toHaveBeenCalled();
    const outputs = sentOutputs(1);
    expect(outputs['call_weather']).toEqual({
      error: 'Tool "get_weather" is not allowed by the tool_choice for this turn',
    });
    expect(outputs['call_search']).not.toHaveProperty('error');
  });

  it('does not run a different tool than the forced function', async () => {
    const search = makeTool('tool_search');
    const weather = makeTool('get_weather');
    mockBetaResponsesSend
      .mockResolvedValueOnce(
        response('resp_1', [
          call('call_weather', 'get_weather'),
        ]),
      )
      .mockResolvedValue(textResponse());

    await callModel(client, {
      model: 'test-model',
      input: 'hi',
      tools: [
        search.tool,
        weather.tool,
      ],
      toolChoice: {
        type: 'function',
        name: 'tool_search',
      },
    }).getText();

    expect(weather.execute).not.toHaveBeenCalled();
    expect(sentOutputs(1)['call_weather']).toHaveProperty('error');
  });

  it("does not run any tool when toolChoice is 'none'", async () => {
    const weather = makeTool('get_weather');
    mockBetaResponsesSend
      .mockResolvedValueOnce(
        response('resp_1', [
          call('call_weather', 'get_weather'),
        ]),
      )
      .mockResolvedValue(textResponse());

    await callModel(client, {
      model: 'test-model',
      input: 'hi',
      tools: [
        weather.tool,
      ],
      toolChoice: 'none',
    }).getText();

    expect(weather.execute).not.toHaveBeenCalled();
    expect(sentOutputs(1)['call_weather']).toHaveProperty('error');
  });

  it('enforces a set narrowed by nextTurnParams on the follow-up turn', async () => {
    const weather = makeTool('get_weather');
    const search = makeTool('tool_search', {
      nextTurnParams: {
        toolChoice: () =>
          allowed([
            'tool_search',
          ]),
      },
    });
    mockBetaResponsesSend
      .mockResolvedValueOnce(
        response('resp_1', [
          call('call_search', 'tool_search'),
        ]),
      )
      .mockResolvedValueOnce(
        response('resp_2', [
          call('call_weather', 'get_weather'),
        ]),
      )
      .mockResolvedValue(textResponse());

    await callModel(client, {
      model: 'test-model',
      input: 'hi',
      tools: [
        search.tool,
        weather.tool,
      ],
    }).getText();

    expect(search.execute).toHaveBeenCalledTimes(1);
    expect(weather.execute).not.toHaveBeenCalled();
    expect(sentOutputs(2)['call_weather']).toHaveProperty('error');
  });

  it('does not ask for approval or run PermissionRequest for a withheld tool', async () => {
    const permissionRequest = vi.fn(() => ({
      decision: 'allow' as const,
    }));
    const gated = makeTool('gated', {
      requireApproval: true,
    });
    mockBetaResponsesSend
      .mockResolvedValueOnce(
        response('resp_1', [
          call('call_gated', 'gated'),
        ]),
      )
      .mockResolvedValue(textResponse());

    await callModel(client, {
      model: 'test-model',
      input: 'hi',
      tools: [
        makeTool('tool_search').tool,
        gated.tool,
      ],
      toolChoice: allowed([
        'tool_search',
      ]),
      hooks: {
        PermissionRequest: [
          {
            handler: permissionRequest,
          },
        ],
      },
    }).getText();

    expect(permissionRequest).not.toHaveBeenCalled();
    expect(gated.execute).not.toHaveBeenCalled();
    expect(sentOutputs(1)['call_gated']).toHaveProperty('error');
  });

  it('records the denial as an unsent result when a permitted sibling pauses for approval', async () => {
    const gated = makeTool('gated', {
      requireApproval: true,
    });
    const weather = makeTool('get_weather');
    const tools = [
      gated.tool,
      weather.tool,
    ] as const;
    let state: ConversationState<typeof tools> | null = null;
    const accessor: StateAccessor<typeof tools> = {
      load: async () => state,
      save: async (next) => {
        state = next;
      },
    };
    mockBetaResponsesSend.mockResolvedValue(
      response('resp_1', [
        call('call_gated', 'gated'),
        call('call_weather', 'get_weather'),
      ]),
    );

    const result = new ModelResult<typeof tools>({
      request: {
        model: 'test-model',
        input: 'go',
        toolChoice: allowed([
          'gated',
        ]),
      },
      client,
      tools: tools as unknown as typeof tools & Tool[],
      state: accessor,
    });
    await result.getResponse();

    const saved = state as ConversationState<typeof tools> | null;
    expect(weather.execute).not.toHaveBeenCalled();
    expect(saved?.status).toBe('awaiting_approval');
    expect(saved?.pendingToolCalls?.map((tc) => tc.id)).toEqual([
      'call_gated',
    ]);
    expect(saved?.unsentToolResults).toEqual([
      {
        callId: 'call_weather',
        name: 'get_weather',
        output: null,
        error: 'Tool "get_weather" is not allowed by the tool_choice for this turn',
      },
    ]);
  });

  it('runs every tool when toolChoice does not restrict them', async () => {
    const weather = makeTool('get_weather');
    mockBetaResponsesSend
      .mockResolvedValueOnce(
        response('resp_1', [
          call('call_weather', 'get_weather'),
        ]),
      )
      .mockResolvedValue(textResponse());

    await callModel(client, {
      model: 'test-model',
      input: 'hi',
      tools: [
        weather.tool,
      ],
      toolChoice: 'auto',
    }).getText();

    expect(weather.execute).toHaveBeenCalledTimes(1);
  });
});
