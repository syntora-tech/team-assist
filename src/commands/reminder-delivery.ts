import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { type Bot, type Context, GrammyError } from 'grammy';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { z } from 'zod';

import { AdminRights } from '../admin/admin-rights.service';
import { TopicAllowlist } from '../config/topic-allowlist';
import { PrismaService } from '../db/prisma.service';
import type { Reminder } from '../generated/prisma/client';
import { uk } from '../i18n/uk';
import { acceptParse } from '../reminders/accept-parse';
import { formatWhen, messageLink, participantIds, topicLink } from '../reminders/format';
import { type FireJob, REMINDER_JOBS, type ReminderJobs, type RepeatJob } from '../reminders/jobs';
import { deliveryKeyboard } from '../reminders/keyboards';
import { SeriesService } from '../reminders/series.service';
import { ReminderParser } from '../reminders/parser';
import {
  type DeliveryActionResult,
  RemindersService,
  type RescheduleFrom,
} from '../reminders/reminders.service';
import {
  isSnoozeVariant,
  rescheduleWhenText,
  SNOOZE_VARIANTS,
  snoozeDueAt,
  type SnoozeVariant,
} from '../reminders/snooze';
import { userZone } from '../reminders/zones';
import { BotService } from '../telegram/bot.service';
import { TELEGRAM_BOT } from '../telegram/bot.tokens';
import { errorCode } from '../telegram/errors';
import { ChatGate } from '../telegram/middlewares/chat-gate';
import { explicitReplyOf, replyInThread } from './reply';

/** Запізнення, більше за яке нагадування отримує позначку «запізнено на N хв». */
export const LATE_THRESHOLD_MS = 60_000;
/** Старі callback T12 на вже надісланих повідомленнях – як відповідні варіанти T21. */
const LEGACY_SNOOZE: Readonly<Record<string, SnoozeVariant>> = { snooze1h: '1h', tomorrow: 'tmrw' };

const CALLBACK = new RegExp(
  `^rm:(?:(done|snooze1h|tomorrow)|sn:(${SNOOZE_VARIANTS.join('|')})):([0-9a-f-]{36})$`,
);
const CANCEL_SERIES = /^rm:cs:([0-9a-f-]{36})$/;
const idSchema = z.uuid();
/** Дія з нагадуванням: [Готово] або варіант відкладання. */
export type ReminderAction = { kind: 'done' } | { kind: 'snooze'; variant: SnoozeVariant };

/** Повідомлення нагадування, яке редагуємо після дії: чат (група чи особисті) і id. */
export interface ReminderMessage {
  chatId: number;
  messageId: number;
}

/** Куди доставити нагадування (T23): особисті виконавця або топік, можливо з підказкою /start. */
type Channel = { kind: 'dm'; userId: bigint } | { kind: 'topic'; hintFor: bigint | null };

/** Повідомлення доставки нагадування, якщо воно є: у групі або в особистих виконавця (T23). */
export function deliveryMessageOf(reminder: Reminder): ReminderMessage | null {
  if (reminder.botMessageId === null) {
    return null;
  }
  return {
    chatId: Number(reminder.deliveryChatId ?? reminder.chatId),
    messageId: Number(reminder.botMessageId),
  };
}

/**
 * Telegram не пускає в особисті: людина заблокувала бота (403) або чату з нею вже немає
 * (400 «chat not found», наприклад акаунт видалено) – інакше job повторювався б без кінця.
 */
export function dmUnreachable(error: unknown): boolean {
  return (
    error instanceof GrammyError &&
    (error.error_code === 403 ||
      (error.error_code === 400 && /chat not found/i.test(error.description)))
  );
}

export type ReminderActionOutcome =
  | { ok: true; reminder: Reminder; toast: string }
  | {
      ok: false;
      reason: 'not_found' | 'not_allowed' | 'too_late' | 'already_handled' | 'failed';
      toast: string;
    };

function actionOf(legacy: string | undefined, variant: string | undefined): ReminderAction | null {
  if (legacy === 'done') {
    return { kind: 'done' };
  }
  const resolved = legacy === undefined ? variant : LEGACY_SNOOZE[legacy];
  return resolved !== undefined && isSnoozeVariant(resolved)
    ? { kind: 'snooze', variant: resolved }
    : null;
}

