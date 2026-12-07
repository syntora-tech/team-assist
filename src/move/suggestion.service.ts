import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { type Bot, type Context, GrammyError } from 'grammy';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';

import { AdminRights } from '../admin/admin-rights.service';
import { SuggestionEvents, type SuggestionCreatedEvent } from '../classifier/suggestion-events';
import type { Env } from '../config/env';
import { ENV } from '../config/env.module';
import { PrismaService } from '../db/prisma.service';
import type { MoveSuggestion } from '../generated/prisma/client';
import { uk } from '../i18n/uk';
import { remindButton } from '../reminders/keyboards';
import { BotService } from '../telegram/bot.service';
import { TELEGRAM_BOT } from '../telegram/bot.tokens';
import { errorCode } from '../telegram/errors';
import { MoveService } from './move.service';
import { SUGGESTION_JOBS, type SuggestionJob, type SuggestionJobs } from './suggestion-jobs';
import {
  foreignRows,
  type KeyboardTopic,
  MOVE_CALLBACK,
  shortId,
  SUGGESTION_CALLBACK,
  type SuggestionAction,
  suggestionKeyboard,
  topicsKeyboard,
} from './suggestion-keyboard';

/**
 * Пропозиція перенести з кнопками (FR-1, FR-5): показ на `suggestion.created`,
 * [Інший топік ▾] / [← Назад], [Залишити] і експайр через `suggestion.expire`.
 * Кнопка `mv:<id>:<key>` – знайти пропозицію і передати в MoveService.move (T07).
 * Тексти повідомлень у лог не потрапляють.
 */
@Injectable()
export class SuggestionService implements OnModuleInit {
  /** Годинник; тести його підміняють. */
  now: () => Date = () => new Date();

  constructor(
    private readonly events: SuggestionEvents,
    private readonly botService: BotService,
    @Inject(TELEGRAM_BOT) private readonly bot: Pick<Bot, 'api'>,
    private readonly prisma: PrismaService,
    private readonly rights: AdminRights,
    private readonly move: MoveService,
    @Inject(SUGGESTION_JOBS) private readonly jobs: SuggestionJobs,
    @Inject(ENV) private readonly env: Env,
    @InjectPinoLogger(SuggestionService.name) private readonly logger: PinoLogger,
  ) {}

  onModuleInit(): void {
    this.events.onCreated((event) => this.show(event));
    this.botService.routes.callbackQuery(SUGGESTION_CALLBACK, (ctx) => this.handleCallback(ctx));
    this.botService.routes.callbackQuery(MOVE_CALLBACK, (ctx) => this.handleMove(ctx));
    this.jobs.onExpire((job) => this.handleExpire(job));
  }

  /** Реплай у той самий топік з кнопками, `bot_message_id` і job експайру. */
  async show(event: SuggestionCreatedEvent): Promise<void> {
    const { suggestionId, chatId, threadId } = event;
    const replyTo = event.messageIds[0];
    let messageId: number;
    try {
      const sent = await this.bot.api.sendMessage(chatId, uk.suggestions.text(event.topicName), {
        // Обіцянка в цьому ж повідомленні (T13) – кнопка [⏰ Нагадати] окремим рядком.
        reply_markup: suggestionKeyboard(
          shortId(suggestionId),
          { key: event.topicKey, name: event.topicName, threadId: null },
          event.reminderId === null ? [] : [[remindButton(event.reminderId)]],
        ),
        // General: message_thread_id не передаємо.
        ...(threadId === null ? {} : { message_thread_id: threadId }),
        ...(replyTo === undefined
          ? {}
          : { reply_parameters: { message_id: replyTo, allow_sending_without_reply: false } }),
      });
      messageId = sent.message_id;
    } catch (error) {
      // Без повідомлення пропозиції немає: показувати й експайрити нічого.
      await this.prisma.moveSuggestion.updateMany({
        where: { id: suggestionId, status: 'pending' },
        data: { status: 'failed', error: `send:${errorCode(error)}` },
      });
      this.logger.warn({ suggestionId, code: errorCode(error) }, 'suggestion send failed');
      return;
    }

    const saved = await this.prisma.moveSuggestion.update({
      where: { id: suggestionId },
      data: { botMessageId: BigInt(messageId) },
      select: { expiresAt: true },
    });
    const expiresAt =
      saved.expiresAt ?? new Date(this.now().getTime() + this.env.SUGGESTION_TTL_MIN * 60_000);
    try {
      await this.jobs.scheduleExpire(suggestionId, expiresAt);
    } catch (error) {
      this.logger.error(
        { suggestionId, code: errorCode(error) },
        'suggestion expire not scheduled',
      );
    }
    this.logger.info({ suggestionId, chatId, botMessageId: messageId }, 'suggestion shown');
  }

