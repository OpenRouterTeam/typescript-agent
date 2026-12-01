import type { Client } from '@modelcontextprotocol/client';
import type { OpenRouterCore } from '@openrouter/sdk/core';
import type * as models from '@openrouter/sdk/models';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import { callModel } from '../../src/inner-loop/call-model.js';
import type { ConversationState, StateAccessor } from '../../src/lib/conversation-state.js';
import { tool } from '../../src/lib/tool.js';
import { wrapMcpTool } from '../../src/mcp/tool-wrapper.js';

const mockBetaResponsesSend = vi.hoisted(() => vi.fn());

vi.mock('@openrouter/sdk/funcs/betaResponsesSend', () => ({
  betaResponsesSend: mockBetaResponsesSend,
}));

function functionCallItem(
  callId: string,
  name: string,
  args: string,
): models.OutputFunctionCallItem {
  return {
    type: 'function_call',
    id: `fc_${callId}`,
    callId,
    name,
    arguments: args,
    status: 'completed',
  };
}

function messageItem(id: string, text: string) {
  return {
    id,
    type: 'message' as const,
    role: 'assistant' as const,
    status: 'completed' as const,
    content: [
      {
        type: 'output_text' as const,
        text,
        annotations: [],
      },
    ],
  };
}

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

// dispatchRequestOptions reads client._options.timeoutMs when a run signal
// is present — the mock client must carry it.
const client = {
  _options: {},
} as OpenRouterCore;

