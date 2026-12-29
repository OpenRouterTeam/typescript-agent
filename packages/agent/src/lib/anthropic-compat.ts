import type * as models from '@openrouter/sdk/models';
import {
  EasyInputMessageRoleAssistant,
  EasyInputMessageRoleUser,
} from '@openrouter/sdk/models/easyinputmessage';
import type {
  ClaudeImageBlockParam,
  ClaudeMessageParam,
  ClaudeTextBlockParam,
  ClaudeToolResultBlockParam,
  ClaudeToolUseBlockParam,
} from '../api-shape-helpers/claude-message.js';
import type { NewAssistantMessageItem, NewUserMessageItem } from './item-types.js';
import { convertToClaudeMessage } from './stream-transformers.js';

/** An OpenResponses input item emitted by {@link fromClaudeMessages}. */
export type ClaudeMessageInputItem =
  | NewUserMessageItem
  | NewAssistantMessageItem
  | models.FunctionCallOutputItem
  | models.OutputFunctionCallItem
  | models.OutputImageGenerationCallItem;

/**
 * Creates a properly typed message item with string or structured content.
 *
 * The `role` is narrowed to a single literal per branch so the result is
 * assignable to a concrete member of the `Item` union — TypeScript will not
 * distribute a union-typed `role` across the per-role members of `Item`.
 */
function createEasyInputMessage(
  role: 'user' | 'assistant',
  content: string | models.EasyInputMessageContentUnion1[],
): NewUserMessageItem | NewAssistantMessageItem {
  if (role === 'user') {
    return {
      role: EasyInputMessageRoleUser.User,
      content,
    };
  }
  return {
    role: EasyInputMessageRoleAssistant.Assistant,
    content,
  };
}

/**
 * Creates a properly typed FunctionCallOutputItem
 */
function createFunctionCallOutput(callId: string, output: string): models.FunctionCallOutputItem {
  return {
    type: 'function_call_output' as const,
    callId,
    output,
  };
}

/**
 * Convert Anthropic Claude-style messages to OpenResponses input format.
 *
 * This function transforms ClaudeMessageParam[] (Anthropic SDK format) to
 * OpenResponsesInput format that can be passed directly to callModel().
 *
 * Note: Some Claude features are lost in conversion as OpenRouter doesn't support them:
 * - cache_control on content blocks
 * - is_error flag on tool_result blocks
 *
 * @example
 * ```typescript
 * import { fromClaudeMessages } from '@openrouter/sdk';
 *
 * const claudeMessages = [
 *   { role: "user", content: "Hello!" },
 *   { role: "assistant", content: "Hi there!" },
 * ];
 *
 * const response = openrouter.callModel({
 *   model: "anthropic/claude-3-sonnet",
 *   input: fromClaudeMessages(claudeMessages),
 * });
 * ```
 */
