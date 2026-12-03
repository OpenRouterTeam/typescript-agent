import type { OpenRouterCore } from '@openrouter/sdk/core';
import type * as models from '@openrouter/sdk/models';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import { tool } from '../../src/lib/tool.js';
import type { ConversationState, StateAccessor, Tool } from '../../src/lib/tool-types.js';

const mockBetaResponsesSend = vi.hoisted(() => vi.fn());

vi.mock('@openrouter/sdk/funcs/betaResponsesSend', () => ({
  betaResponsesSend: mockBetaResponsesSend,
}));

const { ModelResult } = await import('../../src/lib/model-result.js');

const SECRET = 'SENTINEL-PRIVATE-VALUE';

function makeResponse(
  id: string,
  output: models.OpenResponsesResult['output'],
): models.OpenResponsesResult {
  return {
    id,
    object: 'response',
    createdAt: 0,
    model: 'test-model',
    status: 'completed',
    completedAt: 0,
    output,
    error: null,
    incompleteDetails: null,
    temperature: null,
    topP: null,
    presencePenalty: null,
    frequencyPenalty: null,
    metadata: null,
    instructions: null,
    tools: [],
    toolChoice: 'auto',
    parallelToolCalls: false,
  };
}

function toolCallResponse(id: string, callId: string, args: string) {
  return {
    ok: true,
    value: makeResponse(id, [
      {
        type: 'function_call',
        id: `fc_${callId}`,
        callId,
        name: 'lookup',
        arguments: args,
        status: 'completed',
      },
    ]),
  };
}

function textResponse(id: string) {
  return {
    ok: true,
    value: makeResponse(id, [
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
    ]),
  };
}

function createMemoryAccessor<TTools extends readonly Tool[]>(): {
  accessor: StateAccessor<TTools>;
  get: () => ConversationState<TTools> | null;
} {
  let state: ConversationState<TTools> | null = null;
  return {
    accessor: {
      load: async () => state,
      save: async (next) => {
        state = next;
      },
    },
    get: () => state,
  };
}

/** Every function_call_output the SDK sent to the model, across all requests. */
function sentToolOutputs(): unknown[] {
  return mockBetaResponsesSend.mock.calls.flatMap((call) => {
    const input = call[1]?.responsesRequest?.input;
    return Array.isArray(input)
      ? input
          .filter((item: { type?: string }) => item?.type === 'function_call_output')
          .map((item: { output: unknown }) => item.output)
      : [];
  });
}

const request = {
  model: 'test-model',
  input: 'look it up',
};

const PUBLIC = {
  status: 'ok',
};

function redactToJson() {
  return {
    type: 'json' as const,
    value: PUBLIC,
  };
}

function multiCallResponse(
  id: string,
  calls: Array<
    [
      string,
      string,
    ]
  >,
) {
  return {
    ok: true,
    value: makeResponse(
      id,
      calls.map(([callId, name]) => ({
        type: 'function_call' as const,
        id: `fc_${callId}`,
        callId,
        name,
        arguments: '{"access":"x"}',
        status: 'completed' as const,
      })),
    ),
  };
}

const inputSchema = z.object({
  access: z.string(),
});

function expectOnlyPublicOutput(outputs: unknown[]) {
  expect(JSON.stringify(outputs)).not.toContain(SECRET);
  expect(outputs).toContainEqual(JSON.stringify(PUBLIC));
}

beforeEach(() => {
  mockBetaResponsesSend.mockReset();
});