describe('tool cancellation & timeouts (per-tool signal + timeoutMs)', () => {
  beforeEach(() => {
    mockBetaResponsesSend.mockReset();
  });

  it('passes an unaborted ctx.signal to tool execute by default', async () => {
    let seenSignal: AbortSignal | undefined;
    let seenCallId: string | undefined;
    const probe = tool({
      name: 'probe',
      inputSchema: z.object({}),
      execute: async (_params, ctx) => {
        seenSignal = ctx?.signal;
        seenCallId = ctx?.callId;
        return {
          ok: true,
        };
      },
    });

    mockBetaResponsesSend
      .mockResolvedValueOnce({
        ok: true,
        value: makeResponse('resp_1', [
          functionCallItem('call_1', 'probe', '{}'),
        ]),
      })
      .mockResolvedValueOnce({
        ok: true,
        value: makeResponse('resp_2', [
          messageItem('msg_1', 'done'),
        ]),
      });

    await callModel(client, {
      model: 'test-model',
      input: 'go',
      tools: [
        probe,
      ] as const,
    }).getResponse();

    expect(seenSignal).toBeInstanceOf(AbortSignal);
    expect(seenSignal?.aborted).toBe(false);
    expect(seenCallId).toBe('call_1');
  });

  it('per-tool timeoutMs produces a tool_timeout error output and the loop continues', async () => {
    let toolSignalAborted = false;
    const slow = tool({
      name: 'slow',
      inputSchema: z.object({}),
      timeoutMs: 30,
      execute: async (_params, ctx) => {
        await new Promise<void>((resolve) => {
          // Body honors its signal only to record the abort — it never
          // resolves in time either way.
          ctx?.signal.addEventListener('abort', () => {
            toolSignalAborted = true;
            resolve();
          });
          setTimeout(resolve, 5_000).unref();
        });
        return {
          ok: true,
        };
      },
    });

    mockBetaResponsesSend
      .mockResolvedValueOnce({
        ok: true,
        value: makeResponse('resp_1', [
          functionCallItem('call_slow', 'slow', '{}'),
        ]),
      })
      .mockResolvedValueOnce({
        ok: true,
        value: makeResponse('resp_2', [
          messageItem('msg_1', 'done'),
        ]),
      });

    const start = Date.now();
    const response = await callModel(client, {
      model: 'test-model',
      input: 'go',
      tools: [
        slow,
      ] as const,
    }).getResponse();
    const elapsed = Date.now() - start;

    expect(response.id).toBe('resp_2');
    // The round waited ~the timeout, not the 5s body.
    expect(elapsed).toBeLessThan(2_000);
    expect(toolSignalAborted).toBe(true);

    // The follow-up request carried the timeout error output.
    const followupInput = mockBetaResponsesSend.mock.calls[1]?.[1]?.responsesRequest?.input as
      | Array<{
          type?: string;
          callId?: string;
          output?: string;
        }>
      | undefined;
    const timeoutOutput = followupInput?.find(
      (item) => item.type === 'function_call_output' && item.callId === 'call_slow',
    );
    expect(timeoutOutput?.output).toContain('timed out after 30ms');
  });

  it('run-level toolTimeoutMs applies as the default; tool-level overrides it', async () => {
    const executionLog: string[] = [];
    const fast = tool({
      name: 'fast',
      inputSchema: z.object({}),
      // Overrides the (tighter) run default — this one gets 10s.
      timeoutMs: 10_000,
      execute: async () => {
        await new Promise((resolve) => setTimeout(resolve, 60));
        executionLog.push('fast completed');
        return {
          ok: true,
        };
      },
    });

    mockBetaResponsesSend
      .mockResolvedValueOnce({
        ok: true,
        value: makeResponse('resp_1', [
          functionCallItem('call_fast', 'fast', '{}'),
        ]),
      })
      .mockResolvedValueOnce({
        ok: true,
        value: makeResponse('resp_2', [
          messageItem('msg_1', 'done'),
        ]),
      });

    await callModel(client, {
      model: 'test-model',
      input: 'go',
      tools: [
        fast,
      ] as const,
      toolTimeoutMs: 30, // run default would have killed the 60ms tool
    }).getResponse();

    // Tool-level 10s override won: the tool completed.
    expect(executionLog).toEqual([
      'fast completed',
    ]);
    const followupInput = mockBetaResponsesSend.mock.calls[1]?.[1]?.responsesRequest?.input as
      | Array<{
          type?: string;
          callId?: string;
          output?: string;
        }>
      | undefined;
    const output = followupInput?.find(
      (item) => item.type === 'function_call_output' && item.callId === 'call_fast',
    );
    expect(output?.output).toContain('"ok":true');
  });

  it('aborting the run signal mid-round aborts the tool ctx.signal', async () => {
    const controller = new AbortController();
    let toolSawAbort = false;

    const waiting = tool({
      name: 'waiting',
      inputSchema: z.object({}),
      execute: async (_params, ctx) => {
        // Abort the RUN once the tool is in flight.
        setTimeout(() => controller.abort(new Error('user cancelled')), 20);
        await new Promise<void>((resolve) => {
          ctx?.signal.addEventListener('abort', () => {
            toolSawAbort = true;
            resolve();
          });
        });
        throw new Error('aborted');
      },
    });

    mockBetaResponsesSend.mockResolvedValueOnce({
      ok: true,
      value: makeResponse('resp_1', [
        functionCallItem('call_w', 'waiting', '{}'),
      ]),
    });

    await expect(
      callModel(client, {
        model: 'test-model',
        input: 'go',
        tools: [
          waiting,
        ] as const,
        signal: controller.signal,
      }).getResponse(),
    ).rejects.toThrow();

    expect(toolSawAbort).toBe(true);
  });

  it('ModelResult.cancel() aborts in-flight tool signals', async () => {
    let toolSawAbort = false;
    let started: (() => void) | undefined;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });

    const hanging = tool({
      name: 'hanging',
      inputSchema: z.object({}),
      execute: async (_params, ctx) => {
        started?.();
        await new Promise<void>((resolve) => {
          ctx?.signal.addEventListener('abort', () => {
            toolSawAbort = true;
            resolve();
          });
        });
        throw new Error('cancelled');
      },
    });

    mockBetaResponsesSend.mockResolvedValueOnce({
      ok: true,
      value: makeResponse('resp_1', [
        functionCallItem('call_h', 'hanging', '{}'),
      ]),
    });

    const result = callModel(client, {
      model: 'test-model',
      input: 'go',
      tools: [
        hanging,
      ] as const,
    });

    const responsePromise = result.getResponse().catch(() => undefined);
    await startedPromise;
    await result.cancel();
    await responsePromise;

    expect(toolSawAbort).toBe(true);
  });
});