export function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** HTML-згадка: `@username`, інакше посилання tg://user з іменем – щоб прийшло сповіщення. */
export function htmlMention(user: {
  tgId: bigint;
  username: string | null;
  displayName: string | null;
}): string {
  if (user.username) {
    return `@${escapeHtml(user.username)}`;
  }
  const name = escapeHtml(user.displayName ?? String(user.tgId));
  return `<a href="tg://user?id=${user.tgId}">${name}</a>`;
}

/** Запізнення в хвилинах або null, якщо воно не більше за поріг. */
export function lateMinutes(dueAt: Date, scheduledAt: Date | null, now: Date): number | null {
  const expected = Math.max(dueAt.getTime(), scheduledAt?.getTime() ?? 0);
  const late = now.getTime() - expected;
  return late > LATE_THRESHOLD_MS ? Math.round(late / 60_000) : null;
}

/**
 * Доставка нагадувань (`reminder.fire`), повтор через 24 год (`reminder.repeat`), кнопки
 * [Готово] і варіанти відкладання (T21), реплай з новим часом на повідомлення нагадування (T21).
 * Повідомлення не видаляємо – це робить лише MoveService.
 */
@Injectable()
export class ReminderDelivery implements OnModuleInit {
  /** Годинник; тести його підміняють. */
  now: () => Date = () => new Date();

  constructor(
    private readonly botService: BotService,
    @Inject(TELEGRAM_BOT) private readonly bot: Bot,
    private readonly reminders: RemindersService,
    private readonly parser: ReminderParser,
    private readonly prisma: PrismaService,
    private readonly allowlist: TopicAllowlist,
    private readonly rights: AdminRights,
    @Inject(REMINDER_JOBS) private readonly jobs: ReminderJobs,
    private readonly series: SeriesService,
    private readonly chatGate: ChatGate,
    @InjectPinoLogger(ReminderDelivery.name) private readonly logger: PinoLogger,
  ) {}

  onModuleInit(): void {
    this.botService.routes.callbackQuery(CALLBACK, (ctx) => this.handleCallback(ctx));
    this.botService.routes.callbackQuery(CANCEL_SERIES, (ctx) => this.handleCancelSeries(ctx));
    this.chatGate.onPrivateCallback((ctx) => this.handlePrivateCallback(ctx));
    this.botService.routes.on('message', async (ctx, next) => {
      if (!(await this.handleReply(ctx))) {
        await next();
      }
    });
    this.jobs.onFire((job) => this.handleFire(job));
    this.jobs.onRepeat((job) => this.handleRepeat(job));
  }

  async handleFire(job: FireJob): Promise<void> {
    const current = await this.prisma.reminder.findUnique({ where: { id: job.reminderId } });
    if (current?.status !== 'scheduled') {
      if (current?.seriesId != null && (current.status === 'sent' || current.status === 'done')) {
        // Повтор job після доставки (рестарт, помилка нижче): наступне входження серії –
        // ідемпотентно, рівно одне.
        await this.series.ensureNext(current, this.now());
      }
      return;
    }
    if (!this.topicAllowed(current)) {
      // Бот не пише в топіки поза config/topics.yaml.
      if (await this.reminders.cancelScheduled(current.id)) {
        this.logger.info({ reminderId: current.id }, 'reminder cancelled: topic not in config');
      }
      return;
    }
    const reminder = await this.reminders.claimDelivery(job.reminderId, job.jobId);
    if (!reminder) {
      return;
    }
    const now = this.now();
    const late = lateMinutes(reminder.dueAt, job.scheduledAt, now);
    let delivered: { messageId: number; deliveryChatId: bigint | null };
    try {
      delivered = await this.deliver(reminder, await this.channelFor(reminder), 'first', late);
    } catch (error) {
      await this.reminders.releaseDelivery(reminder.id);
      this.logger.warn({ reminderId: reminder.id, code: errorCode(error) }, 'reminder send failed');
      // pg-boss повторить job.
      throw error;
    }
    try {
      await this.reminders.markDelivered(
        reminder,
        BigInt(delivered.messageId),
        now,
        delivered.deliveryChatId,
      );
    } catch (error) {
      // Нагадування вже в чаті: job не повторюємо, щоб не надіслати двічі.
      this.logger.error(
        { reminderId: reminder.id, code: errorCode(error) },
        'reminder delivered, bookkeeping failed',
      );
    }
    this.logger.info(
      { reminderId: reminder.id, lateMinutes: late, dm: delivered.deliveryChatId !== null },
      'reminder sent',
    );
    // T25: наступне входження серії. Помилка – job повториться, доставка не задвоїться
    // (статус уже `sent`), а гілка вгорі створить входження.
    await this.nextOfSeries(reminder, now);
  }

