import type { RawEnv } from '../../src/config/env';

// Фіктивні значення: жодних справжніх токенів у тестах.
export const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgresql://teamassist:teamassist@localhost:5432/team_assist';

export function validRawEnv(overrides: RawEnv = {}): RawEnv {
  return {
    TELEGRAM_BOT_TOKEN: '123456:test-token-not-real',
    ANTHROPIC_API_KEY: 'test-anthropic-key-not-real',
    DATABASE_URL,
    ALLOWED_CHAT_IDS: '-1001234567890',
    LOG_LEVEL: 'silent',
    TOPICS_CONFIG_PATH: 'config/topics.example.yaml',
    ...overrides,
  };
}
