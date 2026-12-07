import type { LlmPurpose } from './llm.types';

/** Рядок `llm_calls`. Тексту промптів і відповідей тут немає за дизайном. */
export interface LlmCallRecord {
  purpose: LlmPurpose;
  model: string;
  /** Некешовані вхідні токени разом із записом у кеш. */
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  latencyMs: number;
  /** Код помилки на кшталт `timeout` або `api_529`, без тексту відповіді. */
  error: string | null;
}

export interface LlmCallsRepository {
  record(call: LlmCallRecord): Promise<void>;
  /** Сума вхідних токенів (`input_tokens + cache_read_tokens`) від `since`. */
  sumInputTokensSince(since: Date): Promise<number>;
}

export const LLM_CALLS_REPOSITORY = Symbol('LLM_CALLS_REPOSITORY');