  /** Наступне входження серії; помилку логуємо й прокидаємо – pg-boss повторить job. */
  private async nextOfSeries(reminder: Reminder, now: Date): Promise<void> {
    if (reminder.seriesId === null) {
      return;
    }
    try {
      const next = await this.series.ensureNext(reminder, now);
      if (next) {
        this.logger.info({ reminderId: reminder.id, nextId: next.id }, 'series next occurrence');
      }
    } catch (error) {
      this.logger.error(
        { reminderId: reminder.id, code: errorCode(error) },
        'series next occurrence failed',
      );
      throw error;
    }
  }

  async handleRepeat(job: RepeatJob): Promise<void> {
    const current = await this.prisma.reminder.findUnique({ where: { id: job.reminderId } });
    if (current?.status !== 'sent' || !this.topicAllowed(current)) {
      return;
    }
    const reminder = await this.reminders.claimRepeat(job.reminderId, job.botMessageId);
    if (!reminder) {
      return;
    }
    // Тим самим каналом, що й перше повідомлення (T23).
    const channel: Channel =
      reminder.deliveryChatId === null
        ? { kind: 'topic', hintFor: null }
        : { kind: 'dm', userId: reminder.deliveryChatId };
    let delivered: { messageId: number; deliveryChatId: bigint | null };
    try {
      delivered = await this.deliver(reminder, channel, 'repeat', null);
    } catch (error) {
      // Повтор лише один: невдалу спробу не повторюємо, кнопки першого повідомлення працюють.
      this.logger.warn(
        { reminderId: reminder.id, code: errorCode(error) },
        'reminder repeat send failed',
      );
      return;
    }
    await this.reminders.attachRepeatMessage(
      reminder.id,
      BigInt(delivered.messageId),
      delivered.deliveryChatId,
    );
    try {
      await this.bot.api.editMessageReplyMarkup(
        Number(reminder.deliveryChatId ?? reminder.chatId),
        Number(job.botMessageId),
      );
    } catch (error) {
      this.logger.warn(
        { reminderId: reminder.id, code: errorCode(error) },
        'reminder old buttons not removed',
      );
    }
    this.logger.info({ reminderId: reminder.id }, 'reminder repeated');
  }

  async handleCallback(ctx: Context): Promise<void> {
    const action = actionOf(ctx.match?.[1], ctx.match?.[2]);
    const parsedId = idSchema.safeParse(ctx.match?.[3]);
    const chatId = ctx.chat?.id;
    const actor = ctx.from?.id;
    if (!action || !parsedId.success || chatId === undefined || actor === undefined) {
      await ctx.answerCallbackQuery({ text: uk.reminders.toasts.notFound });
      return;
    }
    const messageId = ctx.callbackQuery?.message?.message_id;
    const outcome = await this.act(parsedId.data, chatId, actor, action, {
      from: ['sent'],
      messageToEdit: () => (messageId === undefined ? null : { chatId, messageId }),
    });
    await ctx.answerCallbackQuery({ text: outcome.toast });
  }

