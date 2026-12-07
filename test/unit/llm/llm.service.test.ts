import Anthropic from '@anthropic-ai/sdk';
import type { PinoLogger } from 'nestjs-pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { type Env, loadEnv } from '../../../src/config/env';
import type { LlmAlerts } from '../../../src/llm/llm-alerts';
import type { LlmCallRecord, LlmCallsRepository } from '../../../src/llm/llm-calls.repository';
import type { LlmClient } from '../../../src/llm/llm-client';
import { LLM_TIMEOUT_MS, LlmService } from '../../../src/llm/llm.service';
import type { LlmTool } from '../../../src/llm/llm.types';
import { validRawEnv } from '../../helpers/env';

const SECRET_TEXT = 'рейт 50$/год для NOVAX';

const classifyTool: LlmTool<{ topic_key: string; confidence: number }> = {
  name: 'classify_message',
  description: 'Класифікує повідомлення',
  schema: z.object({
    topic_key: z.enum(['sales', 'people']),
    confidence: z.number().min(0).max(1),
  }),
};

function message(
  content: Anthropic.ContentBlock[],
  usage: Partial<Anthropic.Usage> = {},
  stopReason: Anthropic.StopReason = 'tool_use',
): Anthropic.Message {
  return {
    id: 'msg_test',
    type: 'message',
    role: 'assistant',
    model: 'claude-haiku-5-5',
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: {
      input_tokens: 100,
      output_tokens: 20,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      ...usage,
    } as Anthropic.Usage,
  } as Anthropic.Message;
}

function toolUse(input: unknown): Anthropic.ContentBlock {
  return {
    type: 'tool_use',
    id: 'toolu_1',
    name: 'classify_message',
    input,
  } as Anthropic.ContentBlock;
}

function apiError(status: number): InstanceType<typeof Anthropic.APIError> {
  return Anthropic.APIError.generate(status, { type: 'error' }, 'error', new Headers());
}

interface Harness {
  service: LlmService;
  createMessage: ReturnType<typeof vi.fn<LlmClient['createMessage']>>;
  records: LlmCallRecord[];
  sumInputTokensSince: ReturnType<typeof vi.fn<LlmCallsRepository['sumInputTokensSince']>>;
  budgetExceeded: ReturnType<typeof vi.fn<LlmAlerts['budgetExceeded']>>;
  logger: { warn: ReturnType<typeof vi.fn> };
}

function setup(envOverrides: Record<string, string> = {}): Harness {
  const env: Env = loadEnv(validRawEnv(envOverrides));
  const createMessage = vi.fn<LlmClient['createMessage']>();
  const records: LlmCallRecord[] = [];
  const sumInputTokensSince = vi
    .fn<LlmCallsRepository['sumInputTokensSince']>()
    .mockResolvedValue(0);
  const calls: LlmCallsRepository = {
    record: (row) => {
      records.push(row);
      return Promise.resolve();
    },
    sumInputTokensSince,
  };
  const budgetExceeded = vi.fn<LlmAlerts['budgetExceeded']>().mockResolvedValue(undefined);
  const logger = { warn: vi.fn() };
  const service = new LlmService(
    env,
    { createMessage },
    calls,
    { budgetExceeded },
    logger as unknown as PinoLogger,
  );
  return { service, createMessage, records, sumInputTokensSince, budgetExceeded, logger };
}

const classifyCall = {
  purpose: 'classify' as const,
  system: 'Ти класифікуєш повідомлення за топіками.',
  messages: [{ role: 'user' as const, content: SECRET_TEXT }],
  tool: classifyTool,
};

