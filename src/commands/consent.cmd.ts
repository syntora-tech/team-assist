import { Injectable, type OnModuleInit } from '@nestjs/common';
import type { Context } from 'grammy';
import type { ReactionType } from 'grammy/types';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { z } from 'zod';

import { uk } from '../i18n/uk';
import { ConsentService } from '../reminders/consent.service';
import { RemindersService } from '../reminders/reminders.service';
import { BotService } from '../telegram/bot.service';
import { errorCode } from '../telegram/errors';

const DROP = /^rm:drop:([0-9a-f-]{36})$/;
const dropSchema = z.uuid();

/** Емодзі звичайних реакцій (кастомні й платні – ні). */
function emojisOf(reactions: readonly ReactionType[]): string[] {
  return reactions.flatMap((reaction) => (reaction.type === 'emoji' ? [reaction.emoji] : []));
}

/**
 * T19.2: згода реакцією (`message_reaction`) і [Скасувати] під «⏰ Нагадаю @a і @b …».
 * Реакції сюди доходять лише на повідомлення з журналу – решту відкидає TopicGate.
 * Повідомлення не видаляємо – це робить лише MoveService.
 */
@Injectable()
export class ConsentCommand implements OnModuleInit {
  constructor(
    private readonly botService: BotService,
    private readonly consents: ConsentService,
    private readonly reminders: RemindersService,
    @InjectPinoLogger(ConsentCommand.name) private readonly logger: PinoLogger,
  ) {}

  onModuleInit(): void {
    this.botService.routes.on('message_reaction', (ctx) => this.handleReaction(ctx));
    this.botService.routes.callbackQuery(DROP, (ctx) => this.handleDrop(ctx));
  }

  async handleReaction(ctx: Context): Promise<void> {
    const reaction = ctx.messageReaction;
    // Анонімна реакція (від імені чату) – не людина, від якої чекаємо згоди.
    if (!reaction?.user || reaction.user.is_bot) {
      return;
    }
    const before = new Set(emojisOf(reaction.old_reaction));
    const added = emojisOf(reaction.new_reaction).filter((emoji) => !before.has(emoji));
    await this.consents.onReaction({
      chatId: reaction.chat.id,
      messageId: reaction.message_id,
      userId: reaction.user.id,
      added,
      now: new Date(),
    });
  }

  async handleDrop(ctx: Context): Promise<void> {
    const parsed = dropSchema.safeParse(ctx.match?.[1]);
    const chatId = ctx.chat?.id;
    const actor = ctx.from?.id;
    if (!parsed.success || chatId === undefined || actor === undefined) {
      await ctx.answerCallbackQuery({ text: uk.reminders.toasts.notFound });
      return;
    }
    const id = parsed.data;
    let result: Awaited<ReturnType<RemindersService['dropAgreed']>>;
    try {
      result = await this.reminders.dropAgreed(id, BigInt(chatId), BigInt(actor));
    } catch (error) {
      this.logger.error({ reminderId: id, code: errorCode(error) }, 'agreed drop failed');
      await ctx.answerCallbackQuery({ text: uk.reminders.toasts.failed });
      return;
    }
    if (!result.ok) {
      const toasts = {
        not_found: uk.reminders.toasts.notFound,
        not_allowed: uk.autoReminders.agreedToasts.notAllowed,
        already_handled: uk.reminders.toasts.alreadyHandled,
      } as const;
      await ctx.answerCallbackQuery({ text: toasts[result.reason] });
      return;
    }
    await ctx.answerCallbackQuery({ text: uk.reminders.toasts.cancelled });
    const messageId = ctx.callbackQuery?.message?.message_id;
    if (messageId !== undefined) {
      try {
        // Без reply_markup – кнопка прибирається.
        await ctx.api.editMessageText(
          chatId,
          messageId,
          uk.reminders.cancelled(await this.consents.agreedText(result.reminder)),
        );
      } catch (error) {
        this.logger.warn({ reminderId: id, code: errorCode(error) }, 'agreed edit failed');
      }
    }
    this.logger.info({ reminderId: id }, 'agreed reminder cancelled');
  }
}