export function fromClaudeMessages(messages: ClaudeMessageParam[]): ClaudeMessageInputItem[] {
  const result: ClaudeMessageInputItem[] = [];

  for (const msg of messages) {
    const { role, content } = msg;

    if (typeof content === 'string') {
      result.push(createEasyInputMessage(role, content));
      continue;
    }

    // Separate content blocks into categories for clearer processing
    const textBlocks: ClaudeTextBlockParam[] = [];
    const imageBlocks: ClaudeImageBlockParam[] = [];
    const toolUseBlocks: ClaudeToolUseBlockParam[] = [];
    const toolResultBlocks: ClaudeToolResultBlockParam[] = [];

    for (const block of content) {
      switch (block.type) {
        case 'text':
          textBlocks.push(block);
          break;
        case 'image':
          imageBlocks.push(block);
          break;
        case 'tool_use':
          toolUseBlocks.push(block);
          break;
        case 'tool_result':
          toolResultBlocks.push(block);
          break;
        default: {
          // Exhaustiveness check - TypeScript will error if we don't handle all block types
          const exhaustiveCheck: never = block;
          throw new Error(`Unhandled content block type: ${JSON.stringify(exhaustiveCheck)}`);
        }
      }
    }

    // Process tool use blocks first (they go directly to result)
    for (const toolUseBlock of toolUseBlocks) {
      result.push({
        type: 'function_call',
        callId: toolUseBlock.id,
        name: toolUseBlock.name,
        arguments: JSON.stringify(toolUseBlock.input),
        id: toolUseBlock.id,
        status: 'completed',
      });
    }

    // Process tool result blocks
    for (const toolResultBlock of toolResultBlocks) {
      let toolOutput = '';

      if (typeof toolResultBlock.content === 'string') {
        toolOutput = toolResultBlock.content;
      } else if (Array.isArray(toolResultBlock.content)) {
        // Extract text and handle images separately
        const textParts: string[] = [];
        const imageParts: ClaudeImageBlockParam[] = [];

        for (const part of toolResultBlock.content) {
          if (part.type === 'text') {
            textParts.push(part.text);
          } else if (part.type === 'image') {
            imageParts.push(part);
          }
        }

        toolOutput = textParts.join('');

        // Map images to image_generation_call items
        imageParts.forEach((imagePart, i) => {
          let imageUrl: string;

          if (imagePart.source.type === 'url') {
            imageUrl = imagePart.source.url;
          } else if (imagePart.source.type === 'base64') {
            imageUrl = `data:${imagePart.source.media_type};base64,${imagePart.source.data}`;
          } else {
            const exhaustiveCheck: never = imagePart.source;
            throw new Error(`Unhandled image source type: ${exhaustiveCheck}`);
          }

          result.push({
            type: 'image_generation_call',
            id: `${toolResultBlock.tool_use_id}-image-${i}`,
            result: imageUrl,
            status: 'completed',
          });
        });
      }

      // Always emit a function_call_output so the tool_use_id remains paired
      // with its function_call even when the text portion is empty.
      result.push(createFunctionCallOutput(toolResultBlock.tool_use_id, toolOutput));
    }

    // Process text and image blocks (these become message content)
    if (textBlocks.length > 0 || imageBlocks.length > 0) {
      const contentItems: (models.InputText | models.InputImage)[] = [];

      // Add text blocks
      for (const textBlock of textBlocks) {
        contentItems.push({
          type: 'input_text',
          text: textBlock.text,
        });
      }

      // Add image blocks
      for (const imageBlock of imageBlocks) {
        let imageUrl: string;

        if (imageBlock.source.type === 'url') {
          imageUrl = imageBlock.source.url;
        } else if (imageBlock.source.type === 'base64') {
          imageUrl = `data:${imageBlock.source.media_type};base64,${imageBlock.source.data}`;
        } else {
          const exhaustiveCheck: never = imageBlock.source;
          throw new Error(`Unhandled image source type: ${exhaustiveCheck}`);
        }

        contentItems.push({
          type: 'input_image',
          detail: 'auto',
          imageUrl,
        });
      }

      // Determine output format based on content
      if (imageBlocks.length > 0) {
        // Use EasyInputMessage with structured content array for messages with images
        // (InputMessageItem doesn't support the assistant role)
        result.push(createEasyInputMessage(role, contentItems));
      } else {
        // Use simple string format for text-only messages
        const textContent = contentItems
          .filter((item): item is models.InputText => item.type === 'input_text')
          .map((item) => item.text)
          .join('');

        if (textContent.length > 0) {
          result.push(createEasyInputMessage(role, textContent));
        }
      }
    }
  }

  return result;
}

/**
 * Convert an OpenResponses response to Anthropic Claude message format.
 *
 * This function transforms OpenResponsesResult to ClaudeMessage
 * (Anthropic SDK format) for compatibility with code expecting Claude responses.
 *
 * @example
 * ```typescript
 * import { toClaudeMessage } from '@openrouter/sdk';
 *
 * const response = await openrouter.callModel({
 *   model: "anthropic/claude-3-sonnet",
 *   input: "Hello!",
 * });
 *
 * const openResponsesResult = await response.getResponse();
 * const claudeMessage = toClaudeMessage(openResponsesResult);
 * // claudeMessage is now compatible with Anthropic SDK types
 * ```
 */
export const toClaudeMessage = convertToClaudeMessage;
