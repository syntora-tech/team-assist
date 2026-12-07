import Anthropic from '@anthropic-ai/sdk';

/**
 * Тонка обгортка над SDK: у тестах її підмінюють моком,
 * тож справжній Claude API тести не викликають.
 */
export interface LlmClient {
  createMessage(
    params: Anthropic.MessageCreateParamsNonStreaming,
    options: { signal: AbortSignal; timeout: number },
  ): Promise<Anthropic.Message>;
}

export const LLM_CLIENT = Symbol('LLM_CLIENT');

export function createAnthropicClient(apiKey: string): LlmClient {
  // Повтори робить LlmService сам, щоб правило 429/529/5xx було в одному місці.
  const sdk = new Anthropic({ apiKey, maxRetries: 0 });
  return {
    createMessage: (params, options) => sdk.messages.create(params, options),
  };
}
