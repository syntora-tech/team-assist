import { Injectable, type OnModuleInit } from '@nestjs/common';
import type { Context, MiddlewareFn } from 'grammy';
import type { ChatMember } from 'grammy/types';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';

import { PrismaService } from '../db/prisma.service';
import { uk } from '../i18n/uk';
import { BotService } from '../telegram/bot.service';
import { errorCode } from '../telegram/errors';
import { markAnnounced, WhatsNewAnnouncer } from './whats-new';

/** Як і привітання T20: транзакція тримає з'єднання, поки throttler і Bot API відповідають. */
export const INTRO_TX_TIMEOUT_MS = 60_000;

const OUTSIDE: ReadonlySet<ChatMember['status']> = new Set(['left', 'kicked']);
const INSIDE: ReadonlySet<ChatMember['status']> = new Set(['member', 'administrator']);

/**
 * Вступ бота (T20.1). Коли бота додають у чат з ALLOWED_CHAT_IDS (my_chat_member:
 * left/kicked → member/administrator), він один раз на чат пише в General uk.intro без parse_mode.
 * Позначка `chats.intro_sent_at` ставиться в тій самій транзакції, що й відправка: рестарт чи
 * повторне додавання вступ не дублюють. Пауза й «тільки збереження» вступу не заважають –
 * писати бот може. Чати поза allowlist сюди не доходять: їх відкидає ChatGate.
 *
 * У тій самій транзакції – позначка «привітано» (T20) всім, хто вже писав у чат: тихе привітання
 * дістається лише тим, хто вперше напише після вступу. І позначка «оголошено» всім поточним
 * записам «Що нового» (T29): новий чат не отримує оголошення про те, що вже є у вступі.
 */
@Injectable()
export class Introducer implements OnModuleInit {
  /** Інтеграційні тести інших задач вимикають вступ, щоб не рахувати зайві відповіді. */
  enabled = true;

  constructor(
    private readonly botService: BotService,
    private readonly prisma: PrismaService,
    private readonly whatsNew: WhatsNewAnnouncer,
    @InjectPinoLogger(Introducer.name) private readonly logger: PinoLogger,
  ) {}

  onModuleInit(): void {
    this.botService.routes.use(this.middleware);
  }

  readonly middleware: MiddlewareFn = async (ctx, next) => {
    const update = ctx.myChatMember;
    if (this.enabled && update && joined(update.old_chat_member, update.new_chat_member)) {
      await this.introduce(ctx, update.chat.id);
    }
    await next();
  };

  private async introduce(ctx: Context, chatId: number): Promise<void> {
    try {
      const sent = await this.prisma.$transaction(
        async (tx) => {
          // Чат без рядка в БД (немає в config/topics.yaml) – count 0, вступу немає.
          const { count } = await tx.chat.updateMany({
            where: { id: BigInt(chatId), introSentAt: null },
            data: { introSentAt: new Date() },
          });
          if (count === 0) {
            return false;
          }
          await tx.$executeRaw`
            INSERT INTO "chat_greetings" ("chat_id", "user_id")
            SELECT DISTINCT "chat_id", "from_id" FROM "messages"
            WHERE "chat_id" = ${BigInt(chatId)} AND "from_id" IS NOT NULL
            ON CONFLICT DO NOTHING`;
          await markAnnounced(tx, chatId, this.whatsNew.entries);
          // Без message_thread_id – у General.
          await ctx.api.sendMessage(chatId, uk.intro);
          return true;
        },
        { timeout: INTRO_TX_TIMEOUT_MS },
      );
      if (sent) {
        this.logger.info({ chatId }, 'intro sent');
      }
    } catch (error) {
      this.logger.warn({ chatId, code: errorCode(error) }, 'intro failed');
    }
  }
}

/** Бота додали: був поза чатом – став учасником чи адміном. */
export function joined(before: ChatMember, after: ChatMember): boolean {
  return OUTSIDE.has(before.status) && INSIDE.has(after.status);
}
