import type { Client, Progress } from '@modelcontextprotocol/client';
import * as z from 'zod';
import { markMcp, tool } from '../lib/tool.js';
import type { McpBranded, McpToolAnnotations, ToolLoopKey } from '../lib/tool-types.js';
import type { RawCallToolResult } from './result-mapper.js';
import { mapCallToolResult } from './result-mapper.js';
import { isJsonSchemaObject } from './schema/json-schema-guards.js';
import type { UnconvertibleSchemaMode } from './schema/json-schema-to-zod.js';
import { convertMcpInputSchema } from './schema/json-schema-to-zod.js';
import { copyToolAnnotations } from './tool-annotations.js';

/** A discovered MCP tool definition (the fields we consume). */
export interface McpToolDef {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  /** The server's behaviour hints for the tool, as reported by `tools/list`. */
  annotations?: McpToolAnnotations;
  /**
   * Doom-loop identity advertised by the server via
   * `_meta['openrouter/loopKey']` on the tool definition: a field-name
   * array (the declarative subset of arguments that identifies a call) or
   * `false` (the tool is exempt — repetition is its job, e.g. polling).
   * Data, not code — survives cache snapshots. A client-side `loopKeys`
   * entry in {@link WrapToolOptions} takes precedence.
   */
  loopKey?: readonly string[] | false;
}

export interface WrapToolOptions {
  client: Client;
  namePrefix?: string;
  schemaMode?: UnconvertibleSchemaMode;
  emitProgress?: boolean;
  signal?: AbortSignal;
  /**
   * Per-tool doom-loop identities, keyed by the tool's UNPREFIXED MCP name.
   * Any `ToolLoopKey` form (function | field list | `false`). Takes
   * precedence over a server-advertised `loopKey` on the definition.
   */
  loopKeys?: Readonly<Record<string, ToolLoopKey<Record<string, unknown>>>>;
}

/** Event yielded by a progress-emitting generator tool. */
const progressEventSchema = z.object({
  type: z.literal('progress'),
  progress: z.number(),
  total: z.optional(z.number()),
  message: z.optional(z.string()),
});

function callToolResultIsRaw(value: unknown): value is RawCallToolResult {
  return isJsonSchemaObject(value);
}

interface InvokeToolArgs {
  options: WrapToolOptions;
  mcpName: string;
  args: Record<string, unknown>;
  signal?: AbortSignal | undefined;
  onprogress?: (progress: Progress) => void;
}

function composeToolSignal(
  wrapperSignal: AbortSignal | undefined,
  executionSignal: AbortSignal | undefined,
): AbortSignal | undefined {
  if (wrapperSignal !== undefined && executionSignal !== undefined) {
    return wrapperSignal === executionSignal
      ? wrapperSignal
      : AbortSignal.any([
          wrapperSignal,
          executionSignal,
        ]);
  }
  return executionSignal ?? wrapperSignal;
}

async function invokeTool(invokeArgs: InvokeToolArgs): Promise<unknown> {
  const { options, mcpName, args, signal: executionSignal, onprogress } = invokeArgs;
  const signal = composeToolSignal(options.signal, executionSignal);
  // SDK v2 signature is `callTool(params, options)` — v1's middle result-schema
  // argument is gone. Passing three args here would silently drop `signal` and
  // `onprogress` into an unread slot, killing cancellation and progress.
  const result = await options.client.callTool(
    {
      name: mcpName,
      arguments: args,
    },
    {
      ...(signal !== undefined && {
        signal,
      }),
      ...(onprogress !== undefined && {
        onprogress,
      }),
    },
  );
  if (!callToolResultIsRaw(result)) {
    return '';
  }
  return mapCallToolResult(mcpName, result);
}

/** What `markMcp` attaches to the wrapped tool; the same for every tool kind. */
function markOptionsFor(
  def: McpToolDef,
  options: WrapToolOptions,
): NonNullable<Parameters<typeof markMcp>[1]> {
  // Client-side config wins over the server-advertised declaration.
  const loopKey =
    options.loopKeys !== undefined && Object.hasOwn(options.loopKeys, def.name)
      ? options.loopKeys[def.name]
      : def.loopKey;
  return {
    ...(loopKey !== undefined && {
      loopKey,
    }),
    ...(def.annotations !== undefined && {
      annotations: copyToolAnnotations(def.annotations),
    }),
    // A non-object root is not a usable tool schema; the Zod conversion
    // degrades it to an object, so that one is serialized instead.
    ...(def.inputSchema['type'] === 'object' && {
      wireInputSchema: def.inputSchema,
    }),
  };
}

/**
 * Wrap one discovered MCP tool as an `@openrouter/agent` tool. Emits a
 * generator tool (streaming progress events) when `emitProgress` is on,
 * otherwise a regular tool. The input schema (and output schema, when declared)
 * are converted to Zod to validate the call; the model is sent the server's
 * own input schema, not one regenerated from Zod. The abort signal, if
 * supplied, is threaded into the underlying `callTool`.
 */
export function wrapMcpTool(def: McpToolDef, options: WrapToolOptions): McpBranded {
  const name = `${options.namePrefix ?? ''}${def.name}`;
  const inputSchema = convertMcpInputSchema(def.inputSchema, options.schemaMode);
  const outputSchema =
    def.outputSchema !== undefined
      ? convertMcpInputSchema(def.outputSchema, options.schemaMode)
      : undefined;
  const markOptions = markOptionsFor(def, options);

  if (options.emitProgress === true) {
    return markMcp(
      tool({
        name,
        ...(def.description !== undefined && {
          description: def.description,
        }),
        inputSchema,
        eventSchema: progressEventSchema,
        outputSchema: outputSchema ?? z.unknown(),
        execute: async function* (args: Record<string, unknown>, ctx) {
          const queue: Array<z.infer<typeof progressEventSchema>> = [];
          let notify: (() => void) | undefined;
          const onprogress = (p: Progress): void => {
            queue.push({
              type: 'progress',
              progress: p.progress,
              ...(p.total !== undefined && {
                total: p.total,
              }),
              ...(typeof p.message === 'string' && {
                message: p.message,
              }),
            });
            notify?.();
          };

          const resultPromise = invokeTool({
            options,
            mcpName: def.name,
            args,
            signal: ctx?.signal,
            onprogress,
          });
          let done = false;
          const finalize = resultPromise.finally(() => {
            done = true;
            notify?.();
          });

          while (!done || queue.length > 0) {
            while (queue.length > 0) {
              const event = queue.shift();
              if (event !== undefined) {
                yield event;
              }
            }
            if (done) {
              break;
            }
            await new Promise<void>((resolve) => {
              notify = resolve;
            });
            notify = undefined;
          }

          return await finalize;
        },
      }),
      markOptions,
    );
  }

  return markMcp(
    tool({
      name,
      ...(def.description !== undefined && {
        description: def.description,
      }),
      inputSchema,
      ...(outputSchema !== undefined && {
        outputSchema,
      }),
      execute: (args: Record<string, unknown>, ctx) =>
        invokeTool({
          options,
          mcpName: def.name,
          args,
          signal: ctx?.signal,
        }),
    }),
    markOptions,
  );
}
