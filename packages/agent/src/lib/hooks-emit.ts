import type { $ZodType } from 'zod/v4/core';
import { safeParse } from 'zod/v4/core';
import { matchesTool } from './hooks-matchers.js';
import type {
  AsyncOutput,
  EmitResult,
  HookBehavior,
  HookEntry,
  LifecycleHookContext,
} from './hooks-types.js';
import { DEFAULT_ASYNC_TIMEOUT, HOOK_BEHAVIOR, isAsyncOutput } from './hooks-types.js';

export interface ExecuteChainOptions {
  readonly hookName: string;
  readonly throwOnHandlerError: boolean;
  readonly toolName?: string | undefined;
  /**
   * Optional Zod schema to validate each handler's result BEFORE the chain
   * applies mutation piping or short-circuit logic. Validation errors are
   * handled the same way as handler throws: either re-thrown (strict mode) or
   * logged as a warning (default).
   *
   * Void-typed hooks typically pass `undefined` here; results in that case are
   * not validated.
   */
  readonly resultSchema?: $ZodType | undefined;
  /**
   * Invoked when a handler's fire-and-forget `work` exceeds its
   * `asyncTimeout`. The manager uses this to abort the emit's signal so
   * handlers that observe `context.signal` can cancel the stale work.
   */
  readonly onAsyncTimeout?: ((hookName: string) => void) | undefined;
}

/**
 * Returns true only for plain objects (prototype of `Object.prototype` or
 * `null`) -- values where object-spread cloning is safe. Custom hooks can
 * register payload schemas like `z.number()`, `z.string()`, `z.array(...)`,
 * or `z.date()`; spreading a primitive silently produces `{}`, spreading an
 * array reindexes it into an object, and spreading a `Date`/`Map`/class
 * instance flattens it to a near-empty POJO. All of those would hand handlers
 * a mangled value, so only true plain objects are cloned; everything else
 * passes through untouched (and does not participate in mutation piping).
 */
function isPlainMutableObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Execute a chain of hook handlers sequentially.
 *
 * Supports:
 * - ToolMatcher and filter-based skipping (matcher fails closed: a handler with
 *   a matcher and no `options.toolName` is skipped)
 * - Sync results validated against `options.resultSchema` and collected into `results`
 * - Async fire-and-forget via a returned {@link AsyncOutput} -- the handler's
 *   `work` promise is pushed to `pending` without being awaited; the manager is
 *   responsible for draining/timing out that work
 * - Per-hook mutation piping (driven by {@link HOOK_BEHAVIOR})
 * - Short-circuit on block/reject fields (non-empty string or `true`)
 * - Cooperative abort via `context.signal`: the chain checks
 *   `signal.aborted` between handlers and bails out when set so
 *   `abortInflight()` has a deterministic effect on the chain itself (not just
 *   on handlers that happen to consult the signal). For hooks with a block
 *   field, bailing out before every handler ran reports `blocked: true`.
 * - Fail closed for blocking hooks: for a hook with a block field
 *   (PreToolUse, UserPromptSubmit), a throwing handler, matcher or filter,
 *   or a handler result that fails `options.resultSchema`, stops the chain
 *   with `blocked: true` and a `blockReason` instead of being logged and
 *   skipped, because the failing handler may be the guard that would have
 *   blocked. Other hooks keep log-and-continue. Strict mode
 *   (`throwOnHandlerError`) still re-throws.
 *
 * Payload isolation: the initial payload is shallow-cloned before entering the
 * chain so mutation piping (via {@link HOOK_BEHAVIOR}) doesn't mutate the
 * caller's payload at the top level. This is a top-level-only guarantee:
 * handlers that directly mutate a nested object (e.g.
 * `payload.toolInput.foo = 'bar'`) still reach the caller's original nested
 * reference. Handlers MUST return mutations via the documented result fields
 * (e.g. `mutatedInput`) rather than mutating nested payload fields in place.
 */
