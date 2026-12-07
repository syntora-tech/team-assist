import { Injectable, type OnModuleInit } from '@nestjs/common';
import type { Context, MiddlewareFn } from 'grammy';
import type { Message } from 'grammy/types';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';

import { PrismaService } from '../db/prisma.service';
import { uk } from '../i18n/uk';
import { hasMediaOf } from '../ingest/ingest.service';
import { BotService } from '../telegram/bot.service';
import { errorCode } from '../telegram/errors';
import { replyTo } from './reply';

/**
 * Транзакція тримає з'єднання, поки Bot API відповідає: throttler (1 повідомлення/с на чат)
 * може затримати відправку на кілька секунд, тож дефолтних 5 с Prisma мало.
 */
export const GREETING_TX_TIMEOUT_MS = 60_000;

/**
 * Тихе привітання (T20): на перше повідомлення людини в чаті – один реплай з
 * `disable_notification`. Позначка в `chat_greetings` ставиться в тій самій транзакції, що й
 * відправка: впала відправка – позначки немає, є позначка – повторного привітання немає.
 * Сюди доходять лише повідомлення з топіків config/topics.yaml: решту відкидає TopicGate.
 * Боти, сервісні повідомлення, команди, редагування, пауза й «тільки збереження» – нічого.
 * T20.1: лише після вступу бота (`chats.intro_sent_at`) і лише тим, хто не писав у чат до нього.
 */
@Injectable()
export class Greeter implements OnModuleInit {
  /** Інтеграційні тести інших задач вимикають привітання, щоб не рахувати зайві відповіді. */
  enabled = true;

  constructor(
    private readonly botService: BotService,
    private readonly prisma: PrismaService,
    @InjectPinoLogger(Greeter.name) private readonly logger: PinoLogger,
  ) {}

  onModuleInit(): void {
    this.botService.routes.use(this.middleware);
  }

  readonly middleware: MiddlewareFn = async (ctx, next) => {
    // ctx.message – лише нові повідомлення: редагування (edited_message) сюди не потрапляє.
    const message = ctx.message;
    if (this.enabled && message && greetable(message)) {
      await this.greet(ctx, message);
    }
    await next();
  };

  private async greet(ctx: Context, message: Message): Promise<void> {
    const chatId = message.chat.id;
    const userId = message.from?.id;
    if (userId === undefined || this.botService.isSaveOnly(chatId)) {
      return;
    }
    try {
      const chat = await this.prisma.chat.findUnique({
        where: { id: BigInt(chatId) },
        select: { paused: true, introSentAt: true },
      });
      // T20.1: до вступу бота не вітаємо нікого. Тих, хто писав у чат до вступу, Introducer
      // позначив «привітаними» в момент вступу – їм вистачає вступу.
      if (!chat || chat.paused || chat.introSentAt === null) {
        return;
      }
      const greeted = await this.prisma.$transaction(
        async (tx) => {
          const { count } = await tx.chatGreeting.createMany({
            data: [{ chatId: BigInt(chatId), userId: BigInt(userId) }],
            skipDuplicates: true,
          });
          if (count === 0) {
            return false;
          }
          await ctx.reply(uk.greeting, {
            reply_parameters: replyTo(ctx),
            disable_notification: true,
          });
          return true;
        },
        { timeout: GREETING_TX_TIMEOUT_MS },
      );
      if (greeted) {
        this.logger.info({ chatId, userId }, 'member greeted');
      }
    } catch (error) {
      // Привітання не головне: збій не заважає решті обробників.
      this.logger.warn({ chatId, userId, code: errorCode(error) }, 'greeting failed');
    }
  }
}

/** Людина (не бот і не від імені чату чи каналу), не команда, не сервісне повідомлення. */
export function greetable(message: Message): boolean {
  const from = message.from;
  if (!from || from.is_bot || message.sender_chat !== undefined) {
    return false;
  }
  const text = message.text ?? message.caption;
  if (text === undefined && !hasMediaOf(message)) {
    return false;
  }
  const isCommand = [...(message.entities ?? []), ...(message.caption_entities ?? [])].some(
    (entity) => entity.type === 'bot_command' && entity.offset === 0,
  );
  return !isCommand;
}
