import { autoRetry } from '@grammyjs/auto-retry';
import { apiThrottler } from '@grammyjs/transformer-throttler';
import { type DynamicModule, Global, Module } from '@nestjs/common';
import { Bot, type Transformer } from 'grammy';

import type { Env } from '../config/env';
import { ENV } from '../config/env.module';
import { TopicsModule } from '../config/topics.module';
import { IngestModule } from '../ingest/ingest.module';
import { BotService } from './bot.service';
import { TELEGRAM_BOT, TELEGRAM_TRANSFORMER } from './bot.tokens';
import { ChatGate } from './middlewares/chat-gate';
import { PollingMonitor } from './polling-monitor';
import { TopicGate } from './middlewares/topic-gate';

export interface BotModuleOptions {
  /** Підміна Bot API для тестів. У проді не задається. */
  transformer?: Transformer;
}

/**
 * Читання стану чату не обмежуємо throttler-ом: ліміт Telegram 20 на хвилину в групу – про
 * повідомлення, а getChatAdministrators і getChatMember (T28) інакше з'їдали б цей бюджет
 * і на секунду затримували б відповідь бота.
 */
const UNTHROTTLED_READS: ReadonlySet<string> = new Set([
  'getChat',
  'getChatMember',
  'getChatAdministrators',
]);

export function throttleWrites(throttler: Transformer): Transformer {
  return (prev, method, payload, signal) =>
    UNTHROTTLED_READS.has(method)
      ? prev(method, payload, signal)
      : throttler(prev, method, payload, signal);
}

export function createBot(env: Env, transformer: Transformer | null, monitor: PollingMonitor): Bot {
  if (transformer === null && process.env.NODE_ENV === 'test') {
    throw new Error(
      'У тестах Bot API підміняють через telegramTransformer – справжній Telegram заборонено',
    );
  }
  const bot = new Bot(env.TELEGRAM_BOT_TOKEN);
  // Перший transformer – найближчий до мережі: throttler і повтори працюють і з підміною.
  if (transformer !== null) {
    bot.api.config.use(transformer);
  }
  bot.api.config.use(throttleWrites(apiThrottler()));
  bot.api.config.use(autoRetry());
  bot.api.config.use(monitor.transformer);
  return bot;
}

// grammY, middlewares allowlist, polling, алерти.
@Global()
@Module({})
export class BotModule {
  static forRoot(options: BotModuleOptions = {}): DynamicModule {
    return {
      module: BotModule,
      imports: [TopicsModule, IngestModule],
      providers: [
        { provide: TELEGRAM_TRANSFORMER, useValue: options.transformer ?? null },
        PollingMonitor,
        {
          provide: TELEGRAM_BOT,
          useFactory: createBot,
          inject: [ENV, TELEGRAM_TRANSFORMER, PollingMonitor],
        },
        ChatGate,
        TopicGate,
        BotService,
      ],
      exports: [TELEGRAM_BOT, PollingMonitor, BotService, ChatGate, TopicGate],
    };
  }
}
