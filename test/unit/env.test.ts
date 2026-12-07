import { describe, expect, it } from 'vitest';

import { EnvValidationError, loadEnv } from '../../src/config/env';
import { validRawEnv } from '../helpers/env';

describe('loadEnv', () => {
  it('застосовує дефолти з документа архітектури', () => {
    const env = loadEnv(validRawEnv({ LOG_LEVEL: undefined }));

    expect(env).toMatchObject({
      ALLOWED_CHAT_IDS: [-1001234567890],
      ADMIN_TG_IDS: [],
      MOVE_CONFIDENCE_THRESHOLD: 0.75,
      SUGGESTION_TTL_MIN: 30,
      SUGGESTION_COOLDOWN_MIN: 10,
      LLM_MODEL_FAST: 'claude-haiku-5-5',
      LLM_MODEL_SMART: 'claude-sonnet-5-5',
      LLM_DAILY_TOKEN_BUDGET: 2_000_000,
      MESSAGE_RETENTION_DAYS: 180,
      LOG_LEVEL: 'info',
    });
  });

  it('розбирає списки id через кому', () => {
    const env = loadEnv(
      validRawEnv({ ALLOWED_CHAT_IDS: '-1001, -1002', ADMIN_TG_IDS: '11,22 ,33' }),
    );

    expect(env.ALLOWED_CHAT_IDS).toEqual([-1001, -1002]);
    expect(env.ADMIN_TG_IDS).toEqual([11, 22, 33]);
  });

  it('падає без TELEGRAM_BOT_TOKEN і називає змінну', () => {
    const raw = validRawEnv({ TELEGRAM_BOT_TOKEN: undefined });

    expect(() => loadEnv(raw)).toThrow(EnvValidationError);
    expect(() => loadEnv(raw)).toThrow(/TELEGRAM_BOT_TOKEN/);
  });

  it('пояснює, що обов’язкову змінну не задано', () => {
    expect(() => loadEnv(validRawEnv({ DATABASE_URL: undefined }))).toThrow(
      /DATABASE_URL: обов’язкова змінна/,
    );
  });

  it('вважає порожній рядок відсутнім значенням', () => {
    expect(() => loadEnv(validRawEnv({ TELEGRAM_BOT_TOKEN: '' }))).toThrow(/TELEGRAM_BOT_TOKEN/);
  });

  it('відхиляє невалідні значення', () => {
    expect(() => loadEnv(validRawEnv({ MOVE_CONFIDENCE_THRESHOLD: '1.5' }))).toThrow(
      /MOVE_CONFIDENCE_THRESHOLD/,
    );
    expect(() => loadEnv(validRawEnv({ ALLOWED_CHAT_IDS: 'abc' }))).toThrow(/ALLOWED_CHAT_IDS/);
    expect(() => loadEnv(validRawEnv({ DATABASE_URL: 'not-a-url' }))).toThrow(/DATABASE_URL/);
    expect(() => loadEnv(validRawEnv({ LOG_LEVEL: 'loud' }))).toThrow(/LOG_LEVEL/);
  });

  it('SUGGESTION_COOLDOWN_MIN – ціле 0–60 (T19)', () => {
    expect(loadEnv(validRawEnv({ SUGGESTION_COOLDOWN_MIN: '0' })).SUGGESTION_COOLDOWN_MIN).toBe(0);
    expect(loadEnv(validRawEnv({ SUGGESTION_COOLDOWN_MIN: '60' })).SUGGESTION_COOLDOWN_MIN).toBe(
      60,
    );
    for (const bad of ['-1', '61', '1.5', 'x']) {
      expect(() => loadEnv(validRawEnv({ SUGGESTION_COOLDOWN_MIN: bad })), bad).toThrow(
        /SUGGESTION_COOLDOWN_MIN/,
      );
    }
  });

  it('не показує значення секретів у тексті помилки', () => {
    const raw = validRawEnv({ TELEGRAM_BOT_TOKEN: undefined, MOVE_CONFIDENCE_THRESHOLD: 'x' });

    try {
      loadEnv(raw);
      expect.unreachable();
    } catch (error) {
      const message = (error as Error).message;
      expect(message).not.toContain('test-anthropic-key-not-real');
      expect(message).not.toContain('teamassist:teamassist');
    }
  });
});
