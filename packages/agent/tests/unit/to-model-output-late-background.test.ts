import type { OpenRouterCore } from '@openrouter/sdk/core';
import type * as models from '@openrouter/sdk/models';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import { callModel } from '../../src/inner-loop/call-model.js';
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

function callResponse(id: string) {
  return {
    ok: true,
    value: makeResponse(id, [
      {
        type: 'function_call',
        id: 'fc_call_bg',
        callId: 'call_bg',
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

/**
 * Background tool that always outlives `graceMs`, so its result arrives as a
 * late `tool_task_result` envelope. The input schema coerces `id` to a
 * number, so the mapper can tell parsed input from raw wire arguments.
 */
function makeLateTool(
  mapper: (args: {
    output: {
      secret: string;
      id: number;
    };
    input: {
      id: number;
    };
  }) => unknown,
) {
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const seenInputs: unknown[] = [];
  const built = tool({
    name: 'lookup',
    lifecycle: 'background',
    inputSchema: z.object({
      id: z.coerce.number(),
    }),
    outputSchema: z.object({
      secret: z.string(),
      id: z.number(),
    }),
    graceMs: 0,
    run: async ({ id }) => {
      await gate;
      return {
        secret: SECRET,
        id,
      };
    },
    toModelOutput: (async (args: {
      output: {
        secret: string;
        id: number;
      };
      input: {
        id: number;
      };
    }) => {
      seenInputs.push(args.input);
      return mapper(args);
    }) as never,
  });
  return {
    tool: built,
    release: () => release?.(),
    seenInputs,
  };
}

function userEnvelopes(callIndex: number): string[] {
  const input = mockBetaResponsesSend.mock.calls[callIndex]?.[1]?.responsesRequest?.input as Array<{
    role?: string;
    content?: unknown;
  }>;
  return input
    .filter((m) => m.role === 'user' && typeof m.content === 'string')
    .map((m) => m.content as string)
    .filter((c) => c.includes('tool_task_result'));
}

function allRequestText(): string {
  return JSON.stringify(mockBetaResponsesSend.mock.calls.map((c) => c[1]?.responsesRequest?.input));
}

async function runInRun(late: ReturnType<typeof makeLateTool>) {
  mockBetaResponsesSend
    .mockResolvedValueOnce(callResponse('resp_1'))
    .mockImplementationOnce(async () => {
      late.release();
      return textResponse('resp_2');
    })
    .mockResolvedValueOnce(textResponse('resp_3'));

  await callModel(client, {
    model: 'test-model',
    input: 'look it up',
    tools: [
      late.tool,
    ] as const,
    asyncTools: {
      onRunEnd: 'drain',
      drainTimeoutMs: 5_000,
    },
  }).getText();

  expect(mockBetaResponsesSend).toHaveBeenCalledTimes(3);
  const envelopes = userEnvelopes(2);
  expect(envelopes).toHaveLength(1);
  return envelopes[0] ?? '';
}

describe('toModelOutput on late background deliveries', () => {
  beforeEach(() => {
    mockBetaResponsesSend.mockReset();
  });

  it('applies a content mapper to the delivered envelope, with schema-parsed input', async () => {
    const late = makeLateTool(({ output }) => ({
      type: 'content',
      value: [
        {
          type: 'input_text',
          text: `id=${output.id} secret=${MASK}`,
        },
      ],
    }));

    const envelope = await runInRun(late);

    expect(envelope).toContain(`id=7 secret=${MASK}`);
    expect(envelope).toContain('"status":"completed"');
    expect(allRequestText()).not.toContain(SECRET);
    expect(late.seenInputs).toEqual([
      {
        id: 7,
      },
    ]);
  });

  it('applies a json mapper to the delivered envelope', async () => {
    const late = makeLateTool(({ output }) => ({
      type: 'json',
      value: {
        id: output.id,
        secret: MASK,
      },
    }));

    const envelope = await runInRun(late);

    expect(envelope).toContain(`"result":{"id":7,"secret":"${MASK}"}`);
    expect(allRequestText()).not.toContain(SECRET);
  });

  it('fails the delivery closed when the mapper returns an unknown type', async () => {
    const late = makeLateTool(({ output }) => ({
      type: 'text',
      value: output.secret,
    }));

    const envelope = await runInRun(late);

    expect(envelope).toContain('"status":"failed"');
    expect(envelope).toContain("must return type 'content' or 'json'");
    expect(allRequestText()).not.toContain(SECRET);
  });

  it('fails the delivery closed when the mapper throws', async () => {
    const late = makeLateTool(() => {
      throw new Error('mapper refused');
    });

    const envelope = await runInRun(late);

    expect(envelope).toContain('"status":"failed"');
    expect(envelope).toContain('mapper refused');
    expect(allRequestText()).not.toContain(SECRET);
  });

  it('falls back to the raw arguments when they do not parse against the input schema', async () => {
    const late = makeLateTool(({ output }) => ({
      type: 'json',
      value: {
        id: output.id,
      },
    }));
    // The mapper runs after `execute`; make the parse fail only at mapping
    // time by refining the schema after the tool was built.
    const fn = late.tool.function as {
      inputSchema: z.ZodType;
    };
    const original = fn.inputSchema;
    let calls = 0;
    fn.inputSchema = original.refine(() => {
      calls++;
      return calls === 1;
    });

    const envelope = await runInRun(late);

    expect(envelope).toContain('"result":{"id":7}');
    expect(late.seenInputs).toEqual([
      {
        id: '7',
      },
    ]);
  });

  it('applies the mapper to an envelope persisted after the run ends', async () => {
    let stored: ConversationState | null = null;
    const accessor: StateAccessor = {
      load: async () => stored,
      save: async (s) => {
        stored = s;
      },
    };
    const late = makeLateTool(({ output }) => ({
      type: 'json',
      value: {
        id: output.id,
        secret: MASK,
      },
    }));

    mockBetaResponsesSend
      .mockResolvedValueOnce(callResponse('resp_1'))
      .mockImplementationOnce(async () => {
        late.release();
        return textResponse('resp_2');
      });

    await callModel(client, {
      model: 'test-model',
      input: 'look it up',
      tools: [
        late.tool,
      ] as const,
      state: accessor,
      asyncTools: {
        onRunEnd: 'cancel',
      },
    }).getText();

    const persisted = JSON.stringify((stored as ConversationState | null)?.messages ?? []);
    expect(persisted).toContain('tool_task_result');
    expect(persisted).not.toContain(SECRET);
  });
});
