import type { OpenRouterCore } from '@openrouter/sdk/core';
import type * as models from '@openrouter/sdk/models';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import { HooksManager } from '../../src/lib/hooks-manager.js';
import type { DoomLoopDetectedPayload } from '../../src/lib/hooks-schemas.js';
import { tool } from '../../src/lib/tool.js';

const mockBetaResponsesSend = vi.hoisted(() => vi.fn());

vi.mock('@openrouter/sdk/funcs/betaResponsesSend', () => ({
  betaResponsesSend: mockBetaResponsesSend,
}));

const { ModelResult } = await import('../../src/lib/model-result.js');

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
        name: 'route',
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

const request = {
  model: 'test-model',
  input: 'go',
};

beforeEach(() => {
  mockBetaResponsesSend.mockReset();
});

describe('nextTurnParams receives the parsed input that execute receives', () => {
  it('passes inputSchema-normalized arguments to nextTurnParams callbacks', async () => {
    const executeInputs: unknown[] = [];
    const nextTurnInputs: unknown[] = [];
    const route = tool({
      name: 'route',
      inputSchema: z.object({
        tier: z.string().toLowerCase(),
        fast: z.boolean().default(false),
      }),
      execute: async (input) => {
        executeInputs.push(input);
        return 'ok';
      },
      nextTurnParams: {
        model: (input) => {
          nextTurnInputs.push(input);
          return input.tier === 'premium' ? 'premium-model' : 'cheap-model';
        },
      },
    });

    mockBetaResponsesSend
      .mockResolvedValueOnce(toolCallResponse('resp_1', 'call_1', '{"tier":"PREMIUM"}'))
      .mockResolvedValueOnce(textResponse('resp_2'));

    await new ModelResult({
      request,
      client: {} as OpenRouterCore,
      tools: [
        route,
      ] as const,
    }).getResponse();

    const parsed = {
      tier: 'premium',
      fast: false,
    };
    expect(executeInputs).toEqual([
      parsed,
    ]);
    expect(nextTurnInputs).toEqual([
      parsed,
    ]);
    expect(mockBetaResponsesSend.mock.calls[1]?.[1]?.responsesRequest?.model).toBe('premium-model');
  });
});

describe('doom-loop fingerprints use the parsed input', () => {
  it('detects repeats that differ only in spelling the inputSchema normalizes', async () => {
    const detected: DoomLoopDetectedPayload[] = [];
    const route = tool({
      name: 'route',
      inputSchema: z.object({
        tier: z.string().toLowerCase(),
      }),
      execute: async () => 'ok',
    });

    const hooks = new HooksManager();
    hooks.on('DoomLoopDetected', {
      handler: (payload) => {
        detected.push(payload);
      },
    });

    mockBetaResponsesSend
      .mockResolvedValueOnce(toolCallResponse('resp_1', 'call_1', '{"tier":"premium"}'))
      .mockResolvedValueOnce(toolCallResponse('resp_2', 'call_2', '{"tier":"PREMIUM"}'))
      .mockResolvedValueOnce(textResponse('resp_3'));

    await new ModelResult({
      request,
      client: {} as OpenRouterCore,
      tools: [
        route,
      ] as const,
      doomLoop: true,
      hooks,
    }).getResponse();

    expect(detected).toHaveLength(1);
    expect(detected[0]).toMatchObject({
      detector: 'tool-fingerprint',
      action: 'observe',
      streak: 2,
      toolName: 'route',
    });
  });
});
