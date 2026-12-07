import type Anthropic from '@anthropic-ai/sdk';
import type { z } from 'zod';

/** Мета виклику визначає модель і потрапляє в `llm_calls.purpose`. */
export const LLM_PURPOSES = ['classify', 'parse_reminder', 'commitment', 'ask', 'draft'] as const;
export type LlmPurpose = (typeof LLM_PURPOSES)[number];

/**
 * Цілі з tool. Лише для швидкої моделі: Sonnet 5.5 відхиляє forced `tool_choice`,
 * а `ask` і `draft` повертають текст.
 */
export type LlmToolPurpose = 'classify' | 'parse_reminder' | 'commitment';

/** Tool зі zod-схемою: з неї будується `input_schema`, нею ж валідується відповідь. */
export interface LlmTool<T> {
  name: string;
  description: string;
  schema: z.ZodType<T>;
}

interface LlmCallBase {
  purpose: LlmPurpose;
  /** Системний промпт. Позначається `cache_control`, тож стабільна частина – тут. */
  system: string;
  messages: Anthropic.MessageParam[];
  maxTokens?: number;
}

export interface LlmToolCall<T> extends LlmCallBase {
  purpose: LlmToolPurpose;
  tool: LlmTool<T>;
}

export type LlmTextCall = LlmCallBase & { tool?: undefined };