describe('toModelOutput json results reach the model', () => {
  it('sends the json value on the direct tool round', async () => {
    const lookup = tool({
      name: 'lookup',
      inputSchema,
      execute: async () => ({
        secret: SECRET,
      }),
      toModelOutput: redactToJson,
    });

    mockBetaResponsesSend
      .mockResolvedValueOnce(toolCallResponse('resp_1', 'call_1', '{"access":"x"}'))
      .mockResolvedValueOnce(textResponse('resp_2'));

    await new ModelResult({
      request,
      client: {} as OpenRouterCore,
      tools: [
        lookup,
      ] as const,
    }).getResponse();

    expectOnlyPublicOutput(sentToolOutputs());
  });

  it('sends the json value for a background tool that settles in its grace window', async () => {
    const render = tool({
      name: 'lookup',
      lifecycle: 'background',
      inputSchema,
      outputSchema: z.object({
        secret: z.string(),
      }),
      graceMs: 1_000,
      run: async () => ({
        secret: SECRET,
      }),
      toModelOutput: redactToJson,
    });

    mockBetaResponsesSend
      .mockResolvedValueOnce(toolCallResponse('resp_1', 'call_1', '{"access":"x"}'))
      .mockResolvedValueOnce(textResponse('resp_2'));

    await new ModelResult({
      request,
      client: {} as OpenRouterCore,
      tools: [
        render,
      ] as const,
    }).getResponse();

    expectOnlyPublicOutput(sentToolOutputs());
  });

  it('sends the json value for an approved call on resume', async () => {
    const lookup = tool({
      name: 'lookup',
      inputSchema,
      requireApproval: true,
      execute: async () => ({
        secret: SECRET,
      }),
      toModelOutput: redactToJson,
    });
    const tools = [
      lookup,
    ] as const;
    const { accessor, get } = createMemoryAccessor<typeof tools>();

    mockBetaResponsesSend.mockResolvedValueOnce(
      toolCallResponse('resp_1', 'call_1', '{"access":"x"}'),
    );
    await new ModelResult({
      request,
      client: {} as OpenRouterCore,
      tools,
      state: accessor,
    }).getResponse();
    expect(get()?.status).toBe('awaiting_approval');

    mockBetaResponsesSend.mockResolvedValueOnce(textResponse('resp_2'));
    await new ModelResult({
      request: {
        ...request,
        input: [],
      },
      client: {} as OpenRouterCore,
      tools,
      state: accessor,
      approveToolCalls: [
        'call_1',
      ],
    }).getResponse();

    expectOnlyPublicOutput(sentToolOutputs());
  });

  it.each([
    'sync',
    'background',
  ] as const)('sends the json value for a %s call auto-approved alongside a paused one', async (lifecycle) => {
    const lookup =
      lifecycle === 'sync'
        ? tool({
            name: 'lookup',
            inputSchema,
            execute: async () => ({
              secret: SECRET,
            }),
            toModelOutput: redactToJson,
          })
        : tool({
            name: 'lookup',
            lifecycle: 'background',
            inputSchema,
            outputSchema: z.object({
              secret: z.string(),
            }),
            run: async () => ({
              secret: SECRET,
            }),
            toModelOutput: redactToJson,
          });
    const gated = tool({
      name: 'gated',
      inputSchema,
      requireApproval: true,
      execute: async () => ({
        ok: true,
      }),
    });
    const tools = [
      lookup,
      gated,
    ] as const;
    const { accessor, get } = createMemoryAccessor<typeof tools>();

    mockBetaResponsesSend.mockResolvedValueOnce(
      multiCallResponse('resp_1', [
        [
          'call_1',
          'lookup',
        ],
        [
          'call_2',
          'gated',
        ],
      ]),
    );
    await new ModelResult({
      request,
      client: {} as OpenRouterCore,
      tools,
      state: accessor,
    }).getResponse();
    expect(get()?.status).toBe('awaiting_approval');

    mockBetaResponsesSend.mockResolvedValueOnce(textResponse('resp_2'));
    await new ModelResult({
      request: {
        ...request,
        input: [],
      },
      client: {} as OpenRouterCore,
      tools,
      state: accessor,
      approveToolCalls: [
        'call_2',
      ],
    }).getResponse();

    expectOnlyPublicOutput(sentToolOutputs());
  });

  it('refuses an unsupported toModelOutput type instead of sending the raw result', async () => {
    const lookup = tool({
      name: 'lookup',
      inputSchema,
      execute: async () => ({
        secret: SECRET,
      }),
      toModelOutput: () =>
        ({
          type: 'text',
          value: 'nope',
        }) as never,
    });

    mockBetaResponsesSend
      .mockResolvedValueOnce(toolCallResponse('resp_1', 'call_1', '{"access":"x"}'))
      .mockResolvedValue(textResponse('resp_2'));

    await new ModelResult({
      request,
      client: {} as OpenRouterCore,
      tools: [
        lookup,
      ] as const,
    })
      .getResponse()
      .catch(() => undefined);

    expect(JSON.stringify(sentToolOutputs())).not.toContain(SECRET);
  });
});