  /**
   * Ті самі кнопки під нагадуванням в особистих (T23). Права й перехід – як у групі: чат
   * нагадування беремо з БД, редагуємо повідомлення в особистих.
   */
  async handlePrivateCallback(ctx: Context): Promise<boolean> {
    const seriesMatch = CANCEL_SERIES.exec(ctx.callbackQuery?.data ?? '');
    if (seriesMatch) {
      // [Скасувати серію] під входженням в особистих (T25).
      const parsed = idSchema.safeParse(seriesMatch[1]);
      const found = parsed.success
        ? await this.prisma.reminder.findUnique({ where: { id: parsed.data } })
        : null;
      if (!found || !this.topicAllowed(found) || ctx.chat === undefined || !ctx.from) {
        await ctx.answerCallbackQuery({ text: uk.reminders.toasts.notFound });
        return true;
      }
      await this.cancelSeriesFromMessage(
        ctx,
        found.id,
        Number(found.chatId),
        ctx.from.id,
        ctx.chat.id,
      );
      return true;
    }
    const match = CALLBACK.exec(ctx.callbackQuery?.data ?? '');
    if (!match) {
      return false;
    }
    const action = actionOf(match[1], match[2]);
    const parsedId = idSchema.safeParse(match[3]);
    const privateChatId = ctx.chat?.id;
    const actor = ctx.from?.id;
    const reminder = parsedId.success
      ? await this.prisma.reminder.findUnique({ where: { id: parsedId.data } })
      : null;
    // Топік прибрали з config/topics.yaml – кнопки в особистих теж не працюють, як у групі.
    if (
      !action ||
      !reminder ||
      !this.topicAllowed(reminder) ||
      privateChatId === undefined ||
      actor === undefined
    ) {
      await ctx.answerCallbackQuery({ text: uk.reminders.toasts.notFound });
      return true;
    }
    const messageId = ctx.callbackQuery?.message?.message_id;
    const outcome = await this.act(reminder.id, Number(reminder.chatId), actor, action, {
      from: ['sent'],
      messageToEdit: () => (messageId === undefined ? null : { chatId: privateChatId, messageId }),
    });
    await ctx.answerCallbackQuery({ text: outcome.toast });
    return true;
  }

  /**
   * Готово чи відкладання – спільний перехід для кнопок доставленого нагадування (T12/T21) і
   * кнопок `/todo` (T22): права (виконавець, автор, адмін), новий `due_at` у зоні виконавця,
   * перехід у `RemindersService`, повідомлення нагадування «✓ готово» або «⏰ Перенесено на …».
   * Повертає текст тосту; відповідає на callback той, хто викликав.
   */
  async act(
    id: string,
    chatId: number,
    actor: number,
    action: ReminderAction,
    options: {
      /** З яких статусів дозволено перехід. */
      from: readonly RescheduleFrom[];
      /** Яке повідомлення нагадування редагувати; null – жодне. Отримує стан до дії. */
      messageToEdit: (before: Reminder) => ReminderMessage | null;
    },
  ): Promise<ReminderActionOutcome> {
    const found = await this.reminders.findInChat(id, BigInt(chatId));
    if (!found) {
      return { ok: false, reason: 'not_found', toast: uk.reminders.toasts.notFound };
    }
    if (!(await this.mayAct(found, chatId, actor))) {
      return {
        ok: false,
        reason: 'not_allowed',
        toast: uk.reminders.delivery.toasts.notAllowed,
      };
    }

    if (!(options.from as readonly string[]).includes(found.status)) {
      // Уже закрите чи перенесене – «вже оброблено», навіть для старої [Сьогодні 18:00].
      return { ok: false, reason: 'already_handled', toast: uk.reminders.toasts.alreadyHandled };
    }
    const now = this.now();
    const zone = await this.assigneeZone(found);
    let dueAt: Date | null = null;
    if (action.kind === 'snooze') {
      dueAt = snoozeDueAt(action.variant, now, zone);
      if (dueAt === null) {
        // [Сьогодні 18:00] на старому повідомленні вже після 18:00.
        return {
          ok: false,
          reason: 'too_late',
          toast: uk.reminders.delivery.toasts.tooLateToday,
        };
      }
    }
    let result: DeliveryActionResult;
    try {
      if (action.kind === 'done' && found.status === 'scheduled' && found.seriesId !== null) {
        // T25: [✓ N] до доставки – job входження знімається, тож наступне створюємо заздалегідь;
        // не вийшло – дія не відбувається, серія не зупиняється мовчки.
        await this.series.ensureNext(found, now);
      }
      result =
        dueAt === null
          ? await this.reminders.complete(id, BigInt(chatId), options.from)
          : await this.reminders.reschedule(id, BigInt(chatId), dueAt, options.from);
    } catch (error) {
      this.logger.error({ reminderId: id, code: errorCode(error) }, 'reminder action failed');
      return { ok: false, reason: 'failed', toast: uk.reminders.toasts.failed };
    }
    if (!result.ok) {
      return result.reason === 'not_found'
        ? { ok: false, reason: 'not_found', toast: uk.reminders.toasts.notFound }
        : { ok: false, reason: 'already_handled', toast: uk.reminders.toasts.alreadyHandled };
    }

    const when = `${formatWhen(result.reminder.dueAt, zone)} (${zone})`;
    const message = options.messageToEdit(found);
    if (message !== null) {
      await this.editResult(
        result.reminder,
        message.chatId,
        message.messageId,
        action.kind === 'done' ? null : when,
      );
    }
    if (action.kind === 'done' && found.status === 'sent' && result.reminder.seriesId !== null) {
      // [Готово] на доставленому: наступне вже створила доставка, виклик ідемпотентний.
      try {
        await this.series.ensureNext(result.reminder, now);
      } catch (error) {
        this.logger.error(
          { reminderId: id, code: errorCode(error) },
          'series next occurrence failed',
        );
      }
    }
    this.logger.info({ reminderId: id, status: result.reminder.status }, 'reminder action');
    return {
      ok: true,
      reminder: result.reminder,
      toast:
        action.kind === 'done'
          ? uk.reminders.delivery.toasts.done
          : uk.reminders.delivery.toasts.snoozed(when),
    };
  }

