import type { INestApplication } from '@nestjs/common';

import { createApp } from '../../src/app.factory';
import { Greeter } from '../../src/commands/greeting';
import { Introducer } from '../../src/commands/intro';
import { WhatsNewAnnouncer } from '../../src/commands/whats-new';
import type { RawEnv } from '../../src/config/env';
import { validRawEnv } from './env';
import { FakeLlm } from './fake-llm';
import { FakeTelegram } from './fake-telegram';
import { testPgBossSchema } from './test-file';

export interface TestApp {
  app: INestApplication;
  telegram: FakeTelegram;
  llm: FakeLlm;
}

export interface TestAppOptions {
  /**
   * Тихе привітання нових учасників (T20). За замовчуванням вимкнене: інакше перше повідомлення
   * кожного тестового автора давало б зайву відповідь у тестах інших задач.
   */
  greetings?: boolean;
  /** Вступ бота при додаванні в чат (T20.1). За замовчуванням вимкнений – з тієї ж причини. */
  intro?: boolean;
  /** «Що нового» після старту (T29). За замовчуванням вимкнене – з тієї ж причини. */
  whatsNew?: boolean;
}

/** Застосунок з підміненим Bot API. Ще не ініціалізований: init() запускає polling. */
export async function createTestApp(
  overrides: RawEnv = {},
  telegram = new FakeTelegram(),
  llm = new FakeLlm(),
  options: TestAppOptions = {},
): Promise<TestApp> {
  const app = await createApp(validRawEnv(overrides), {
    telegramTransformer: telegram.transformer,
    llmClient: llm.client,
    pgBossSchema: testPgBossSchema(),
  });
  app.get(Greeter).enabled = options.greetings ?? false;
  app.get(Introducer).enabled = options.intro ?? false;
  app.get(WhatsNewAnnouncer).enabled = options.whatsNew ?? false;
  return { app, telegram, llm };
}