export async function executeHandlerChain<P, R>(
  entries: ReadonlyArray<HookEntry<P, R>>,
  initialPayload: P,
  context: LifecycleHookContext,
  options: ExecuteChainOptions,
): Promise<EmitResult<R, P>> {
  const results: R[] = [];
  const pending: Promise<void>[] = [];
  // Only clone when the payload is a plain mutable object. Spreading a
  // primitive (e.g. a custom hook's `z.number()` payload) would silently
  // produce `{}`; spreading an array reindexes it into an object. For those
  // cases we pass the value through untouched so handlers see the original
  // typed-`P` value. For plain objects we still clone so the chain can apply
  // mutation piping without mutating the caller's payload at the top level.
  // Nested fields are shared with the caller; see the function-level docstring
  // for the invariant handlers are expected to respect.
  let currentPayload: P = isPlainMutableObject(initialPayload)
    ? ({
        ...initialPayload,
      } as P)
    : initialPayload;
  let blocked = false;
  let blockReason: string | undefined;
  let mutated = false;

  // Per-hook mutation/block behavior. Hooks absent from the table (all
  // observation-only hooks and every custom hook) collect results without
  // altering the payload or short-circuiting.
  const behavior = (HOOK_BEHAVIOR as Partial<Record<string, HookBehavior>>)[options.hookName];
  const failsClosed = behavior?.blockField !== undefined;

  for (let i = 0; i < entries.length; i++) {
    // Cooperative abort: bail out of the chain when abortInflight() has fired.
    // Checked before each handler so synchronous chains stop promptly instead
    // of running to completion with only advisory notice to each handler.
    if (context.signal.aborted) {
      // A hook that can block (PreToolUse, UserPromptSubmit) fails closed:
      // the handlers left unrun may include the guard that would have
      // blocked, so an aborted chain must not read as an approval.
      if (failsClosed) {
        blocked = true;
        blockReason = `Blocked: ${options.hookName} hook chain was aborted before every handler ran`;
      }
      break;
    }

    const entry = entries[i];
    if (!entry) {
      continue;
    }

    const outcome = await runEntry<P, R>(entry, currentPayload, context, i, options, failsClosed);
    if (outcome.kind === 'failed') {
      blocked = true;
      blockReason = outcome.reason;
      break;
    }
    if (outcome.kind === 'async') {
      // Fire-and-forget: track the (optional) work promise for drain/timeout.
      if (outcome.trackedWork !== undefined) {
        pending.push(outcome.trackedWork);
      }
      continue;
    }
    if (outcome.kind === 'skip') {
      // Matcher/filter rejected the entry, void return, or a failure of a
      // non-blocking hook in non-strict mode.
      continue;
    }

    const result = outcome.result;
    results.push(result);

    // Apply mutation piping -- only hooks with declared mutations participate.
    const applied = applyMutations(currentPayload, result, behavior?.mutations);
    if (applied !== currentPayload) {
      currentPayload = applied;
      mutated = true;
    }

    // Short-circuit on the hook's declared block field.
    if (behavior?.blockField && isBlockTriggered(result, behavior.blockField)) {
      blocked = true;
      break;
    }
  }

  return {
    results,
    pending,
    finalPayload: currentPayload,
    blocked,
    ...(blockReason !== undefined && {
      blockReason,
    }),
    mutated,
  };
}

/**
 * Evaluate an entry's matcher and filter under the chain's error policy.
 *
 * Matchers fail closed: if a matcher is registered and no toolName is
 * available for this emit, the handler is skipped rather than invoked
 * globally. A throwing matcher function or filter is re-thrown in strict
 * mode; otherwise it is logged and treated as a skip, or as `fail` for a
 * blocking hook so the chain fails closed.
 */
function evaluateEntryGate<P, R>(
  entry: HookEntry<P, R>,
  payload: P,
  index: number,
  options: ExecuteChainOptions,
  failsClosed: boolean,
): 'run' | 'skip' | 'fail' {
  try {
    // Matcher first; the filter must not run when the matcher already
    // rejected the entry (filters can be effectful or expensive).
    const matcherPasses =
      entry.matcher === undefined ||
      (options.toolName !== undefined && matchesTool(entry.matcher, options.toolName));
    if (!matcherPasses) {
      return 'skip';
    }
    return !entry.filter || Boolean(entry.filter(payload)) ? 'run' : 'skip';
  } catch (error) {
    if (options.throwOnHandlerError) {
      throw error;
    }
    console.warn(
      `[HooksManager] Matcher/filter for handler ${index} of hook "${options.hookName}" threw${failsClosed ? '; failing closed' : ''}:`,
      error,
    );
    return failsClosed ? 'fail' : 'skip';
  }
}

