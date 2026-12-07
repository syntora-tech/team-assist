import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { type Bot, type CommandContext, type Context, InlineKeyboard } from 'grammy';
import type { Message } from 'grammy/types';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { z } from 'zod';

import { PrismaService } from '../db/prisma.service';
import type { Reminder } from '../generated/prisma/client';
import { uk } from '../i18n/uk';
import { acceptParse } from '../reminders/accept-parse';
import { AutoRemindersService } from '../reminders/auto-reminders.service';
import { formatWhen, mention } from '../reminders/format';
import { REMINDER_JOBS, type ReminderJob, type ReminderJobs } from '../reminders/jobs';
import { ReminderParser, type ReminderParseError } from '../reminders/parser';
import { formatRule, parseRecurrence, ruleOf } from '../reminders/recurrence';
import { SeriesService } from '../reminders/series.service';
import { restoreMentions, withMentionTokens } from '../reminders/text-mentions';
import { EXPLICIT_REMIND_START, explicitRemindArgs } from '../reminders/time-markers';
import { userZone } from '../reminders/zones';
import { type ProposalActionResult, RemindersService } from '../reminders/reminders.service';
import { BotService } from '../telegram/bot.service';
import { TELEGRAM_BOT } from '../telegram/bot.tokens';
import { errorCode } from '../telegram/errors';
import { threadIdOf } from '../telegram/thread';
import { explicitReplyOf, replyInThread } from './reply';

/** Скільки символів повідомлення-джерела бере `/remind` реплаєм. */
export const REPLY_TEXT_LIMIT = 100;
/** Довший текст нагадування обрізаємо, щоб підтвердження вмістилося в повідомлення Telegram. */
export const REMINDER_TEXT_LIMIT = 1_000;

// Поріг і фільтр впевненості тепер спільні з автодетектом T13.
export { acceptParse, REMIND_MIN_CONFIDENCE } from '../reminders/accept-parse';
// Кнопка [⏰ Нагадати] для клавіатури пропозиції перенесення (T06): той самий callback `rm:ok`.
export { remindButton } from '../reminders/keyboards';

const CALLBACK = /^rm:(ok|cancel):([0-9a-f-]{36})$/;
const callbackSchema = z.object({ action: z.enum(['ok', 'cancel']), id: z.uuid() });

export function confirmKeyboard(reminderId: string): InlineKeyboard {
  return new InlineKeyboard()
    .text(uk.reminders.buttons.ok, `rm:ok:${reminderId}`)
    .text(uk.reminders.buttons.cancel, `rm:cancel:${reminderId}`);
}

function parseErrorText(error: ReminderParseError): string {
  switch (error.code) {
    case 'unparsed':
      return uk.reminders.unparsed;
    case 'past':
      return uk.reminders.past;
    case 'too_far':
      return uk.reminders.tooFar;
    case 'unknown_user':
      return uk.reminders.unknownUser(error.username);
  }
}

/** Перші `limit` символів (кодових точок, щоб не різати емодзі). */
function firstChars(text: string, limit: number): string {
  return Array.from(text).slice(0, limit).join('').trim();
}

/** `/remind`, кнопки `rm:ok` / `rm:cancel` і автоскасування непідтверджених. */
@Injectable()
export class RemindCommand implements OnModuleInit {
  constructor(
    private readonly botService: BotService,
    @Inject(TELEGRAM_BOT) private readonly bot: Bot,
    private readonly reminders: RemindersService,
    private readonly parser: ReminderParser,
    private readonly prisma: PrismaService,
    @Inject(REMINDER_JOBS) private readonly jobs: ReminderJobs,
    private readonly autoReminders: AutoRemindersService,
    private readonly series: SeriesService,
    @InjectPinoLogger(RemindCommand.name) private readonly logger: PinoLogger,
  ) {}

  onModuleInit(): void {
    this.botService.routes.command('remind', (ctx) => this.handleRemind(ctx));
    // «Нагадай мені …» / «нагадай @user …» на початку повідомлення – як /remind (T19).
    this.botService.routes.hears(EXPLICIT_REMIND_START, async (ctx, next) => {
      if (!ctx.message) {
        await next();
        return;
      }
      await this.handleExplicit(ctx);
    });
    this.botService.routes.callbackQuery(CALLBACK, (ctx) => this.handleCallback(ctx));
    this.jobs.onExpire((job) => this.handleExpire(job));
  }

  async handleRemind(ctx: CommandContext<Context>): Promise<void> {
    // Аргументи – текст після команди, як ctx.match, але з токенами згадок без @ (T28).
    await this.remind(ctx, (text) => text.replace(/^\/\S+\s*/, ''));
  }

  /** «Нагадай …» у звичайному тексті: без порогів і пропозиції, одразу підтвердження. */
  async handleExplicit(ctx: Context): Promise<void> {
    await this.remind(ctx, explicitRemindArgs);
  }