describe('tool concurrency controls', () => {
  beforeEach(() => {
    mockBetaResponsesSend.mockReset();
  });

  function makeCountingTool(
    name: string,
    activeCounter: {
      active: number;
      peak: number;
    },
  ) {
    return tool({
      name,
      inputSchema: z.object({
        id: z.number(),
      }),
      execute: async ({ id }) => {
        activeCounter.active++;
        activeCounter.peak = Math.max(activeCounter.peak, activeCounter.active);
        await new Promise((resolve) => setTimeout(resolve, 20));
        activeCounter.active--;
        return {
          id,
        };
      },
    });
  }

  it('toolConcurrency.round caps simultaneous executions within a round', async () => {
    const counter = {
      active: 0,
      peak: 0,
    };
    const counting = makeCountingTool('counting', counter);

    mockBetaResponsesSend
      .mockResolvedValueOnce({
        ok: true,
        value: makeResponse('resp_1', [
          functionCallItem('c1', 'counting', '{"id":1}'),
          functionCallItem('c2', 'counting', '{"id":2}'),
          functionCallItem('c3', 'counting', '{"id":3}'),
          functionCallItem('c4', 'counting', '{"id":4}'),
        ]),
      })
      .mockResolvedValueOnce({
        ok: true,
        value: makeResponse('resp_2', [
          messageItem('msg_1', 'done'),
        ]),
      });

    await callModel(client, {
      model: 'test-model',
      input: 'go',
      tools: [
        counting,
      ] as const,
      toolConcurrency: 2,
    }).getResponse();

    expect(counter.peak).toBe(2);
  });

  it('unbounded by default (all calls run at once)', async () => {
    const counter = {
      active: 0,
      peak: 0,
    };
    const counting = makeCountingTool('counting', counter);

    mockBetaResponsesSend
      .mockResolvedValueOnce({
        ok: true,
        value: makeResponse('resp_1', [
          functionCallItem('c1', 'counting', '{"id":1}'),
          functionCallItem('c2', 'counting', '{"id":2}'),
          functionCallItem('c3', 'counting', '{"id":3}'),
        ]),
      })
      .mockResolvedValueOnce({
        ok: true,
        value: makeResponse('resp_2', [
          messageItem('msg_1', 'done'),
        ]),
      });

    await callModel(client, {
      model: 'test-model',
      input: 'go',
      tools: [
        counting,
      ] as const,
    }).getResponse();

    expect(counter.peak).toBe(3);
  });

  it('per-tool maxConcurrency caps one tool independently and preserves output order', async () => {
    const counter = {
      active: 0,
      peak: 0,
    };
    const limited = tool({
      name: 'limited',
      inputSchema: z.object({
        id: z.number(),
      }),
      maxConcurrency: 1,
      execute: async ({ id }) => {
        counter.active++;
        counter.peak = Math.max(counter.peak, counter.active);
        // Later calls finish faster — completion order inverts call order.
        await new Promise((resolve) => setTimeout(resolve, 30 - id * 10));
        counter.active--;
        return {
          id,
        };
      },
    });

    mockBetaResponsesSend
      .mockResolvedValueOnce({
        ok: true,
        value: makeResponse('resp_1', [
          functionCallItem('c1', 'limited', '{"id":1}'),
          functionCallItem('c2', 'limited', '{"id":2}'),
        ]),
      })
      .mockResolvedValueOnce({
        ok: true,
        value: makeResponse('resp_2', [
          messageItem('msg_1', 'done'),
        ]),
      });

    await callModel(client, {
      model: 'test-model',
      input: 'go',
      tools: [
        limited,
      ] as const,
    }).getResponse();

    expect(counter.peak).toBe(1);

    // Output order matches call order regardless of completion order.
    const followupInput = mockBetaResponsesSend.mock.calls[1]?.[1]?.responsesRequest?.input as
      | Array<{
          type?: string;
          callId?: string;
        }>
      | undefined;
    const outputs = (followupInput ?? []).filter((item) => item.type === 'function_call_output');
    expect(outputs.map((o) => o.callId)).toEqual([
      'c1',
      'c2',
    ]);
  });

  it('a background tool with maxConcurrency: 1 completes without self-deadlock', async () => {
    // Load-bearing ordering invariant: the round's per-tool gate is
    // released (executeSingleToolCall's finally) BEFORE runBackgroundWork
    // re-acquires the same gate for the body. If background work ever
    // started while the round still held the gate, this run would hang.
    const bgLimited = tool({
      name: 'bg_limited',
      lifecycle: 'background',
      inputSchema: z.object({
        id: z.number(),
      }),
      outputSchema: z.object({
        id: z.number(),
      }),
      maxConcurrency: 1,
      graceMs: 0,
      run: async ({ id }) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return {
          id,
        };
      },
    });

    mockBetaResponsesSend
      .mockResolvedValueOnce({
        ok: true,
        value: makeResponse('resp_1', [
          functionCallItem('b1', 'bg_limited', '{"id":1}'),
          functionCallItem('b2', 'bg_limited', '{"id":2}'),
        ]),
      })
      .mockResolvedValueOnce({
        ok: true,
        value: makeResponse('resp_2', [
          messageItem('msg_1', 'both running'),
        ]),
      })
      .mockResolvedValue({
        ok: true,
        value: makeResponse('resp_3', [
          messageItem('msg_2', 'done'),
        ]),
      });

    // Would time out (vitest default) on a gate self-deadlock.
    const text = await callModel(client, {
      model: 'test-model',
      input: 'go',
      tools: [
        bgLimited,
      ] as const,
      asyncTools: {
        drainTimeoutMs: 5_000,
      },
    }).getText();
    expect(text.length).toBeGreaterThan(0);
  });

  it('semaphore releases on tool throw (later calls still run)', async () => {
    let secondRan = false;
    const flaky = tool({
      name: 'flaky',
      inputSchema: z.object({
        id: z.number(),
      }),
      maxConcurrency: 1,
      execute: async ({ id }) => {
        if (id === 1) {
          throw new Error('boom');
        }
        secondRan = true;
        return {
          id,
        };
      },
    });

    mockBetaResponsesSend
      .mockResolvedValueOnce({
        ok: true,
        value: makeResponse('resp_1', [
          functionCallItem('c1', 'flaky', '{"id":1}'),
          functionCallItem('c2', 'flaky', '{"id":2}'),
        ]),
      })
      .mockResolvedValueOnce({
        ok: true,
        value: makeResponse('resp_2', [
          messageItem('msg_1', 'done'),
        ]),
      });

    await callModel(client, {
      model: 'test-model',
      input: 'go',
      tools: [
        flaky,
      ] as const,
    }).getResponse();

    expect(secondRan).toBe(true);
  });

  it('enforces per-tool timeoutMs and aborts ctx.signal when resuming an approved tool', async () => {
    let savedState: ConversationState | null = null;
    const state: StateAccessor = {
      load: async () => savedState,
      save: async (next) => {
        savedState = next;
      },
    };

    let seenSignal: AbortSignal | undefined;
    const slowApproved = tool({
      name: 'slow_approved',
      inputSchema: z.object({}),
      requireApproval: true,
      timeoutMs: 30,
      execute: async (_params, ctx) => {
        seenSignal = ctx?.signal;
        return new Promise<{
          ok: boolean;
        }>((_resolve, reject) => {
          ctx?.signal?.addEventListener(
            'abort',
            () => reject(ctx.signal.reason ?? new Error('aborted')),
            {
              once: true,
            },
          );
        });
      },
    });

    mockBetaResponsesSend
      .mockResolvedValueOnce({
        ok: true,
        value: makeResponse('resp_1', [
          functionCallItem('call_appr_1', 'slow_approved', '{}'),
        ]),
      })
      .mockResolvedValueOnce({
        ok: true,
        value: makeResponse('resp_2', [
          messageItem('msg_1', 'timed out on resume'),
        ]),
      });

    // Turn 1: pauses for approval
    const first = callModel(client, {
      model: 'test-model',
      input: 'go',
      tools: [
        slowApproved,
      ] as const,
      state,
    });
    const pending = await first.getPendingToolCalls();
    expect(pending.map((p) => p.id)).toEqual([
      'call_appr_1',
    ]);

    // Turn 2: approve and resume — per-tool timeoutMs must fire and abort ctx.signal
    const resumed = callModel(client, {
      model: 'test-model',
      input: 'go',
      tools: [
        slowApproved,
      ] as const,
      state,
      approveToolCalls: [
        'call_appr_1',
      ],
    });
    const text = await resumed.getText();
    expect(text).toBe('timed out on resume');
    expect(seenSignal).toBeInstanceOf(AbortSignal);
    expect(seenSignal?.aborted).toBe(true);

    const secondInput = mockBetaResponsesSend.mock.calls[1]?.[1]?.responsesRequest?.input as Array<{
      type?: string;
      callId?: string;
      output?: string;
    }>;
    const outputItem = secondInput.find(
      (item) => item.type === 'function_call_output' && item.callId === 'call_appr_1',
    );
    expect(outputItem?.output).toContain('timed out after 30ms');
  });

  it('enforces run-level toolTimeoutMs when resuming an approved tool without per-tool timeoutMs', async () => {
    let savedState: ConversationState | null = null;
    const state: StateAccessor = {
      load: async () => savedState,
      save: async (next) => {
        savedState = next;
      },
    };

    let seenSignal: AbortSignal | undefined;
    const hangingApproved = tool({
      name: 'hanging_approved',
      inputSchema: z.object({}),
      requireApproval: true,
      execute: async (_params, ctx) => {
        seenSignal = ctx?.signal;
        return new Promise<{
          ok: boolean;
        }>(() => {
          // Ignores ctx.signal and never settles
        });
      },
    });

    mockBetaResponsesSend
      .mockResolvedValueOnce({
        ok: true,
        value: makeResponse('resp_1', [
          functionCallItem('call_appr_2', 'hanging_approved', '{}'),
        ]),
      })
      .mockResolvedValueOnce({
        ok: true,
        value: makeResponse('resp_2', [
          messageItem('msg_1', 'run timeout fired'),
        ]),
      });

    const first = callModel(client, {
      model: 'test-model',
      input: 'go',
      tools: [
        hangingApproved,
      ] as const,
      state,
      toolTimeoutMs: 30,
    });
    expect((await first.getPendingToolCalls()).map((p) => p.id)).toEqual([
      'call_appr_2',
    ]);

    const resumed = callModel(client, {
      model: 'test-model',
      input: 'go',
      tools: [
        hangingApproved,
      ] as const,
      state,
      toolTimeoutMs: 30,
      approveToolCalls: [
        'call_appr_2',
      ],
    });
    const text = await resumed.getText();
    expect(text).toBe('run timeout fired');
    expect(seenSignal).toBeInstanceOf(AbortSignal);
    expect(seenSignal?.aborted).toBe(true);

    const secondInput = mockBetaResponsesSend.mock.calls[1]?.[1]?.responsesRequest?.input as Array<{
      type?: string;
      callId?: string;
      output?: string;
    }>;
    const outputItem = secondInput.find(
      (item) => item.type === 'function_call_output' && item.callId === 'call_appr_2',
    );
    expect(outputItem?.output).toContain('timed out after 30ms');
  });

  it('enforces per-tool timeoutMs when resuming an approved background tool', async () => {
    let savedState: ConversationState | null = null;
    const state: StateAccessor = {
      load: async () => savedState,
      save: async (next) => {
        savedState = next;
      },
    };

    let seenSignal: AbortSignal | undefined;
    const bgApproved = tool({
      name: 'bg_approved',
      lifecycle: 'background',
      inputSchema: z.object({}),
      outputSchema: z.object({
        ok: z.boolean(),
      }),
      requireApproval: true,
      timeoutMs: 30,
      run: async (_params, ctx) => {
        seenSignal = ctx.signal;
        return new Promise<{
          ok: boolean;
        }>(() => {
          // Never settles
        });
      },
    });

    mockBetaResponsesSend
      .mockResolvedValueOnce({
        ok: true,
        value: makeResponse('resp_1', [
          functionCallItem('call_appr_bg', 'bg_approved', '{}'),
        ]),
      })
      .mockResolvedValueOnce({
        ok: true,
        value: makeResponse('resp_2', [
          messageItem('msg_1', 'bg approved timed out'),
        ]),
      });

    const first = callModel(client, {
      model: 'test-model',
      input: 'go',
      tools: [
        bgApproved,
      ] as const,
      state,
    });
    expect((await first.getPendingToolCalls()).map((p) => p.id)).toEqual([
      'call_appr_bg',
    ]);

    const resumed = callModel(client, {
      model: 'test-model',
      input: 'go',
      tools: [
        bgApproved,
      ] as const,
      state,
      approveToolCalls: [
        'call_appr_bg',
      ],
    });
    const text = await resumed.getText();
    expect(text).toBe('bg approved timed out');
    expect(seenSignal).toBeInstanceOf(AbortSignal);
    expect(seenSignal?.aborted).toBe(true);

    const secondInput = mockBetaResponsesSend.mock.calls[1]?.[1]?.responsesRequest?.input as Array<{
      type?: string;
      callId?: string;
      output?: string;
    }>;
    const outputItem = secondInput.find(
      (item) => item.type === 'function_call_output' && item.callId === 'call_appr_bg',
    );
    expect(outputItem?.output).toContain('timed out after 30ms');
  });

  it('aborts the signal passed to MCP client.callTool when toolTimeoutMs fires', async () => {
    let callToolSignal: AbortSignal | undefined;
    const fakeMcpClient = {
      callTool: (
        _params: unknown,
        opts?: {
          signal?: AbortSignal;
        },
      ) => {
        callToolSignal = opts?.signal;
        return new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener(
            'abort',
            () => reject(opts.signal?.reason ?? new Error('aborted')),
            {
              once: true,
            },
          );
        });
      },
    } as unknown as Client;

    const wrapped = wrapMcpTool(
      {
        name: 'slow_mcp',
        inputSchema: {
          type: 'object',
          properties: {},
        },
      },
      {
        client: fakeMcpClient,
      },
    );

    mockBetaResponsesSend
      .mockResolvedValueOnce({
        ok: true,
        value: makeResponse('resp_1', [
          functionCallItem('call_mcp_1', 'slow_mcp', '{}'),
        ]),
      })
      .mockResolvedValueOnce({
        ok: true,
        value: makeResponse('resp_2', [
          messageItem('msg_1', 'mcp timed out'),
        ]),
      });

    const text = await callModel(client, {
      model: 'test-model',
      input: 'go',
      tools: [
        wrapped,
      ] as const,
      toolTimeoutMs: 30,
    }).getText();

    expect(text).toBe('mcp timed out');
    expect(callToolSignal).toBeInstanceOf(AbortSignal);
    expect(callToolSignal?.aborted).toBe(true);
  });
});