  /** [Скасувати серію] під доставленим входженням у групі (T25). */
  async handleCancelSeries(ctx: Context): Promise<void> {
    const parsedId = idSchema.safeParse(ctx.match?.[1]);
    const chatId = ctx.chat?.id;
    const actor = ctx.from?.id;
    if (!parsedId.success || chatId === undefined || actor === undefined) {
      await ctx.answerCallbackQuery({ text: uk.reminders.toasts.notFound });
      return;
    }
    await this.cancelSeriesFromMessage(ctx, parsedId.data, chatId, actor, chatId);
  }

  /**
   * Скасовує серію і оновлює кнопки повідомлення доставки (у групі чи в особистих): входження
   * лишається як є – якщо воно ще `sent`, кнопки T21 працюють далі, без серії.
   */
  private async cancelSeriesFromMessage(
    ctx: Context,
    id: string,
    chatId: number,
    actor: number,
    messageChatId: number,
  ): Promise<void> {
    const messageId = ctx.callbackQuery?.message?.message_id;
    const outcome = await this.cancelSeries(id, chatId, actor);
    await ctx.answerCallbackQuery({ text: outcome.toast });
    if (!outcome.ok || messageId === undefined) {
      return;
    }
    const reminder = outcome.reminder;
    try {
      await this.bot.api.editMessageReplyMarkup(messageChatId, messageId, {
        ...(reminder.status === 'sent'
          ? {
              reply_markup: deliveryKeyboard(
                reminder.id,
                this.now(),
                await this.assigneeZone(reminder),
              ),
            }
          : {}),
      });
    } catch (error) {
      this.logger.warn({ reminderId: reminder.id, code: errorCode(error) }, 'series buttons stale');
    }
  }