  /** `argsOf` дістає аргументи з тексту повідомлення; null – це не команда нагадування. */
  private async remind(ctx: Context, argsOf: (text: string) => string | null): Promise<void> {
    const message = ctx.message;
    const from = ctx.from;
    if (!message || !from) {
      return;
    }
    const { text: tokenized, mentions } = withMentionTokens(
      message.text ?? message.caption ?? '',
      message.entities ?? message.caption_entities,
    );
    const rawArgs = argsOf(tokenized);
    if (rawArgs === null) {
      return;
    }
    const say = (text: string, keyboard?: InlineKeyboard) =>
      ctx.api.sendMessage(message.chat.id, text, {
        ...replyInThread(message),
        ...(keyboard ? { reply_markup: keyboard } : {}),
      });

    const args = rawArgs.trim();
    if (args === '') {
      await say(uk.reminders.usage);
      return;
    }

    const chatId = BigInt(message.chat.id);
    const thread = threadIdOf(message);
    const threadId = thread === null ? null : BigInt(thread);
    const now = new Date();
    const { zone: timezone } = await userZone(this.prisma, BigInt(from.id), chatId);

    // T25: «щопонеділка о 10 …», «every пн 10:00 …», «кожного 1-го числа …» – без LLM.
    const recurrence = parseRecurrence(args);
    if (recurrence) {
      if (!recurrence.ok) {
        await say(uk.reminders.series.invalid);
        return;
      }
      const { rule, assignee: rawAssignee, text: ruleText } = recurrence.recurrence;
      const assignee = await this.parser.resolveAssignee(chatId, rawAssignee, mentions);
      if (!assignee.ok) {
        await say(parseErrorText(assignee.error));
        return;
      }
      const text = await this.reminderText(message, restoreMentions(ruleText, mentions), say);
      if (text === null) {
        return;
      }
      const { reminder } = await this.series.propose(
        {
          chatId,
          threadId,
          sourceMessageId: BigInt(explicitReplyOf(message)?.message_id ?? message.message_id),
          creatorId: BigInt(from.id),
          assigneeId: assignee.assignee.kind === 'me' ? BigInt(from.id) : assignee.assignee.tgId,
          text,
        },
        rule,
        timezone,
        now,
      );
      const sent = await say(await this.confirmationText(reminder), confirmKeyboard(reminder.id));
      await this.reminders.attachBotMessage(reminder.id, BigInt(sent.message_id));
      this.logger.info(
        { reminderId: reminder.id, seriesId: reminder.seriesId, textLength: text.length },
        'reminder series proposed',
      );
      return;
    }
    const topic = await this.prisma.topic.findFirst({ where: { chatId, threadId } });

    const result = acceptParse(
      await this.parser.parse({
        text: args,
        now,
        timezone,
        chatId,
        // Топік без запису в БД – без LLM: так безпечніше.
        llmExcluded: topic?.llmExcluded ?? true,
        mentions,
      }),
    );
    if (!result.ok) {
      await say(parseErrorText(result.error));
      return;
    }

    const reply = explicitReplyOf(message);
    const text = await this.reminderText(
      message,
      restoreMentions(result.reminder.text, mentions),
      say,
    );
    if (text === null) {
      return;
    }

    const assignee = result.reminder.assignee;
    const reminder = await this.reminders.propose(
      {
        chatId,
        threadId,
        sourceMessageId: BigInt(reply ? reply.message_id : message.message_id),
        creatorId: BigInt(from.id),
        assigneeId: assignee.kind === 'me' ? BigInt(from.id) : assignee.tgId,
        text,
        dueAt: result.reminder.dueAt,
      },
      now,
    );
    const sent = await say(await this.confirmationText(reminder), confirmKeyboard(reminder.id));
    await this.reminders.attachBotMessage(reminder.id, BigInt(sent.message_id));
    this.logger.info(
      { reminderId: reminder.id, source: result.reminder.source, textLength: text.length },
      'reminder proposed',
    );
  }

  /**
   * Текст нагадування: реплаєм – перші 100 символів повідомлення-джерела, інакше – текст після
   * часу. null – тексту немає, підказку вже надіслано.
   */
  private async reminderText(
    message: Message,
    parsedText: string,
    say: (text: string) => Promise<unknown>,
  ): Promise<string | null> {
    const reply = explicitReplyOf(message);
    if (reply) {
      const text = firstChars(reply.text ?? reply.caption ?? '', REPLY_TEXT_LIMIT);
      if (text === '') {
        await say(uk.reminders.emptyReply);
        return null;
      }
      return text;
    }
    const text = firstChars(parsedText, REMINDER_TEXT_LIMIT);
    if (text === '') {
      await say(uk.reminders.usage);
      return null;
    }
    return text;
  }

