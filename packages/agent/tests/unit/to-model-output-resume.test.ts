import type { OpenRouterCore } from '@openrouter/sdk/core';
import type * as models from '@openrouter/sdk/models';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import { callModel } from '../../src/inner-loop/call-model.js';
import { resumeToolResults } from '../../src/inner-loop/resume-tool-results.js';
import { tool } from '../../src/lib/tool.js';
import type { ConversationState, StateAccessor } from '../../src/lib/tool-types.js';

const mockBetaResponsesSend = vi.hoisted(() => vi.fn());

vi.mock('@openrouter/sdk/funcs/betaResponsesSend', () => ({
  betaResponsesSend: mockBetaResponsesSend,
}));

const SECRET = 'SENTINEL-PRIVATE-VALUE';
const MASK = '[masked]';

const client = {
  _options: {},
} as OpenRouterCore;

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
  } as models.OpenResponsesResult;
}

function callResponse() {
  return {
    ok: true,
    value: makeResponse('resp_1', [
      {
        type: 'function_call',
        id: 'fc_call_d',
        callId: 'call_d',
        name: 'lookup',
        arguments: '{"id":"7"}',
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

type Output = {
  secret: string;
  id: number;
};

/**
 * Deferred tool whose input schema coerces `id` to a number, so the mapper
 * can tell schema-parsed input from the raw wire arguments.
 */
function makeDeferredTool(
  mapper?: (args: {
    output: Output;
    input: {
      id: number;
    };
  }) => unknown,
) {
  const seenInputs: unknown[] = [];
  const built = tool({
    name: 'lookup',
    lifecycle: 'deferred',
    inputSchema: z.object({
      id: z.coerce.number(),
    }),
    outputSchema: z.object({
      secret: z.string(),
      id: z.number(),
    }),
    run: async ({ id }, ctx) => {
      if (!ctx) {
        throw new Error('no ctx');
      }
      return ctx.defer(`task_${id}`);
    },
    ...(mapper && {
      toModelOutput: (args: {
        output: Output;
        input: {
          id: number;
        };
      }) => {
        seenInputs.push(args.input);
        return mapper(args) as never;
      },
    }),
  });
  return {
    built,
    seenInputs,
  };
}

function lastUserContent(state: ConversationState | null): string {
  const messages = state?.messages;
  if (!Array.isArray(messages)) {
    throw new Error('no messages');
  }
  const last = messages[messages.length - 1] as {
    role?: string;
    content?: unknown;
  };
  expect(last.role).toBe('user');
  return String(last.content);
}

function envelopeOf(content: string): Record<string, unknown> {
  const line = content.split('\n').find((l) => l.includes('"tool_task_result"'));
  return JSON.parse(line ?? 'null') as Record<string, unknown>;
}

describe('toModelOutput on resumeToolResults deliveries', () => {
  let stored: ConversationState | null;
  let accessor: StateAccessor;

  beforeEach(() => {
    mockBetaResponsesSend.mockReset();
    stored = null;
    accessor = {
      load: async () => stored,
      save: async (state) => {
        stored = state;
      },
    };
  });

  async function startDeferred(built: ReturnType<typeof makeDeferredTool>['built']) {
    mockBetaResponsesSend.mockResolvedValueOnce(callResponse());
    await callModel(client, {
      model: 'test-model',
      input: 'look it up',
      tools: [
        built,
      ] as const,
      state: accessor,
    }).getState();
    mockBetaResponsesSend.mockReset();
  }

  it('maps a content mapper result with schema-parsed input before the model sees it', async () => {
    const { built, seenInputs } = makeDeferredTool(({ input }) => ({
      type: 'content',
      value: [
        {
          type: 'input_text',
          text: `${MASK} id=${input.id}`,
        },
      ],
    }));
    await startDeferred(built);

    mockBetaResponsesSend.mockResolvedValueOnce(textResponse('resp_2'));
    const result = await built.resolve(client, {
      state: accessor,
      taskId: 'task_7',
      output: {
        secret: SECRET,
        id: 7,
      },
      run: {
        model: 'test-model',
      },
    });
    await result?.getText();

    const sent = JSON.stringify(mockBetaResponsesSend.mock.calls[0]?.[1]?.responsesRequest?.input);
    expect(sent).not.toContain(SECRET);
    expect(sent).toContain(MASK);
    expect(JSON.stringify(stored?.messages)).not.toContain(SECRET);
    expect(seenInputs).toEqual([
      {
        id: 7,
      },
    ]);
  });

  it('delivers the json mapper value in place of the raw result', async () => {
    const { built } = makeDeferredTool(({ output }) => ({
      type: 'json',
      value: {
        id: output.id,
        secret: MASK,
      },
    }));
    await startDeferred(built);

    await built.resolve(client, {
      state: accessor,
      taskId: 'task_7',
      output: {
        secret: SECRET,
        id: 7,
      },
    });

    const content = lastUserContent(stored);
    expect(content).not.toContain(SECRET);
    const envelope = envelopeOf(content);
    expect(envelope['status']).toBe('completed');
    expect(envelope['result']).toEqual({
      id: 7,
      secret: MASK,
    });
    expect(stored?.pendingAsyncTools?.[0]?.status).toBe('completed');
  });

  it('delivers a throwing mapper as failed, never the raw result', async () => {
    const { built } = makeDeferredTool(() => {
      throw new Error('mapper exploded');
    });
    await startDeferred(built);

    await built.resolve(client, {
      state: accessor,
      taskId: 'task_7',
      output: {
        secret: SECRET,
        id: 7,
      },
    });

    const content = lastUserContent(stored);
    expect(content).not.toContain(SECRET);
    const envelope = envelopeOf(content);
    expect(envelope['status']).toBe('failed');
    expect(envelope['error']).toContain('mapper exploded');
    expect(envelope).not.toHaveProperty('result');
    expect(stored?.pendingAsyncTools?.[0]?.status).toBe('failed');
  });

  it('delivers an unknown mapper result type as failed', async () => {
    const { built } = makeDeferredTool(({ output }) => ({
      type: 'text',
      value: output,
    }));
    await startDeferred(built);

    await built.resolve(client, {
      state: accessor,
      taskId: 'task_7',
      output: {
        secret: SECRET,
        id: 7,
      },
    });

    const content = lastUserContent(stored);
    expect(content).not.toContain(SECRET);
    const envelope = envelopeOf(content);
    expect(envelope['status']).toBe('failed');
    expect(envelope['error']).toContain("must return type 'content' or 'json'");
  });

  it('passes the raw arguments when they fail the input schema', async () => {
    const { built, seenInputs } = makeDeferredTool(() => ({
      type: 'json',
      value: MASK,
    }));
    stored = {
      id: 'conv_1',
      version: 1,
      createdAt: 0,
      updatedAt: 0,
      status: 'awaiting_async_tools',
      messages: [
        {
          type: 'function_call',
          id: 'fc_call_d',
          callId: 'call_d',
          name: 'lookup',
          arguments: '{"id":"not-a-number"}',
          status: 'completed',
        },
      ],
      pendingAsyncTools: [
        {
          callId: 'call_d',
          taskId: 'task_x',
          name: 'lookup',
          mode: 'defer',
          status: 'working',
          startedAt: 0,
        },
      ],
    } as unknown as ConversationState;

    await resumeToolResults(client, {
      state: accessor,
      tools: [
        built,
      ],
      results: [
        {
          taskId: 'task_x',
          output: {
            secret: SECRET,
            id: 1,
          },
        },
      ],
    });

    expect(seenInputs).toEqual([
      {
        id: 'not-a-number',
      },
    ]);
    expect(envelopeOf(lastUserContent(stored))['result']).toBe(MASK);
  });

  it('keeps the raw result when the tool has no mapper', async () => {
    const { built } = makeDeferredTool();
    await startDeferred(built);

    await built.resolve(client, {
      state: accessor,
      taskId: 'task_7',
      output: {
        secret: SECRET,
        id: 7,
      },
    });

    expect(envelopeOf(lastUserContent(stored))['result']).toEqual({
      secret: SECRET,
      id: 7,
    });
  });
});