describe('LlmService', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-01T10:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('успіх: tool_choice на tool, cache_control на system, валідний input і запис у llm_calls', async () => {
    const h = setup();
    h.createMessage.mockResolvedValue(
      message([toolUse({ topic_key: 'sales', confidence: 0.9 })], {
        input_tokens: 300,
        cache_creation_input_tokens: 50,
        cache_read_input_tokens: 1_000,
        output_tokens: 40,
      }),
    );

    const result = await h.service.call(classifyCall);

    expect(result).toEqual({ topic_key: 'sales', confidence: 0.9 });
    const [request, options] = h.createMessage.mock.calls[0] ?? [];
    expect(request).toMatchObject({
      model: 'claude-haiku-5-5',
      system: [{ type: 'text', cache_control: { type: 'ephemeral' } }],
      tool_choice: { type: 'tool', name: 'classify_message' },
      tools: [{ name: 'classify_message', input_schema: { type: 'object' } }],
    });
    expect(request?.tools?.[0]).toHaveProperty('input_schema.properties.topic_key.enum', [
      'sales',
      'people',
    ]);
    expect(options?.timeout).toBe(LLM_TIMEOUT_MS);
    expect(h.records).toEqual([
      {
        purpose: 'classify',
        model: 'claude-haiku-5-5',
        inputTokens: 350,
        outputTokens: 40,
        cacheReadTokens: 1_000,
        latencyMs: expect.any(Number) as number,
        error: null,
      },
    ]);
    expect(JSON.stringify(h.records)).not.toContain(SECRET_TEXT);
  });

  it('обирає модель за purpose і бере перевизначення з env', async () => {
    const h = setup({ LLM_MODEL_FAST: 'fast-model', LLM_MODEL_SMART: 'smart-model' });
    h.createMessage.mockResolvedValue(
      message([{ type: 'text', text: 'Відповідь', citations: null }], {}, 'end_turn'),
    );

    const text = await h.service.call({
      purpose: 'ask',
      system: 'system',
      messages: [{ role: 'user', content: 'питання' }],
    });

    expect(text).toBe('Відповідь');
    expect(h.createMessage.mock.calls[0]?.[0]).toMatchObject({ model: 'smart-model' });
    expect(h.createMessage.mock.calls[0]?.[0]).not.toHaveProperty('tool_choice');
    expect(h.service.modelFor('parse_reminder')).toBe('fast-model');
    expect(h.service.modelFor('draft')).toBe('smart-model');
  });

  it('дефолтні моделі: haiku для classify і parse_reminder, sonnet для ask і draft', () => {
    const { service } = setup();
    expect(service.modelFor('classify')).toBe('claude-haiku-5-5');
    expect(service.modelFor('parse_reminder')).toBe('claude-haiku-5-5');
    expect(service.modelFor('ask')).toBe('claude-sonnet-5-5');
    expect(service.modelFor('draft')).toBe('claude-sonnet-5-5');
  });

  it('невалідний tool input → null, помилка в llm_calls, без повторного запиту', async () => {
    const h = setup();
    h.createMessage.mockResolvedValue(message([toolUse({ topic_key: 'nope', confidence: 7 })]));

    const result = await h.service.call(classifyCall);

    expect(result).toBeNull();
    expect(h.createMessage).toHaveBeenCalledTimes(1);
    expect(h.records).toHaveLength(1);
    expect(h.records[0]).toMatchObject({ error: 'invalid_tool_input', inputTokens: 100 });
  });

  it('відповідь без tool_use → null і no_tool_use', async () => {
    const h = setup();
    h.createMessage.mockResolvedValue(
      message([{ type: 'text', text: 'не буду', citations: null }], {}, 'end_turn'),
    );

    expect(await h.service.call(classifyCall)).toBeNull();
    expect(h.records[0]?.error).toBe('no_tool_use');
  });

  it('529 → повтор → успіх', async () => {
    const h = setup();
    h.createMessage
      .mockRejectedValueOnce(apiError(529))
      .mockResolvedValueOnce(message([toolUse({ topic_key: 'people', confidence: 0.8 })]));

    const pending = h.service.call(classifyCall);
    await vi.runAllTimersAsync();

    expect(await pending).toEqual({ topic_key: 'people', confidence: 0.8 });
    expect(h.createMessage).toHaveBeenCalledTimes(2);
    expect(h.records).toHaveLength(1);
    expect(h.records[0]?.error).toBeNull();
  });

  it('429 і 5xx – не більше 2 повторів, потім null з кодом статусу', async () => {
    const h = setup();
    h.createMessage
      .mockRejectedValueOnce(apiError(429))
      .mockRejectedValueOnce(apiError(500))
      .mockRejectedValueOnce(apiError(529));

    const pending = h.service.call(classifyCall);
    await vi.runAllTimersAsync();

    expect(await pending).toBeNull();
    expect(h.createMessage).toHaveBeenCalledTimes(3);
    expect(h.records).toEqual([expect.objectContaining({ error: 'api_529', inputTokens: 0 })]);
  });

  it('400 не повторюється', async () => {
    const h = setup();
    h.createMessage.mockRejectedValue(apiError(400));

    expect(await h.service.call(classifyCall)).toBeNull();
    expect(h.createMessage).toHaveBeenCalledTimes(1);
    expect(h.records[0]?.error).toBe('api_400');
  });

  it('таймаут 20 с → null, запит скасовано, помилка timeout', async () => {
    const h = setup();
    let signal: AbortSignal | undefined;
    h.createMessage.mockImplementation((_params, options) => {
      signal = options.signal;
      return new Promise<never>(() => undefined);
    });

    const pending = h.service.call(classifyCall);
    await vi.advanceTimersByTimeAsync(LLM_TIMEOUT_MS - 1);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect(await pending).toBeNull();
    expect(signal?.aborted).toBe(true);
    expect(h.createMessage).toHaveBeenCalledTimes(1);
    expect(h.records[0]).toMatchObject({ error: 'timeout', latencyMs: LLM_TIMEOUT_MS });
  });

  it('вичерпаний бюджет → null без виклику API, один алерт, відновлення о 00:00 UTC', async () => {
    const h = setup({ LLM_DAILY_TOKEN_BUDGET: '1000' });
    h.sumInputTokensSince.mockResolvedValue(1_000);

    expect(await h.service.call(classifyCall)).toBeNull();
    expect(await h.service.call(classifyCall)).toBeNull();

    expect(h.createMessage).not.toHaveBeenCalled();
    expect(h.records).toHaveLength(0);
    expect(h.sumInputTokensSince).toHaveBeenCalledWith(new Date('2026-12-01T00:00:00.000Z'));
    expect(h.budgetExceeded).toHaveBeenCalledTimes(1);
    expect(h.budgetExceeded).toHaveBeenCalledWith({
      budget: 1_000,
      used: 1_000,
      resumesAt: new Date('2026-12-02T00:00:00.000Z'),
    });

    vi.setSystemTime(new Date('2026-12-02T00:00:00.000Z'));
    h.sumInputTokensSince.mockResolvedValue(0);
    h.createMessage.mockResolvedValue(message([toolUse({ topic_key: 'sales', confidence: 0.9 })]));

    expect(await h.service.call(classifyCall)).toEqual({ topic_key: 'sales', confidence: 0.9 });
    expect(h.sumInputTokensSince).toHaveBeenLastCalledWith(new Date('2026-12-02T00:00:00.000Z'));
  });

  it('бюджет рахує вхідні токени власних викликів, включно з кешем', async () => {
    const h = setup({ LLM_DAILY_TOKEN_BUDGET: '1000' });
    h.createMessage.mockResolvedValue(
      message([toolUse({ topic_key: 'sales', confidence: 0.9 })], {
        input_tokens: 200,
        cache_read_input_tokens: 800,
      }),
    );

    expect(await h.service.call(classifyCall)).not.toBeNull();
    expect(await h.service.call(classifyCall)).toBeNull();

    expect(h.createMessage).toHaveBeenCalledTimes(1);
    expect(h.budgetExceeded).toHaveBeenCalledTimes(1);
  });

  it('помилка запису в llm_calls не ламає виклик', async () => {
    const h = setup();
    h.createMessage.mockResolvedValue(message([toolUse({ topic_key: 'sales', confidence: 0.9 })]));
    const failing = new LlmService(
      loadEnv(validRawEnv()),
      { createMessage: h.createMessage },
      {
        record: () => Promise.reject(new Error('db down')),
        sumInputTokensSince: () => Promise.reject(new Error('db down')),
      },
      { budgetExceeded: h.budgetExceeded },
      h.logger as unknown as PinoLogger,
    );

    expect(await failing.call(classifyCall)).toEqual({ topic_key: 'sales', confidence: 0.9 });
  });

  it('обрізана текстова відповідь (max_tokens) → null і помилка max_tokens', async () => {
    const h = setup();
    h.createMessage.mockResolvedValue(
      message([{ type: 'text', text: 'Чернетка без кін', citations: null }], {}, 'max_tokens'),
    );

    expect(
      await h.service.call({
        purpose: 'draft',
        system: 's',
        messages: [{ role: 'user', content: 'x' }],
      }),
    ).toBeNull();
    expect(h.records[0]?.error).toBe('max_tokens');
  });

  it('невдале завантаження бюджету з БД повторюється на наступному виклику', async () => {
    const h = setup({ LLM_DAILY_TOKEN_BUDGET: '1000' });
    h.sumInputTokensSince.mockRejectedValueOnce(new Error('db down')).mockResolvedValue(5_000);
    h.createMessage.mockResolvedValue(message([toolUse({ topic_key: 'sales', confidence: 0.9 })]));

    expect(await h.service.call(classifyCall)).not.toBeNull();
    expect(await h.service.call(classifyCall)).toBeNull();
    expect(h.sumInputTokensSince).toHaveBeenCalledTimes(2);
  });

  it('у логах немає тексту повідомлень', async () => {
    const h = setup();
    h.createMessage.mockRejectedValue(apiError(400));

    await h.service.call(classifyCall);

    expect(h.logger.warn).toHaveBeenCalled();
    expect(JSON.stringify(h.logger.warn.mock.calls)).not.toContain(SECRET_TEXT);
  });
});