  /**
   * Скасування серії з входження `id` – для доставленого входження і `/todo` (T25).
   * Права – як у T12: виконавець, автор, другий учасник, адмін.
   */
  async cancelSeries(id: string, chatId: number, actor: number): Promise<ReminderActionOutcome> {
    const found = await this.reminders.findInChat(id, BigInt(chatId));
    if (!found || found.seriesId === null) {
      return { ok: false, reason: 'not_found', toast: uk.reminders.toasts.notFound };
    }
    if (!(await this.mayAct(found, chatId, actor))) {
      return { ok: false, reason: 'not_allowed', toast: uk.reminders.delivery.toasts.notAllowed };
    }
    let result;
    try {
      result = await this.series.cancel(id, BigInt(chatId), this.now());
    } catch (error) {
      this.logger.error({ reminderId: id, code: errorCode(error) }, 'series cancel failed');
      return { ok: false, reason: 'failed', toast: uk.reminders.toasts.failed };
    }
    if (!result.ok) {
      return result.reason === 'not_found'
        ? { ok: false, reason: 'not_found', toast: uk.reminders.toasts.notFound }
        : {
            ok: false,
            reason: 'already_handled',
            toast: uk.reminders.series.toasts.alreadyCancelled,
          };
    }
    this.logger.info(
      { reminderId: id, seriesId: result.series.id, cancelled: result.cancelled.length },
      'series cancelled',
    );
    const reminder = await this.reminders.findInChat(id, BigInt(chatId));
    return { ok: true, reminder: reminder ?? found, toast: uk.reminders.series.toasts.cancelled };
  }

  /**
   * Реплай на повідомлення бота з нагадуванням (`bot_message_id`) – перенесення на новий час (T21).
   * false – це не реплай на нагадування, оновлення йде далі. Класифікатор такі реплаї пропускає
   * сам (ClassifierService), тож пропозицій перенесення й автонагадувань з них немає.
   */
  async handleReply(ctx: Context): Promise<boolean> {
    const message = ctx.message;
    const reply = message ? explicitReplyOf(message) : null;
    const from = ctx.from;
    const text = message?.text;
    if (!message || !reply || !from || text === undefined || reply.from?.id !== ctx.me.id) {
      return false;
    }
    if (message.entities?.some((e) => e.type === 'bot_command' && e.offset === 0)) {
      return false;
    }
    const chatId = BigInt(message.chat.id);
    const reminder = await this.prisma.reminder.findFirst({
      // Повідомлення в особистих (T23) має свою нумерацію – його id у групі нічого не означає.
      where: {
        chatId,
        botMessageId: BigInt(reply.message_id),
        deliveryChatId: null,
        status: { not: 'proposed' },
      },
    });
    if (!reminder) {
      return false;
    }
    if (!(await this.mayAct(reminder, message.chat.id, from.id))) {
      // Стороння людина: нагадування не змінюємо і не відповідаємо, щоб не шуміти.
      this.logger.info({ reminderId: reminder.id }, 'reminder reply ignored: not allowed');
      return true;
    }
    const answer = (reason: string) =>
      ctx.api.sendMessage(message.chat.id, reason, replyInThread(message));
    if (reminder.status === 'done' || reminder.status === 'cancelled') {
      await answer(uk.reminders.delivery.reply.closed);
      return true;
    }

    const now = this.now();
    const { zone: writerZone } = await userZone(this.prisma, BigInt(from.id), chatId);
    const topic = await this.prisma.topic.findFirst({
      where: { chatId, threadId: reminder.threadId },
      select: { llmExcluded: true },
    });
    const parsed = acceptParse(
      await this.parser.parse({
        text: rescheduleWhenText(text),
        now,
        timezone: writerZone,
        chatId,
        // Топік без запису в БД – без LLM, як у /remind.
        llmExcluded: topic?.llmExcluded ?? true,
      }),
    );
    if (!parsed.ok) {
      const { reply: texts } = uk.reminders.delivery;
      await answer(
        parsed.error.code === 'past'
          ? texts.past
          : parsed.error.code === 'too_far'
            ? texts.tooFar
            : texts.unparsed,
      );
      return true;
    }

    let result: DeliveryActionResult;
    try {
      result = await this.reminders.reschedule(reminder.id, chatId, parsed.reminder.dueAt, [
        'sent',
        'scheduled',
      ]);
    } catch (error) {
      this.logger.error(
        { reminderId: reminder.id, code: errorCode(error) },
        'reminder reply failed',
      );
      await answer(uk.reminders.delivery.reply.failed);
      return true;
    }
    if (!result.ok) {
      await answer(uk.reminders.delivery.reply.closed);
      return true;
    }
    const zone = await this.assigneeZone(result.reminder);
    const when = `${formatWhen(result.reminder.dueAt, zone)} (${zone})`;
    await this.editResult(result.reminder, message.chat.id, reply.message_id, when);
    this.logger.info({ reminderId: reminder.id }, 'reminder rescheduled by reply');
    return true;
  }