  async handleCallback(ctx: Context): Promise<void> {
    const action = ctx.match?.[1] as SuggestionAction | undefined;
    const id = ctx.match?.[2];
    const chatId = ctx.chat?.id;
    const actor = ctx.from?.id;
    const messageId = ctx.callbackQuery?.message?.message_id;
    if (!action || !id || chatId === undefined || actor === undefined || messageId === undefined) {
      await ctx.answerCallbackQuery({ text: uk.suggestions.toasts.alreadyHandled });
      return;
    }
    const suggestion = await this.find(chatId, messageId, id);
    if (!suggestion) {
      await ctx.answerCallbackQuery({ text: uk.suggestions.toasts.alreadyHandled });
      return;
    }
    if (!(await this.mayAct(suggestion, chatId, actor))) {
      await ctx.answerCallbackQuery({ text: uk.suggestions.toasts.notAllowed });
      return;
    }
    if (action === 'mvx') {
      await this.dismiss(ctx, suggestion, chatId, actor, messageId);
      return;
    }
    if (suggestion.status !== 'pending') {
      await ctx.answerCallbackQuery({ text: uk.suggestions.toasts.alreadyHandled });
      return;
    }
    const extra = foreignRows(ctx.callbackQuery?.message?.reply_markup);
    const keyboard =
      action === 'mvm'
        ? topicsKeyboard(
            id,
            await this.topics(chatId),
            suggestion.sourceThreadId === null ? null : Number(suggestion.sourceThreadId),
            extra,
          )
        : suggestionKeyboard(id, await this.predicted(suggestion), extra);
    try {
      await this.bot.api.editMessageReplyMarkup(chatId, messageId, { reply_markup: keyboard });
    } catch (error) {
      // Подвійний клік на mvm/mvb: клавіатура вже така – це не збій.
      if (error instanceof GrammyError && error.description.includes('message is not modified')) {
        await ctx.answerCallbackQuery();
        return;
      }
      this.logger.warn(
        { suggestionId: suggestion.id, code: errorCode(error) },
        'suggestion keyboard edit failed',
      );
      await ctx.answerCallbackQuery({ text: uk.suggestions.toasts.failed });
      return;
    }
    await ctx.answerCallbackQuery();
  }

  /** `mv:<id>:<key>`: права, статус і сам перенос – у MoveService. */
  async handleMove(ctx: Context): Promise<void> {
    const id = ctx.match?.[1];
    const key = ctx.match?.[2];
    const chatId = ctx.chat?.id;
    const actor = ctx.from?.id;
    const messageId = ctx.callbackQuery?.message?.message_id;
    if (!id || !key || chatId === undefined || actor === undefined || messageId === undefined) {
      await ctx.answerCallbackQuery({ text: uk.suggestions.toasts.alreadyHandled });
      return;
    }
    const suggestion = await this.find(chatId, messageId, id);
    if (!suggestion) {
      await ctx.answerCallbackQuery({ text: uk.suggestions.toasts.alreadyHandled });
      return;
    }
    const result = await this.move.move(suggestion.id, key, actor);
    await ctx.answerCallbackQuery({ text: result.toast });
  }

  /** `suggestion.expire`: досі `pending` → `expired` і видалити повідомлення бота. */
  async handleExpire(job: SuggestionJob): Promise<void> {
    const expired = await this.prisma.moveSuggestion.updateManyAndReturn({
      where: { id: job.suggestionId, status: 'pending' },
      data: { status: 'expired' },
      select: { chatId: true, botMessageId: true },
    });
    const [row] = expired;
    if (!row) {
      return;
    }
    if (row.botMessageId !== null) {
      await this.move.deleteSuggestionMessage(Number(row.chatId), Number(row.botMessageId));
    }
    this.logger.info({ suggestionId: job.suggestionId }, 'suggestion expired');
  }

  private async dismiss(
    ctx: Context,
    suggestion: MoveSuggestion,
    chatId: number,
    actor: number,
    messageId: number,
  ): Promise<void> {
    // Атомарно: подвійний клік чи збіг з експайром не змінять статус двічі.
    const { count } = await this.prisma.moveSuggestion.updateMany({
      where: { id: suggestion.id, status: 'pending' },
      data: { status: 'dismissed', actedBy: BigInt(actor) },
    });
    if (count === 0) {
      await ctx.answerCallbackQuery({ text: uk.suggestions.toasts.alreadyHandled });
      return;
    }
    await ctx.answerCallbackQuery({ text: uk.suggestions.toasts.dismissed });
    await this.move.deleteSuggestionMessage(chatId, messageId);
    this.logger.info({ suggestionId: suggestion.id }, 'suggestion dismissed');
  }

  /**
   * Пропозиція за повідомленням бота, на якому натиснули кнопку. Префікс id з кнопки
   * має збігтися: інакше це чуже або застаріле повідомлення.
   */
  private async find(
    chatId: number,
    messageId: number,
    id: string,
  ): Promise<MoveSuggestion | null> {
    const suggestion = await this.prisma.moveSuggestion.findFirst({
      where: { chatId: BigInt(chatId), botMessageId: BigInt(messageId) },
    });
    return suggestion && shortId(suggestion.id) === id ? suggestion : null;
  }

  /** FR-3: автор повідомлення або адмін групи. */
  private async mayAct(
    suggestion: MoveSuggestion,
    chatId: number,
    actor: number,
  ): Promise<boolean> {
    if (BigInt(actor) === suggestion.authorId) {
      return true;
    }
    return this.rights.isAdmin(chatId, actor);
  }

  private async topics(chatId: number): Promise<KeyboardTopic[]> {
    const rows = await this.prisma.topic.findMany({
      where: { chatId: BigInt(chatId) },
      orderBy: { id: 'asc' },
      select: { key: true, name: true, threadId: true },
    });
    return rows.map(toKeyboardTopic);
  }

  private async predicted(suggestion: MoveSuggestion): Promise<KeyboardTopic | null> {
    if (suggestion.predictedTopicId === null) {
      return null;
    }
    const topic = await this.prisma.topic.findUnique({
      where: { id: suggestion.predictedTopicId },
      select: { key: true, name: true, threadId: true },
    });
    return topic ? toKeyboardTopic(topic) : null;
  }
}

function toKeyboardTopic(topic: { key: string; name: string; threadId: bigint | null }) {
  return {
    key: topic.key,
    name: topic.name,
    threadId: topic.threadId === null ? null : Number(topic.threadId),
  };
}