type EntryOutcome<R> =
  | HandlerReturnOutcome<R>
  | {
      kind: 'failed';
      reason: string;
    };

/**
 * Evaluate an entry's matcher/filter and, when it passes, run its handler.
 * Matcher and filter checks run under the same error policy as handlers:
 * in non-strict mode a throwing user-supplied matcher function or filter is
 * logged and the entry skipped (or, for blocking hooks, reported as `failed`
 * so the chain fails closed), instead of crashing the whole chain.
 */
async function runEntry<P, R>(
  entry: HookEntry<P, R>,
  payload: P,
  context: LifecycleHookContext,
  index: number,
  options: ExecuteChainOptions,
  failsClosed: boolean,
): Promise<EntryOutcome<R>> {
  const gate = evaluateEntryGate(entry, payload, index, options, failsClosed);
  if (gate === 'skip') {
    return {
      kind: 'skip',
    };
  }
  if (gate === 'fail') {
    return {
      kind: 'failed',
      reason: `Blocked: ${options.hookName} hook matcher/filter for handler ${index} threw`,
    };
  }
  return runHandler<P, R>(entry, payload, context, index, options, failsClosed);
}

/**
 * Run one handler and classify its return value under the chain's error
 * policy. A throw or an invalid result is re-thrown in strict mode; otherwise
 * it is logged and reported as `failed` for blocking hooks (so the chain
 * fails closed) or `skip` for every other hook.
 */
async function runHandler<P, R>(
  entry: HookEntry<P, R>,
  payload: P,
  context: LifecycleHookContext,
  index: number,
  options: ExecuteChainOptions,
  failsClosed: boolean,
): Promise<EntryOutcome<R>> {
  try {
    const returnValue = await entry.handler(payload, context);
    return classifyHandlerReturn<R>(returnValue, index, {
      ...options,
      throwOnHandlerError: options.throwOnHandlerError || failsClosed,
    });
  } catch (error) {
    if (options.throwOnHandlerError) {
      throw error;
    }
    console.warn(
      `[HooksManager] Handler ${index} for hook "${options.hookName}" failed${failsClosed ? '; failing closed' : ''}:`,
      error,
    );
    return failsClosed
      ? {
          kind: 'failed',
          reason: `Blocked: ${options.hookName} hook handler ${index} failed`,
        }
      : {
          kind: 'skip',
        };
  }
}

type HandlerReturnOutcome<R> =
  | {
      kind: 'async';
      trackedWork: Promise<void> | undefined;
    }
  | {
      kind: 'skip';
    }
  | {
      kind: 'result';
      result: R;
    };

/**
 * Classify a handler's return value into one of three outcomes:
 *
 * - `async`: an {@link AsyncOutput} fire-and-forget signal (with the tracked
 *   work promise, if any)
 * - `skip`: void/undefined/null (side-effect only), or a result that failed
 *   schema validation in non-strict mode
 * - `result`: a validated result. When a result schema is supplied, the
 *   parsed output is returned -- which may differ from the input for schemas
 *   with .transform() / .default() / .catch() / .coerce -- so downstream
 *   callers see transformed values. Validation failure in strict mode throws.
 */
function classifyHandlerReturn<R>(
  returnValue: unknown,
  index: number,
  options: ExecuteChainOptions,
): HandlerReturnOutcome<R> {
  if (isAsyncOutput(returnValue)) {
    return {
      kind: 'async',
      trackedWork: trackAsyncWork(returnValue, options.hookName, options.onAsyncTimeout),
    };
  }
  if (returnValue === undefined || returnValue === null) {
    return {
      kind: 'skip',
    };
  }
  if (!options.resultSchema) {
    return {
      kind: 'result',
      result: returnValue as R,
    };
  }
  const validation = safeParse(options.resultSchema, returnValue);
  if (!validation.success) {
    const err = new Error(
      `[HooksManager] Handler ${index} for hook "${options.hookName}" returned an invalid result: ${validation.error.message}`,
    );
    if (options.throwOnHandlerError) {
      throw err;
    }
    console.warn(err.message);
    return {
      kind: 'skip',
    };
  }
  return {
    kind: 'result',
    result: validation.data as R,
  };
}