  /**
   * Повідомлення нагадування після дії: «✓ готово» (`when` null) або «⏰ Перенесено на …».
   * `chatId` > 0 – особисті виконавця (T23), там текст доставки в особисті.
   */
  private async editResult(
    reminder: Reminder,
    chatId: number,
    messageId: number,
    when: string | null,
  ): Promise<void> {
    const delivery =
      chatId > 0
        ? await this.dmText(reminder, 'first')
        : await this.deliveryText(reminder, uk.reminders.delivery.text);
    const edited =
      when === null
        ? uk.reminders.delivery.done(delivery)
        : uk.reminders.delivery.snoozed(delivery, escapeHtml(when));
    try {
      // Без reply_markup – кнопки прибираються.
      await this.bot.api.editMessageText(chatId, messageId, edited, { parse_mode: 'HTML' });
    } catch (error) {
      this.logger.warn({ reminderId: reminder.id, code: errorCode(error) }, 'reminder edit failed');
    }
  }

  /** Виконавець, автор, другий учасник домовленості (T19.2) або адмін групи. */
  async mayAct(reminder: Reminder, chatId: number, actor: number): Promise<boolean> {
    const actorId = BigInt(actor);
    if (
      actorId === reminder.creatorId ||
      actorId === reminder.assigneeId ||
      actorId === reminder.partnerId
    ) {
      return true;
    }
    return this.rights.isAdmin(chatId, actor);
  }

  private topicAllowed(reminder: Reminder): boolean {
    return this.allowlist.allows(
      Number(reminder.chatId),
      reminder.threadId === null ? null : Number(reminder.threadId),
    );
  }

  /** Зона виконавця: /tz, інакше зона чату (T19). */
  async assigneeZone(reminder: Reminder): Promise<string> {
    const assigneeId = reminder.assigneeId ?? reminder.creatorId;
    return (await userZone(this.prisma, assigneeId, reminder.chatId)).zone;
  }

  private async deliveryText(
    reminder: Reminder,
    template: (who: string, text: string) => string,
  ): Promise<string> {
    // Виконавець; для домовленості T19.2 – обидва учасники.
    const ids = participantIds(reminder);
    const users = await this.prisma.user.findMany({ where: { tgId: { in: ids } } });
    const byId = new Map(users.map((user) => [user.tgId, user]));
    const names = ids.map((tgId) =>
      htmlMention(byId.get(tgId) ?? { tgId, username: null, displayName: null }),
    );
    return template(uk.autoReminders.people(names), escapeHtml(reminder.text));
  }

  /**
   * Канал першої доставки (T23): особисті, якщо виконавець (без `assignee` – автор) обрав
   * `/delivery dm` і писав боту `/start`; інакше топік, а тим, хто обрав dm без `/start`, –
   * одноразова підказка. Домовленості T19.2 стосуються двох людей – завжди в топік.
   */
  private async channelFor(reminder: Reminder): Promise<Channel> {
    if (reminder.partnerId !== null) {
      return { kind: 'topic', hintFor: null };
    }
    const userId = reminder.assigneeId ?? reminder.creatorId;
    const user = await this.prisma.user.findUnique({
      where: { tgId: userId },
      select: { delivery: true, dmStartedAt: true, dmHintShownAt: true },
    });
    if (user?.delivery !== 'dm') {
      return { kind: 'topic', hintFor: null };
    }
    if (user.dmStartedAt !== null) {
      return { kind: 'dm', userId };
    }
    return { kind: 'topic', hintFor: user.dmHintShownAt === null ? userId : null };
  }

