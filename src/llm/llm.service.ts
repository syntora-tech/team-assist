import Anthropic from '@anthropic-ai/sdk';
import { Inject, Injectable } from '@nestjs/common';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { z } from 'zod';

import type { Env } from '../config/env';
import { ENV } from '../config/env.module';
import { LLM_ALERTS, type LlmAlerts } from './llm-alerts';
import { LLM_CALLS_REPOSITORY, type LlmCallsRepository } from './llm-calls.repository';
import { LLM_CLIENT, type LlmClient } from './llm-client';
import type { LlmPurpose, LlmTextCall, LlmTool, LlmToolCall } from './llm.types';

export const LLM_TIMEOUT_MS = 20_000;
export const LLM_MAX_RETRIES = 2;
const RETRY_BASE_DELAY_MS = 500;
const RETRY_MAX_DELAY_MS = 5_000;
const DEFAULT_MAX_TOKENS = 1_024;

const FAST_PURPOSES: ReadonlySet<LlmPurpose> = new Set([
  'classify',
  'parse_reminder',
  'commitment',
]);

class LlmTimeoutError extends Error {
  override name = 'LlmTimeoutError';
}

interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
}

const ZERO_USAGE: Usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 };

interface BudgetState {
  /** UTC-дата `YYYY-MM-DD`, до якої належить лічильник. */
  day: string;
  used: Promise<number>;
  alerted: boolean;
}

/**
 * Єдиний вихід до Claude API. Ніколи не кидає: будь-яка невдача – `null`
 * і рядок у `llm_calls` з кодом помилки. Текст промптів і відповідей не логується.
 */