/**
 * Given an {@link AsyncOutput} signal, return a Promise<void> that resolves
 * when the handler's detached `work` settles OR the timeout fires -- whichever
 * is first. Returns `undefined` if there is no work to track.
 *
 * On timeout, `onTimeout` is invoked (the manager uses it to abort the emit's
 * signal) and the tracking promise resolves so `drain()` stops waiting. The
 * detached `work` itself cannot be forcibly cancelled -- handlers must observe
 * `context.signal` to actually stop; the timeout only bounds how long the
 * manager waits and signals cancellation cooperatively.
 *
 * Rejections of the detached `work` promise are logged as warnings. Note:
 * `throwOnHandlerError` governs synchronous handler failures only -- detached
 * fire-and-forget work never re-throws here, it just surfaces via the warning.
 */
function trackAsyncWork(
  output: AsyncOutput,
  hookName: string,
  onTimeout?: (hookName: string) => void,
): Promise<void> | undefined {
  if (output.work === undefined) {
    return undefined;
  }
  const timeout = output.asyncTimeout ?? DEFAULT_ASYNC_TIMEOUT;

  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeoutId);
      resolve();
    };

    const timeoutId = setTimeout(() => {
      if (!settled) {
        console.warn(
          `[HooksManager] Async work for hook "${hookName}" exceeded its ${timeout}ms timeout; abandoning wait.`,
        );
        onTimeout?.(hookName);
      }
      finish();
    }, timeout);
    // In Node.js, Timeout objects expose `.unref()` to remove the reference
    // the timer holds on the event loop. Without this, a leaked hook whose
    // `work` never settles keeps the process alive for the full
    // DEFAULT_ASYNC_TIMEOUT window after the main workload has finished.
    // Guarded for browsers / other environments that return a plain number
    // from setTimeout and don't expose the method.
    if (isUnrefable(timeoutId)) {
      timeoutId.unref();
    }

    output.work?.then(finish, (error: unknown) => {
      console.warn(`[HooksManager] Async work for hook "${hookName}" rejected:`, error);
      finish();
    });
  });
}

/**
 * Typeguard for the Node.js Timeout object that carries a `.unref()` method.
 * Browsers and other environments return a number from setTimeout, which has
 * no such method.
 */
function isUnrefable(handle: unknown): handle is {
  unref: () => void;
} {
  if (typeof handle !== 'object' || handle === null || !('unref' in handle)) {
    return false;
  }
  const candidate: {
    unref: unknown;
  } = handle;
  return typeof candidate.unref === 'function';
}

/**
 * Apply mutation fields from a result onto the current payload.
 */
function applyMutations<P, R>(
  payload: P,
  result: R,
  mutationMap: Record<string, string> | undefined,
): P {
  if (mutationMap === undefined || typeof result !== 'object' || result === null) {
    return payload;
  }

  let mutated = payload;
  for (const [resultField, payloadField] of Object.entries(mutationMap)) {
    if (resultField in result) {
      const value = (result as Record<string, unknown>)[resultField];
      if (value !== undefined) {
        mutated = {
          ...mutated,
          [payloadField]: value,
        };
      }
    }
  }
  return mutated;
}

/**
 * Check if a result triggers a short-circuit block.
 *
 * A block fires when the field is `=== true` or a non-empty string. Empty
 * strings are treated as "no block reason supplied" -- they do NOT trigger a
 * short-circuit, which keeps emit consistent with callers that look up the
 * first block reason with a truthy check.
 */
function isBlockTriggered<R>(result: R, blockField: string): boolean {
  if (typeof result !== 'object' || result === null) {
    return false;
  }
  const value = (result as Record<string, unknown>)[blockField];
  if (value === true) {
    return true;
  }
  return typeof value === 'string' && value.length > 0;
}
