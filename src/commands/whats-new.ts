import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import type { Bot } from 'grammy';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';

import type { Env } from '../config/env';
import { ENV } from '../config/env.module';
import { PrismaService } from '../db/prisma.service';
import { uk, type WhatsNewEntry } from '../i18n/uk';
import { BotService } from '../telegram/bot.service';
import { TELEGRAM_BOT } from '../telegram/bot.tokens';
import { errorCode } from '../telegram/errors';

/** Як і вступ T20.1: транзакція тримає з'єднання, поки throttler і Bot API відповідають. */
export const WHATS_NEW_TX_TIMEOUT_MS = 60_000;

type Tx = Parameters<Parameters<PrismaService['$transaction']>[0]>[0];

/** Позначити записи оголошеними в чаті; вже позначені не чіпаємо. */
export async function markAnnounced(
  tx: Tx,
  chatId: number,
  entries: readonly WhatsNewEntry[],
): Promise<void> {
  if (entries.length === 0) {
    return;
  }
  await tx.chatAnnouncement.createMany({
    data: entries.map((entry) => ({ chatId: BigInt(chatId), entryId: entry.id })),
    skipDuplicates: true,
  });
}

/**
 * «Що нового» (T29). Після старту polling для кожного чату з ALLOWED_CHAT_IDS записи uk.whatsNew,
 * яких у чаті ще не оголошували, ідуть одним повідомленням у General без parse_mode. Позначки
 * `chat_announcements` ставляться в тій самій транзакції, що й відправка: рестарт і повторний
 * деплой не дублюють, збій відправки позначок не лишає.
 *
 * Не пишемо: неоголошених записів немає; чат на паузі (чекає старту після /bot resume); вступу
 * T20.1 ще не було – тоді лише позначаємо записи, бо вступ розповідає про все, що вже є.
 * Чат без рядка в БД (немає в config/topics.yaml) пропускаємо.
 */
@Injectable()
export class WhatsNewAnnouncer implements OnModuleInit {
  /** Інтеграційні тести інших задач вимикають оголошення, щоб не рахувати зайві повідомлення. */
  enabled = true;
  /** Записи для оголошення; тести підставляють свої. */
  entries: readonly WhatsNewEntry[] = uk.whatsNew;

  constructor(
    private readonly botService: BotService,
    @Inject(TELEGRAM_BOT) private readonly bot: Pick<Bot, 'api'>,
    private readonly prisma: PrismaService,
    @Inject(ENV) private readonly env: Env,
    @InjectPinoLogger(WhatsNewAnnouncer.name) private readonly logger: PinoLogger,
  ) {}

  onModuleInit(): void {
    this.botService.onPollingStarted(() => this.announceAll());
  }

  async announceAll(): Promise<void> {
    if (!this.enabled) {
      return;
    }
    for (const chatId of this.env.ALLOWED_CHAT_IDS) {
      await this.announce(chatId);
    }
  }

  private async announce(chatId: number): Promise<void> {
    const entries = this.entries;
    try {
      const sent = await this.prisma.$transaction(
        async (tx) => {
          // Блокуємо рядок чату: два процеси одночасно (деплой) не оголосять двічі.
          const [chat] = await tx.$queryRaw<{ paused: boolean; intro_sent_at: Date | null }[]>`
            SELECT "paused", "intro_sent_at" FROM "chats" WHERE "id" = ${BigInt(chatId)} FOR UPDATE`;
          if (!chat || chat.paused) {
            return 0;
          }
          const announced = await tx.chatAnnouncement.findMany({
            where: { chatId: BigInt(chatId) },
            select: { entryId: true },
          });
          const done = new Set(announced.map((a) => a.entryId));
          const fresh = entries.filter((entry) => !done.has(entry.id));
          if (fresh.length === 0) {
            return 0;
          }
          // Позначки – до відправки: збій sendMessage відкочує транзакцію разом з ними.
          await markAnnounced(tx, chatId, fresh);
          if (chat.intro_sent_at === null) {
            return 0;
          }
          // Без message_thread_id – у General.
          await this.bot.api.sendMessage(chatId, uk.whatsNewMessage(fresh));
          return fresh.length;
        },
        { timeout: WHATS_NEW_TX_TIMEOUT_MS },
      );
      if (sent > 0) {
        this.logger.info({ chatId, entries: sent }, 'whats new announced');
      }
    } catch (error) {
      this.logger.warn({ chatId, code: errorCode(error) }, 'whats new failed');
    }
  }
}
