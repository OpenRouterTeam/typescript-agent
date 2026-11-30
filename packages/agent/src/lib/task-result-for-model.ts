import * as z4 from 'zod/v4';
import type { Tool } from './tool-types.js';
import { isAutoResolvableTool } from './tool-types.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function describeNonRecord(value: unknown): string {
  if (value === null) {
    return 'null';
  }
  if (Array.isArray(value)) {
    return 'array';
  }
  return typeof value;
}

/** Outcome of mapping a completed async task's result for the model. */
export type TaskResultForModel =
  | {
      ok: true;
      result: unknown;
    }
  | {
      ok: false;
      error: string;
    };

/**
 * Map a completed async task's result through the tool's `toModelOutput`
 * before it is embedded in a `tool_task_result` envelope, so async
 * deliveries hide the same fields as in-round results. The mapper gets the
 * schema-parsed input (raw arguments when parsing fails). A mapper that
 * throws or returns an unknown type yields `ok: false` so the caller
 * delivers the task as failed instead of sending the raw result.
 */
export async function mapTaskResultForModel(
  tool: Tool | undefined,
  task: {
    name: string;
    input: unknown;
    result: unknown;
  },
): Promise<TaskResultForModel> {
  if (!tool || !isAutoResolvableTool(tool) || !tool.function.toModelOutput) {
    return {
      ok: true,
      result: task.result,
    };
  }
  try {
    const parsed = z4.safeParse(tool.function.inputSchema, task.input);
    const input: unknown = parsed.success ? parsed.data : task.input;
    if (!isRecord(input)) {
      throw new Error(
        `toolCall.arguments for "${task.name}" must be an object after Zod validation, got ${describeNonRecord(input)}`,
      );
    }
    const mapped: {
      type: string;
      value?: unknown;
    } = await tool.function.toModelOutput({
      output: task.result,
      input,
    });
    if (mapped.type !== 'content' && mapped.type !== 'json') {
      throw new Error(`toModelOutput for "${task.name}" must return type 'content' or 'json'`);
    }
    return {
      ok: true,
      result: mapped.value ?? null,
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