  async handleCallback(ctx: Context): Promise<void> {
    const parsed = callbackSchema.safeParse({
      action: ctx.match?.[1],
      id: ctx.match?.[2],
    });
    const chatId = ctx.chat?.id;
    const actor = ctx.from?.id;
    if (!parsed.success || chatId === undefined || actor === undefined) {
      await ctx.answerCallbackQuery({ text: uk.reminders.toasts.notFound });
      return;
    }
    const { action, id } = parsed.data;
    let result: ProposalActionResult;
    try {
      result =
        action === 'ok'
          ? await this.reminders.confirm(id, BigInt(chatId), BigInt(actor))
          : await this.reminders.cancel(id, BigInt(chatId), BigInt(actor));
    } catch (error) {
      this.logger.error({ reminderId: id, code: errorCode(error) }, 'reminder proposal failed');
      await ctx.answerCallbackQuery({ text: uk.reminders.toasts.failed });
      return;
    }

    if (!result.ok) {
      const toasts = {
        not_found: uk.reminders.toasts.notFound,
        not_allowed: uk.reminders.toasts.notAllowed,
        already_handled: uk.reminders.toasts.alreadyHandled,
      } as const;
      await ctx.answerCallbackQuery({ text: toasts[result.reason] });
      return;
    }
    // Пропозиція автодетекту (T13) лишає свій текст «⏰ Нагадати …?».
    const confirmation =
      result.reminder.origin === 'auto'
        ? await this.autoReminders.proposalText(result.reminder)
        : await this.confirmationText(result.reminder);
    if (action === 'cancel') {
      // T25: непідтверджена серія закривається разом із першим входженням.
      await this.series.closeUnconfirmed(result.reminder, new Date());
    }
    await ctx.answerCallbackQuery({
      text: action === 'ok' ? uk.reminders.toasts.scheduled : uk.reminders.toasts.cancelled,
    });
    await this.editConfirmation(
      result.reminder,
      action === 'ok' ? uk.reminders.scheduled(confirmation) : uk.reminders.cancelled(confirmation),
    );
    this.logger.info(
      { reminderId: id, status: result.reminder.status },
      'reminder proposal handled',
    );
  }

  async handleExpire(job: ReminderJob): Promise<void> {
    const reminder = await this.reminders.expire(job.reminderId);
    if (!reminder) {
      return;
    }
    await this.series.closeUnconfirmed(reminder, new Date());
    this.logger.info(
      { reminderId: reminder.id, origin: reminder.origin },
      'reminder proposal expired',
    );
    // Автодетект (T13): 2 год без відповіді. Повідомлення не видаляємо – це робить лише MoveService.
    // Кнопка [⏰ Нагадати] у пропозиції перенесення не має власного повідомлення (bot_message_id null).
    const text =
      reminder.origin === 'auto'
        ? uk.autoReminders.expired(await this.autoReminders.proposalText(reminder))
        : uk.reminders.expired(await this.confirmationText(reminder));
    await this.editConfirmation(reminder, text);
  }

  /**
   * «Нагадаю @marta пт, 5 груд., 10:00 (Europe/Lisbon): …» у зоні виконавця. Серія (T25) –
   * «🔁 Нагадуватиму @marta щопонеділка о 10:00 (зона автора правила): …, найближче – …».
   */
  private async confirmationText(reminder: Reminder): Promise<string> {
    const assigneeId = reminder.assigneeId ?? reminder.creatorId;
    const assignee = await this.prisma.user.findUnique({ where: { tgId: assigneeId } });
    const series = reminder.seriesId === null ? null : await this.series.find(reminder.seriesId);
    if (series) {
      const who = mention(assignee ?? { tgId: assigneeId, username: null, displayName: null });
      const rule = ruleOf(series);
      return uk.reminders.series.confirm(
        who,
        rule ? formatRule(rule) : '',
        series.timezone,
        formatWhen(reminder.dueAt, series.timezone),
        reminder.text,
      );
    }
    const { zone } = await userZone(this.prisma, assigneeId, reminder.chatId);
    const who = mention(assignee ?? { tgId: assigneeId, username: null, displayName: null });
    return uk.reminders.confirm(who, formatWhen(reminder.dueAt, zone), zone, reminder.text);
  }

  /** Новий текст підтвердження без кнопок. Повідомлення не видаляємо – це робить лише MoveService. */
  private async editConfirmation(reminder: Reminder, text: string): Promise<void> {
    if (reminder.botMessageId === null) {
      return;
    }
    try {
      await this.bot.api.editMessageText(
        Number(reminder.chatId),
        Number(reminder.botMessageId),
        text,
      );
    } catch (error) {
      this.logger.warn(
        { reminderId: reminder.id, code: errorCode(error) },
        'reminder confirmation edit failed',
      );
    }
  }
}