  /**
   * Надсилає нагадування в канал. DM не дійшов (403 – людина заблокувала бота; 400 chat not
   * found) – позначку `/start` скидаємо і доставляємо в топік. Інші помилки – назовні.
   */
  private async deliver(
    reminder: Reminder,
    channel: Channel,
    kind: 'first' | 'repeat',
    late: number | null,
  ): Promise<{ messageId: number; deliveryChatId: bigint | null }> {
    const lateLine = late === null ? '' : `\n${uk.reminders.delivery.late(late)}`;
    let target = channel;
    if (target.kind === 'dm') {
      const keyboard = await this.keyboardFor(reminder);
      try {
        const sent = await this.bot.api.sendMessage(
          Number(target.userId),
          `${await this.dmText(reminder, kind)}${lateLine}`,
          {
            parse_mode: 'HTML',
            reply_markup: keyboard,
            link_preview_options: { is_disabled: true },
          },
        );
        return { messageId: sent.message_id, deliveryChatId: target.userId };
      } catch (error) {
        if (!dmUnreachable(error)) {
          throw error;
        }
        await this.prisma.user.updateMany({
          where: { tgId: target.userId },
          data: { dmStartedAt: null },
        });
        this.logger.warn(
          { reminderId: reminder.id, userId: String(target.userId), code: errorCode(error) },
          'reminder dm unreachable, falling back to topic',
        );
        target = await this.channelFor(reminder);
      }
    }
    // Підказка одноразова: спершу атомарно «бронюємо» її, щоб два одночасні нагадування не
    // показали її двічі.
    const hintFor = target.kind === 'topic' ? target.hintFor : null;
    const withHint =
      hintFor !== null &&
      (
        await this.prisma.user.updateMany({
          where: { tgId: hintFor, dmHintShownAt: null },
          data: { dmHintShownAt: this.now() },
        })
      ).count > 0;
    const template = kind === 'first' ? uk.reminders.delivery.text : uk.reminders.delivery.repeat;
    let text = `${await this.deliveryText(reminder, template)}${lateLine}`;
    if (withHint) {
      const bot = this.botUsername();
      text = `${text}\n\n${uk.reminders.delivery.dmHint(bot === null ? null : escapeHtml(bot))}`;
    }
    const messageId = await this.send(reminder, text);
    return { messageId, deliveryChatId: null };
  }

  /** Текст нагадування в особистих: текст, хто поставив, посилання на джерело в групі. */
  private async dmText(reminder: Reminder, kind: 'first' | 'repeat'): Promise<string> {
    const creator = await this.prisma.user.findUnique({ where: { tgId: reminder.creatorId } });
    const from = htmlMention(
      creator ?? { tgId: reminder.creatorId, username: null, displayName: null },
    );
    const link =
      reminder.sourceMessageId === null
        ? topicLink(reminder.chatId, reminder.threadId)
        : messageLink(reminder.chatId, reminder.threadId, reminder.sourceMessageId);
    const template = kind === 'first' ? uk.reminders.delivery.dm : uk.reminders.delivery.dmRepeat;
    return template(escapeHtml(reminder.text), from, escapeHtml(link));
  }

  /** username бота для підказки про /start; null, якщо бот ще не ініціалізований. */
  private botUsername(): string | null {
    try {
      return this.bot.botInfo.username ?? null;
    } catch {
      return null;
    }
  }

  /** У топік нагадування реплаєм на джерело; якщо його вже немає – просто в топік. */
  private async send(reminder: Reminder, text: string): Promise<number> {
    const keyboard = await this.keyboardFor(reminder);
    const sent = await this.bot.api.sendMessage(Number(reminder.chatId), text, {
      parse_mode: 'HTML',
      reply_markup: keyboard,
      ...(reminder.threadId === null ? {} : { message_thread_id: Number(reminder.threadId) }),
      ...(reminder.sourceMessageId === null
        ? {}
        : {
            reply_parameters: {
              message_id: Number(reminder.sourceMessageId),
              allow_sending_without_reply: true,
            },
          }),
    });
    return sent.message_id;
  }

  /** Кнопки доставки (T12/T21); для входження активної серії – ще [Скасувати серію] (T25). */
  private async keyboardFor(reminder: Reminder) {
    return deliveryKeyboard(reminder.id, this.now(), await this.assigneeZone(reminder), {
      series: (await this.series.ruleText(reminder.seriesId, { activeOnly: true })) !== null,
    });
  }
}
