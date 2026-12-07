import { Injectable, type OnModuleInit } from '@nestjs/common';
import type { CommandContext, Context } from 'grammy';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';

import { PrismaService } from '../db/prisma.service';
import { uk } from '../i18n/uk';
import { OPEN_STATUSES, RemindersService } from '../reminders/reminders.service';
import { userZone } from '../reminders/zones';
import { BotService } from '../telegram/bot.service';
import { errorCode } from '../telegram/errors';
import { deliveryMessageOf, ReminderDelivery } from './reminder-delivery';
import { replyInThread } from './reply';
import {
  decodeTodoCallback,
  TODO_CALLBACK,
  type TodoState,
  todoSnoozeKeyboard,
  todoView,
} from './todo-view';

/**
 * `/todo` – відкриті нагадування автора команди (автор або виконавець), `/todo all` – усіх.
 * Під списком кнопки T22: [✓ N] Готово, [⏰ N] варіанти відкладання, [‹] [›] сторінки;
 * для входження серії (T25) – ще [✗🔁 N] Скасувати серію.
 * Готово й відкладання – той самий перехід, що на доставленому нагадуванні (`ReminderDelivery.act`).
 */
@Injectable()
export class TodoCommand implements OnModuleInit {
  constructor(
    private readonly botService: BotService,
    private readonly reminders: RemindersService,
    private readonly delivery: ReminderDelivery,
    private readonly prisma: PrismaService,
    @InjectPinoLogger(TodoCommand.name) private readonly logger: PinoLogger,
  ) {}

  onModuleInit(): void {
    this.botService.routes.command('todo', (ctx) => this.handle(ctx));
    this.botService.routes.callbackQuery(TODO_CALLBACK, (ctx) => this.handleCallback(ctx));
  }

  async handle(ctx: CommandContext<Context>): Promise<void> {
    const message = ctx.message;
    const from = ctx.from;
    if (!message || !from) {
      return;
    }
    const state: TodoState = {
      mode: ctx.match.trim().toLowerCase() === 'all' ? 'all' : 'me',
      page: 1,
      invokerId: BigInt(from.id),
    };
    const view = await this.view(BigInt(message.chat.id), state);
    await ctx.api.sendMessage(message.chat.id, view.text, {
      ...replyInThread(message),
      link_preview_options: { is_disabled: true },
      ...(view.keyboard ? { reply_markup: view.keyboard } : {}),
    });
  }

  async handleCallback(ctx: Context): Promise<void> {
    const callback = decodeTodoCallback(ctx.callbackQuery?.data ?? '');
    const chatId = ctx.chat?.id;
    const actor = ctx.from?.id;
    const messageId = ctx.callbackQuery?.message?.message_id;
    if (!callback || chatId === undefined || actor === undefined || messageId === undefined) {
      await ctx.answerCallbackQuery({ text: uk.reminders.toasts.notFound });
      return;
    }
    const { state } = callback;
    const redraw = () => this.redraw(ctx, chatId, messageId, state);

    if (callback.op === 'page') {
      // Сторінки і [← Назад] – лише той, хто викликав /todo.
      if (BigInt(actor) !== state.invokerId) {
        await ctx.answerCallbackQuery({ text: uk.todo.toasts.notYours });
        return;
      }
      await ctx.answerCallbackQuery();
      await redraw();
      return;
    }

    if (callback.op === 'menu') {
      const found = await this.reminders.findInChat(callback.reminderId, BigInt(chatId));
      if (!found || !(OPEN_STATUSES as readonly string[]).includes(found.status)) {
        await ctx.answerCallbackQuery({
          text: found ? uk.reminders.toasts.alreadyHandled : uk.reminders.toasts.notFound,
        });
        await redraw();
        return;
      }
      if (!(await this.delivery.mayAct(found, chatId, actor))) {
        await ctx.answerCallbackQuery({ text: uk.reminders.delivery.toasts.notAllowed });
        return;
      }
      const zone = await this.delivery.assigneeZone(found);
      await ctx.answerCallbackQuery();
      try {
        await ctx.api.editMessageReplyMarkup(chatId, messageId, {
          reply_markup: todoSnoozeKeyboard(found.id, state, this.delivery.now(), zone),
        });
      } catch (error) {
        this.logger.warn({ code: errorCode(error) }, 'todo snooze menu not shown');
      }
      return;
    }

    if (callback.op === 'series') {
      // [✗🔁 N]: уся серія (T25); права – як у T12.
      const cancelled = await this.delivery.cancelSeries(callback.reminderId, chatId, actor);
      await ctx.answerCallbackQuery({ text: cancelled.toast });
      if (cancelled.ok || cancelled.reason !== 'not_allowed') {
        await redraw();
      }
      return;
    }

    const outcome = await this.delivery.act(
      callback.reminderId,
      chatId,
      actor,
      callback.op === 'snooze' ? { kind: 'snooze', variant: callback.variant } : { kind: 'done' },
      {
        from: OPEN_STATUSES,
        // Уже доставлене нагадування отримує «✓ готово» чи «⏰ Перенесено на …», як у T12/T21.
        // У `scheduled` bot_message_id – підтвердження /remind, його не чіпаємо.
        // Повідомлення доставки може бути в особистих виконавця (T23).
        messageToEdit: (before) => (before.status === 'sent' ? deliveryMessageOf(before) : null),
      },
    );
    await ctx.answerCallbackQuery({ text: outcome.toast });
    // too_late – стара [Сьогодні 18:00] після 18:00: прибираємо застаріле меню.
    if (outcome.ok || ['already_handled', 'not_found', 'too_late'].includes(outcome.reason)) {
      await redraw();
    }
  }

  /** Список для стану: у режимі `me` – нагадування того, хто викликав, дати – у його зоні. */
  private async view(chatId: bigint, state: TodoState) {
    const { zone } = await userZone(this.prisma, state.invokerId, chatId);
    const reminders = await this.reminders.listOpen(
      chatId,
      state.mode === 'me' ? state.invokerId : null,
    );
    return todoView(reminders, zone, state);
  }

  /** Перемальовує повідомлення `/todo` актуальним списком. */
  private async redraw(
    ctx: Context,
    chatId: number,
    messageId: number,
    state: TodoState,
  ): Promise<void> {
    const view = await this.view(BigInt(chatId), state);
    try {
      // Без reply_markup (порожній список) кнопки прибираються.
      await ctx.api.editMessageText(chatId, messageId, view.text, {
        link_preview_options: { is_disabled: true },
        ...(view.keyboard ? { reply_markup: view.keyboard } : {}),
      });
    } catch (error) {
      // Зокрема «message is not modified», коли список не змінився.
      this.logger.debug({ code: errorCode(error) }, 'todo redraw skipped');
    }
  }
}
