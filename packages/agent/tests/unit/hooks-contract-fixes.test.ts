/**
 * Regression tests for the hooks contract fixes:
 *
 * 1. Payload validation feeds `parsed.data` into the chain (transforms /
 *    defaults / key-stripping apply).
 * 2. `emit.mutated` is the authoritative mutation signal (payload cloning by
 *    validation no longer false-positives reference comparisons).
 * 3. Non-plain payloads (Date, Map, class instances) pass through the chain
 *    un-cloned and un-mangled.
 * 4. `asyncTimeout` bounds how long drain() waits and aborts the emit signal
 *    so handlers can cancel cooperatively.
 * 5. `abortInflight()` reaches fire-and-forget work that outlives the emit.
 * 6. drain() runs on session teardown even when SessionStart never fired
 *    (approval-resume path).
 *
 * Void-result schema handling (isVoidSchema pinning, custom void hooks) is
 * covered separately in hooks-void-schema.test.ts.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as z4 from 'zod/v4';
import { HooksManager } from '../../src/lib/hooks-manager.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('payload validation uses parsed.data', () => {
  it('applies .transform() so handlers see the schema OUTPUT type', async () => {
    const manager = new HooksManager({
      Numify: {
        payload: z4.object({
          n: z4.string().transform((s) => Number(s)),
        }),
        result: z4.void(),
      },
    });

    let seen: unknown;
    manager.on('Numify', {
      handler: (payload) => {
        seen = payload.n;
      },
    });

    // emit() is typed with the schema INPUT (`{ n: string }`), while the
    // handler above sees the OUTPUT (`{ n: number }`) — no casting needed.
    await manager.emit('Numify', {
      n: '42',
    });

    expect(seen).toBe(42);
  });

  it('applies .default() for omitted fields', async () => {
    const manager = new HooksManager({
      Defaulted: {
        payload: z4.object({
          level: z4.string().default('info'),
        }),
        result: z4.void(),
      },
    });

    let seen: unknown;
    manager.on('Defaulted', {
      handler: (payload) => {
        seen = payload.level;
      },
    });

    // `.default()` makes the field optional on the INPUT side, so `{}` is a
    // valid payload without casting.
    await manager.emit('Defaulted', {});

    expect(seen).toBe('info');
  });

  it('finalPayload reflects the parsed shape', async () => {
    const manager = new HooksManager({
      Stripped: {
        payload: z4.object({
          keep: z4.string(),
        }),
        result: z4.void(),
      },
    });
    manager.on('Stripped', {
      handler: () => {},
    });

    const rawPayload = {
      keep: 'yes',
      extra: 'stripped-by-zod-object-default',
    };
    const result = await manager.emit('Stripped', rawPayload);

    expect(result.finalPayload).toEqual({
      keep: 'yes',
    });
  });
});

describe('emit.mutated is the authoritative mutation signal', () => {
  it('is false when no handler pipes a mutation (despite payload cloning)', async () => {
    const manager = new HooksManager();
    manager.on('PreToolUse', {
      handler: () => undefined,
    });

    const result = await manager.emit(
      'PreToolUse',
      {
        toolName: 't',
        toolInput: {},
      },
      {
        toolName: 't',
      },
    );

    expect(result.mutated).toBe(false);
  });

  it('is true when a handler returns mutatedInput', async () => {
    const manager = new HooksManager();
    manager.on('PreToolUse', {
      handler: () => ({
        mutatedInput: {
          injected: true,
        },
      }),
    });

    const result = await manager.emit(
      'PreToolUse',
      {
        toolName: 't',
        toolInput: {},
      },
      {
        toolName: 't',
      },
    );

    expect(result.mutated).toBe(true);
    expect(result.finalPayload.toolInput).toEqual({
      injected: true,
    });
  });

  it('mutation from a blocking handler still lands before the short-circuit', async () => {
    const manager = new HooksManager();
    manager.on('PreToolUse', {
      handler: () => ({
        mutatedInput: {
          scrubbed: true,
        },
        block: 'policy',
      }),
    });

    const result = await manager.emit(
      'PreToolUse',
      {
        toolName: 't',
        toolInput: {
          secret: 'x',
        },
      },
      {
        toolName: 't',
      },
    );

    expect(result.blocked).toBe(true);
    expect(result.mutated).toBe(true);
    expect(result.finalPayload.toolInput).toEqual({
      scrubbed: true,
    });
  });
});

describe('non-plain payloads pass through un-mangled', () => {
  it('a Date payload reaches the handler intact', async () => {
    const manager = new HooksManager({
      Dated: {
        payload: z4.date(),
        result: z4.void(),
      },
    });

    let seen: unknown;
    manager.on('Dated', {
      handler: (payload) => {
        seen = payload;
      },
    });

    const d = new Date('2026-01-01T00:00:00Z');
    await manager.emit('Dated', d);

    expect(seen).toBeInstanceOf(Date);
    expect((seen as Date).getTime()).toBe(d.getTime());
  });

  it('a Map payload reaches the handler intact (no schema registered)', async () => {
    const manager = new HooksManager({
      Mapped: {
        payload: z4.instanceof(Map),
        result: z4.void(),
      },
    });

    let seen: unknown;
    manager.on('Mapped', {
      handler: (payload) => {
        seen = payload;
      },
    });

    const m = new Map([
      [
        'k',
        'v',
      ],
    ]);
    await manager.emit('Mapped', m);

    expect(seen).toBeInstanceOf(Map);
    expect((seen as Map<string, string>).get('k')).toBe('v');
  });
});

describe('asyncTimeout and abortInflight semantics', () => {
  it('drain() resolves at the asyncTimeout even when work never settles', async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const manager = new HooksManager();

    manager.on('PostToolUse', {
      handler: () => ({
        async: true as const,
        work: new Promise<never>(() => {}),
        asyncTimeout: 1_000,
      }),
    });

    await manager.emit(
      'PostToolUse',
      {
        toolName: 't',
        toolInput: {},
        toolOutput: null,
        durationMs: 1,
      },
      {
        toolName: 't',
      },
    );

    let drained = false;
    const drainPromise = manager.drain().then(() => {
      drained = true;
    });

    await vi.advanceTimersByTimeAsync(999);
    expect(drained).toBe(false);

    await vi.advanceTimersByTimeAsync(2);
    await drainPromise;
    expect(drained).toBe(true);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('exceeded its 1000ms timeout'));
  });

  it('the emit signal is aborted when async work times out', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const manager = new HooksManager();

    let signal: AbortSignal | undefined;
    manager.on('PostToolUse', {
      handler: (_payload, ctx) => {
        signal = ctx.signal;
        return {
          async: true as const,
          work: new Promise<never>(() => {}),
          asyncTimeout: 500,
        };
      },
    });

    await manager.emit(
      'PostToolUse',
      {
        toolName: 't',
        toolInput: {},
        toolOutput: null,
        durationMs: 1,
      },
      {
        toolName: 't',
      },
    );

    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(501);
    expect(signal?.aborted).toBe(true);
  });

  it('abortInflight() reaches detached work that outlives the emit', async () => {
    const manager = new HooksManager();

    let signal: AbortSignal | undefined;
    let releaseWork: (() => void) | undefined;
    manager.on('PostToolUse', {
      handler: (_payload, ctx) => {
        signal = ctx.signal;
        return {
          async: true as const,
          work: new Promise<void>((resolve) => {
            releaseWork = resolve;
          }),
        };
      },
    });

    // emit() returns while the detached work is still pending.
    await manager.emit(
      'PostToolUse',
      {
        toolName: 't',
        toolInput: {},
        toolOutput: null,
        durationMs: 1,
      },
      {
        toolName: 't',
      },
    );

    expect(signal?.aborted).toBe(false);

    // The controller must still be registered because the work is pending.
    manager.abortInflight('shutdown');
    expect(signal?.aborted).toBe(true);

    releaseWork?.();
    await manager.drain();
  });

  it('controller is released once detached work settles', async () => {
    const manager = new HooksManager();

    let signal: AbortSignal | undefined;
    manager.on('PostToolUse', {
      handler: (_payload, ctx) => {
        signal = ctx.signal;
        return {
          async: true as const,
          work: Promise.resolve(),
        };
      },
    });

    await manager.emit(
      'PostToolUse',
      {
        toolName: 't',
        toolInput: {},
        toolOutput: null,
        durationMs: 1,
      },
      {
        toolName: 't',
      },
    );
    await manager.drain();

    // Work settled -> controller deregistered -> abortInflight is a no-op.
    manager.abortInflight('too-late');
    expect(signal?.aborted).toBe(false);
  });
});

describe('blocking hooks fail closed when the chain is aborted', () => {
  function registerTimeoutThenGuard(manager: HooksManager, guard: () => void) {
    manager.on('PreToolUse', {
      handler: () => ({
        async: true as const,
        work: new Promise<never>(() => {}),
        asyncTimeout: 10,
      }),
    });
    manager.on('PreToolUse', {
      handler: () => new Promise<void>((resolve) => setTimeout(resolve, 50)),
    });
    manager.on('PreToolUse', {
      handler: () => {
        guard();
        return {
          block: 'policy forbids this call',
        };
      },
    });
  }

  it('reports PreToolUse as blocked when a detached timeout skips a later guard', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const manager = new HooksManager();
    const guard = vi.fn();
    registerTimeoutThenGuard(manager, guard);

    const pending = manager.emit(
      'PreToolUse',
      {
        toolName: 't',
        toolInput: {},
      },
      {
        toolName: 't',
      },
    );
    await vi.advanceTimersByTimeAsync(60);
    const result = await pending;

    expect(guard).not.toHaveBeenCalled();
    expect(result.blocked).toBe(true);
  });

  it('reports PreToolUse as blocked when abortInflight() fires mid-chain', async () => {
    const manager = new HooksManager();
    const guard = vi.fn();
    manager.on('PreToolUse', {
      handler: () => {
        manager.abortInflight('shutdown');
      },
    });
    manager.on('PreToolUse', {
      handler: () => {
        guard();
        return {
          block: 'policy forbids this call',
        };
      },
    });

    const result = await manager.emit(
      'PreToolUse',
      {
        toolName: 't',
        toolInput: {},
      },
      {
        toolName: 't',
      },
    );

    expect(guard).not.toHaveBeenCalled();
    expect(result.blocked).toBe(true);
  });

  it('still runs every PreToolUse handler when detached work settles in time', async () => {
    const manager = new HooksManager();
    const guard = vi.fn();
    manager.on('PreToolUse', {
      handler: () => ({
        async: true as const,
        work: Promise.resolve(),
        asyncTimeout: 10,
      }),
    });
    manager.on('PreToolUse', {
      handler: () => {
        guard();
      },
    });

    const result = await manager.emit(
      'PreToolUse',
      {
        toolName: 't',
        toolInput: {},
      },
      {
        toolName: 't',
      },
    );

    expect(guard).toHaveBeenCalledOnce();
    expect(result.blocked).toBe(false);
  });

  it('does not mark non-blocking hooks as blocked when aborted', async () => {
    const manager = new HooksManager();
    manager.on('PostToolUse', {
      handler: () => {
        manager.abortInflight('shutdown');
      },
    });
    manager.on('PostToolUse', {
      handler: () => {},
    });

    const result = await manager.emit(
      'PostToolUse',
      {
        toolName: 't',
        toolInput: {},
        toolOutput: null,
        durationMs: 1,
      },
      {
        toolName: 't',
      },
    );

    expect(result.blocked).toBe(false);
  });
});

describe('blocking hooks fail closed when a handler or payload fails', () => {
  const preToolUsePayload = {
    toolName: 't',
    toolInput: {},
  };
  const emitContext = {
    toolName: 't',
  };

  it('blocks PreToolUse when a handler throws', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const manager = new HooksManager();
    manager.on('PreToolUse', {
      handler: () => {
        throw new Error('policy service unavailable');
      },
    });

    const result = await manager.emit('PreToolUse', preToolUsePayload, emitContext);

    expect(result.blocked).toBe(true);
    expect(result.blockReason).toBe('Blocked: PreToolUse hook handler 0 failed');
  });

  it('stops the PreToolUse chain at the throwing handler', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const manager = new HooksManager();
    const later = vi.fn();
    manager.on('PreToolUse', {
      handler: () => {
        throw new Error('boom');
      },
    });
    manager.on('PreToolUse', {
      handler: later,
    });

    const result = await manager.emit('PreToolUse', preToolUsePayload, emitContext);

    expect(result.blocked).toBe(true);
    expect(later).not.toHaveBeenCalled();
  });

  it('blocks PreToolUse when a matcher function throws', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const manager = new HooksManager();
    const handler = vi.fn();
    manager.on('PreToolUse', {
      matcher: () => {
        throw new Error('bad matcher');
      },
      handler,
    });

    const result = await manager.emit('PreToolUse', preToolUsePayload, emitContext);

    expect(handler).not.toHaveBeenCalled();
    expect(result.blocked).toBe(true);
    expect(result.blockReason).toBe('Blocked: PreToolUse hook matcher/filter for handler 0 threw');
  });

  it('blocks PreToolUse when a filter throws', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const manager = new HooksManager();
    manager.on('PreToolUse', {
      filter: () => {
        throw new Error('bad filter');
      },
      handler: () => {},
    });

    const result = await manager.emit('PreToolUse', preToolUsePayload, emitContext);

    expect(result.blocked).toBe(true);
    expect(result.blockReason).toBe('Blocked: PreToolUse hook matcher/filter for handler 0 threw');
  });

  it('blocks PreToolUse when a handler returns an invalid result', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const manager = new HooksManager();
    manager.on('PreToolUse', {
      handler: () =>
        ({
          block: 42,
        }) as never,
    });

    const result = await manager.emit('PreToolUse', preToolUsePayload, emitContext);

    expect(result.blocked).toBe(true);
    expect(result.blockReason).toBe('Blocked: PreToolUse hook handler 0 failed');
  });

  it('blocks UserPromptSubmit when a handler throws', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const manager = new HooksManager();
    manager.on('UserPromptSubmit', {
      handler: () => {
        throw new Error('moderation down');
      },
    });

    const result = await manager.emit('UserPromptSubmit', {
      prompt: 'hi',
    });

    expect(result.blocked).toBe(true);
    expect(result.blockReason).toBe('Blocked: UserPromptSubmit hook handler 0 failed');
  });

  it('blocks PreToolUse when the payload fails validation', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const manager = new HooksManager();
    const handler = vi.fn();
    manager.on('PreToolUse', {
      handler,
    });

    const result = await manager.emit(
      'PreToolUse',
      {
        toolName: 't',
        toolInput: 'not an object',
      } as never,
      emitContext,
    );

    expect(handler).not.toHaveBeenCalled();
    expect(result.blocked).toBe(true);
    expect(result.blockReason).toBe('Blocked: PreToolUse hook payload failed validation');
  });

  it('reports a reason when a blocking chain is aborted', async () => {
    const manager = new HooksManager();
    manager.on('PreToolUse', {
      handler: () => {
        manager.abortInflight('shutdown');
      },
    });
    manager.on('PreToolUse', {
      handler: () => {},
    });

    const result = await manager.emit('PreToolUse', preToolUsePayload, emitContext);

    expect(result.blocked).toBe(true);
    expect(result.blockReason).toContain('aborted');
  });

  it('keeps log-and-continue for non-blocking hooks', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const manager = new HooksManager();
    const later = vi.fn();
    manager.on('PostToolUse', {
      handler: () => {
        throw new Error('telemetry down');
      },
    });
    manager.on('PostToolUse', {
      handler: later,
    });

    const result = await manager.emit(
      'PostToolUse',
      {
        toolName: 't',
        toolInput: {},
        toolOutput: 'ok',
        durationMs: 1,
      },
      emitContext,
    );

    expect(later).toHaveBeenCalledOnce();
    expect(result.blocked).toBe(false);
    expect(result.blockReason).toBeUndefined();
    expect(warn).toHaveBeenCalled();
  });

  it('keeps blocked false for a non-blocking hook with an invalid payload', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const manager = new HooksManager();

    const result = await manager.emit('PostToolUse', {
      toolName: 1,
    } as never);

    expect(result.blocked).toBe(false);
  });

  it('still rethrows in strict mode', async () => {
    const manager = new HooksManager(undefined, {
      throwOnHandlerError: true,
    });
    manager.on('PreToolUse', {
      handler: () => {
        throw new Error('strict boom');
      },
    });

    await expect(manager.emit('PreToolUse', preToolUsePayload, emitContext)).rejects.toThrow(
      'strict boom',
    );
  });
});