@Injectable()
export class LlmService {
  private budget: BudgetState | null = null;

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(LLM_CLIENT) private readonly client: LlmClient,
    @Inject(LLM_CALLS_REPOSITORY) private readonly calls: LlmCallsRepository,
    @Inject(LLM_ALERTS) private readonly alerts: LlmAlerts,
    @InjectPinoLogger(LlmService.name) private readonly logger: PinoLogger,
  ) {}

  modelFor(purpose: LlmPurpose): string {
    return FAST_PURPOSES.has(purpose) ? this.env.LLM_MODEL_FAST : this.env.LLM_MODEL_SMART;
  }

  call<T>(params: LlmToolCall<T>): Promise<T | null>;
  call(params: LlmTextCall): Promise<string | null>;
  async call<T>(params: LlmToolCall<T> | LlmTextCall): Promise<T | string | null> {
    const { purpose } = params;
    const model = this.modelFor(purpose);

    if (!(await this.withinBudget())) {
      this.logger.warn({ purpose }, 'llm call skipped: daily budget exhausted');
      return null;
    }

    const request = this.buildRequest(model, params);
    const startedAt = Date.now();
    let usage = ZERO_USAGE;
    let error: string | null = null;
    let result: T | string | null = null;

    try {
      const message = await this.sendWithRetries(request);
      usage = readUsage(message.usage);
      const parsed = params.tool ? parseToolInput(message, params.tool) : parseText(message);
      if (parsed.ok) {
        result = parsed.value;
      } else {
        error = parsed.error;
      }
    } catch (caught) {
      error = errorCode(caught);
    }

    const latencyMs = Date.now() - startedAt;
    if (error !== null) {
      this.logger.warn({ purpose, model, error, latencyMs }, 'llm call failed');
    }
    await this.record({ purpose, model, ...usage, latencyMs, error });
    return result;
  }

  private buildRequest(
    model: string,
    params: LlmToolCall<unknown> | LlmTextCall,
  ): Anthropic.MessageCreateParamsNonStreaming {
    const request: Anthropic.MessageCreateParamsNonStreaming = {
      model,
      max_tokens: params.maxTokens ?? DEFAULT_MAX_TOKENS,
      system: [{ type: 'text', text: params.system, cache_control: { type: 'ephemeral' } }],
      messages: params.messages,
    };
    if (params.tool) {
      request.tools = [toAnthropicTool(params.tool)];
      request.tool_choice = { type: 'tool', name: params.tool.name };
    }
    return request;
  }

  private async sendWithRetries(
    request: Anthropic.MessageCreateParamsNonStreaming,
  ): Promise<Anthropic.Message> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.sendOnce(request);
      } catch (caught) {
        if (attempt >= LLM_MAX_RETRIES || !isRetryable(caught)) {
          throw caught;
        }
        await sleep(retryDelayMs(caught, attempt));
      }
    }
  }

  private async sendOnce(
    request: Anthropic.MessageCreateParamsNonStreaming,
  ): Promise<Anthropic.Message> {
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new LlmTimeoutError());
      }, LLM_TIMEOUT_MS);
    });
    try {
      return await Promise.race([
        this.client.createMessage(request, {
          signal: controller.signal,
          timeout: LLM_TIMEOUT_MS,
        }),
        timeout,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Лічильник на поточну UTC-добу. Перший виклик доби підтягує суму з `llm_calls`. */
  private budgetForToday(): BudgetState {
    const now = new Date();
    const day = now.toISOString().slice(0, 10);
    if (this.budget?.day !== day) {
      const since = new Date(`${day}T00:00:00.000Z`);
      const state: BudgetState = { day, used: Promise.resolve(0), alerted: false };
      state.used = this.calls.sumInputTokensSince(since).catch((caught: unknown) => {
        // Невдале завантаження не кешуємо: наступний виклик спробує знову.
        this.logger.warn({ error: errorCode(caught) }, 'llm budget load failed');
        if (this.budget === state) {
          this.budget = null;
        }
        return 0;
      });
      this.budget = state;
    }
    return this.budget;
  }

  private async withinBudget(): Promise<boolean> {
    const state = this.budgetForToday();
    const used = await state.used;
    if (used < this.env.LLM_DAILY_TOKEN_BUDGET) {
      return true;
    }
    if (!state.alerted) {
      state.alerted = true;
      const resumesAt = new Date(`${state.day}T00:00:00.000Z`);
      resumesAt.setUTCDate(resumesAt.getUTCDate() + 1);
      await this.alerts
        .budgetExceeded({ budget: this.env.LLM_DAILY_TOKEN_BUDGET, used, resumesAt })
        .catch((caught: unknown) => {
          this.logger.warn({ error: errorCode(caught) }, 'llm budget alert failed');
        });
    }
    return false;
  }

  private async record(row: Parameters<LlmCallsRepository['record']>[0]): Promise<void> {
    const state = this.budgetForToday();
    const spent = row.inputTokens + row.cacheReadTokens;
    state.used = state.used.then((used) => used + spent);
    try {
      await this.calls.record(row);
    } catch (caught) {
      this.logger.warn(
        { purpose: row.purpose, error: errorCode(caught) },
        'llm_calls write failed',
      );
    }
  }
}

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

function parseToolInput<T>(message: Anthropic.Message, tool: LlmTool<T>): Parsed<T> {
  const block = message.content.find(
    (item): item is Anthropic.ToolUseBlock => item.type === 'tool_use' && item.name === tool.name,
  );
  if (!block) {
    return { ok: false, error: message.stop_reason === 'refusal' ? 'refusal' : 'no_tool_use' };
  }
  const parsed = tool.schema.safeParse(block.input);
  // Деталі zod-помилки не пишемо: у них можуть бути шматки тексту з відповіді.
  return parsed.success
    ? { ok: true, value: parsed.data }
    : { ok: false, error: 'invalid_tool_input' };
}

function parseText(message: Anthropic.Message): Parsed<string> {
  if (message.stop_reason === 'refusal' || message.stop_reason === 'max_tokens') {
    return { ok: false, error: message.stop_reason };
  }
  const text = message.content
    .filter((item): item is Anthropic.TextBlock => item.type === 'text')
    .map((item) => item.text)
    .join('');
  return text === '' ? { ok: false, error: 'empty_response' } : { ok: true, value: text };
}

function toAnthropicTool(tool: LlmTool<unknown>): Anthropic.Tool {
  const schema: Record<string, unknown> = { ...z.toJSONSchema(tool.schema, { io: 'input' }) };
  // Claude API не потребує поля $schema у input_schema.
  delete schema.$schema;
  return {
    name: tool.name,
    description: tool.description,
    input_schema: { ...schema, type: 'object' },
  };
}

function readUsage(usage: Anthropic.Usage): Usage {
  return {
    // Запис у кеш – теж вхідні токени, тож рахуємо їх разом із некешованими.
    inputTokens: usage.input_tokens + (usage.cache_creation_input_tokens ?? 0),
    outputTokens: usage.output_tokens,
    cacheReadTokens: usage.cache_read_input_tokens ?? 0,
  };
}

function isRetryable(error: unknown): boolean {
  if (!(error instanceof Anthropic.APIError) || error.status === undefined) {
    return false;
  }
  return error.status === 429 || error.status >= 500;
}

function retryDelayMs(error: unknown, attempt: number): number {
  const backoff = RETRY_BASE_DELAY_MS * 2 ** attempt;
  const headers =
    error instanceof Anthropic.APIError
      ? (error.headers as { get(name: string): string | null } | undefined)
      : undefined;
  const header = headers?.get('retry-after');
  const retryAfterMs = header ? Number(header) * 1_000 : 0;
  return Math.min(
    Math.max(backoff, Number.isFinite(retryAfterMs) ? retryAfterMs : 0),
    RETRY_MAX_DELAY_MS,
  );
}

function errorCode(error: unknown): string {
  if (error instanceof LlmTimeoutError || error instanceof Anthropic.APIConnectionTimeoutError) {
    return 'timeout';
  }
  if (error instanceof Anthropic.APIError) {
    return error.status === undefined ? 'api_connection' : `api_${error.status}`;
  }
  return error instanceof Error ? error.name : 'unknown';
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
