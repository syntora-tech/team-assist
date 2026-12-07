import { Inject, Injectable } from '@nestjs/common';
import { type Bot, InlineKeyboard } from 'grammy';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';

import type { ConsentCandidate, ConsentHandler } from '../classifier/commitment';
import { PrismaService } from '../db/prisma.service';
import type { Reminder } from '../generated/prisma/client';
import { uk } from '../i18n/uk';
import { TELEGRAM_BOT } from '../telegram/bot.tokens';
import { errorCode } from '../telegram/errors';
import { acceptParse } from './accept-parse';
import { classifyConsentReply, CONSENT_REACTIONS, isConsent } from './consent-words';
import { formatShort, mention, participantIds } from './format';
import { ReminderParser } from './parser';
import { type ConsentTransition, RemindersService } from './reminders.service';
import { userZone } from './zones';

/** Наступне повідомлення того, від кого чекаємо згоди, рахується лише стільки часу. */
export const CONSENT_NEXT_MESSAGE_MS = 30 * 60 * 1_000;

/** Реакція на повідомлення з журналу (T19.2). */
export interface ConsentReaction {
  chatId: number;
  messageId: number;
  userId: number;
  /** Емодзі, яких не було в `old_reaction`. */
  added: readonly string[];
  now: Date;
}

/** [Скасувати] під домовленістю. Натиснути може будь-хто з учасників. */
export function agreedKeyboard(reminderId: string): InlineKeyboard {
  return new InlineKeyboard().text(uk.autoReminders.buttons.cancel, `rm:drop:${reminderId}`);
}

/**
 * Згода другої людини на синк чи обіцянку (T19.2): реплай, наступне повідомлення протягом 30 хв
 * або реакція. Відмова – тихо скасувати; контрпропозиція – новий час і чекаємо згоди іншого.
 * Після згоди – одразу `scheduled` і «⏰ Нагадаю @a і @b …» з [Скасувати]. Тексти – не в лог.
 */
@Injectable()
export class ConsentService implements ConsentHandler {
  constructor(
    private readonly prisma: PrismaService,
    private readonly parser: ReminderParser,
    private readonly reminders: RemindersService,
    @Inject(TELEGRAM_BOT) private readonly bot: Bot,
    @InjectPinoLogger(ConsentService.name) private readonly logger: PinoLogger,
  ) {}

  async onMessage(candidate: ConsentCandidate): Promise<boolean> {
    const pending = await this.pendingFor(candidate);
    if (!pending) {
      return false;
    }
    const reply = classifyConsentReply(candidate.text);
    if (reply === null) {
      return false;
    }
    const actorId = BigInt(candidate.authorId);
    let transition: ConsentTransition;
    if (reply === 'counter') {
      const counter = await this.counterOf(pending, candidate);
      if (counter === null) {
        // Час не розібрано: тоді це звичайна згода, якщо в тексті є слово згоди.
        if (!isConsent(candidate.text)) {
          return false;
        }
        transition = { kind: 'consent' };
      } else {
        transition = counter;
      }
    } else {
      transition = { kind: reply };
    }
    await this.answer(pending, actorId, transition, candidate.now);
    return true;
  }

  async onReaction(reaction: ConsentReaction): Promise<void> {
    if (!reaction.added.some((emoji) => CONSENT_REACTIONS.has(emoji))) {
      return;
    }
    const pending = await this.prisma.reminder.findFirst({
      where: {
        chatId: BigInt(reaction.chatId),
        status: 'awaiting',
        consentMessageId: BigInt(reaction.messageId),
        // Згода – лише від того, від кого чекаємо: не від автора й не від сторонніх.
        awaitingFrom: BigInt(reaction.userId),
      },
    });
    if (!pending) {
      return;
    }
    await this.answer(pending, BigInt(reaction.userId), { kind: 'consent' }, reaction.now);
  }

  /** Текст «⏰ Нагадаю @a і @b 03.12 10:00: синк» у зоні автора. */
  async agreedText(reminder: Reminder): Promise<string> {
    const ids = participantIds(reminder);
    const users = await this.prisma.user.findMany({ where: { tgId: { in: ids } } });
    const byId = new Map(users.map((user) => [user.tgId, user]));
    const names = ids.map((tgId) =>
      mention(byId.get(tgId) ?? { tgId, username: null, displayName: null }),
    );
    const { zone } = await userZone(this.prisma, reminder.creatorId, reminder.chatId);
    return uk.autoReminders.agreed(
      uk.autoReminders.people(names),
      formatShort(reminder.dueAt, zone),
      reminder.text,
    );
  }

  /**
   * Пропозиція, на яку відповідає це повідомлення: реплай саме на неї, або – якщо це не реплай –
   * найсвіжіша в тому ж топіку, спитана не раніше ніж 30 хв тому, і це перше повідомлення
   * адресата в топіку після неї.
   */
  private async pendingFor(candidate: ConsentCandidate): Promise<Reminder | null> {
    const base = {
      chatId: BigInt(candidate.chatId),
      status: 'awaiting' as const,
      awaitingFrom: BigInt(candidate.authorId),
    };
    if (candidate.replyToMessageId !== null) {
      return this.prisma.reminder.findFirst({
        where: { ...base, consentMessageId: BigInt(candidate.replyToMessageId) },
      });
    }
    const threadId = candidate.threadId === null ? null : BigInt(candidate.threadId);
    const pending = await this.prisma.reminder.findFirst({
      where: {
        ...base,
        threadId,
        consentAskedAt: { gte: new Date(candidate.now.getTime() - CONSENT_NEXT_MESSAGE_MS) },
      },
      orderBy: { consentAskedAt: 'desc' },
    });
    if (pending?.consentMessageId == null) {
      return null;
    }
    // Лише наступне повідомлення: між пропозицією і цим адресат у топіку нічого не писав.
    const earlier = await this.prisma.message.findFirst({
      where: {
        chatId: base.chatId,
        threadId,
        fromId: base.awaitingFrom,
        messageId: { gt: pending.consentMessageId, lt: BigInt(candidate.messageId) },
      },
      select: { messageId: true },
    });
    return earlier ? null : pending;
  }

  /** Новий час з контрпропозиції; той самий час – це згода; не розібрано – null. */
  private async counterOf(
    pending: Reminder,
    candidate: ConsentCandidate,
  ): Promise<ConsentTransition | null> {
    const actorId = BigInt(candidate.authorId);
    const chatId = BigInt(candidate.chatId);
    const [{ zone }, topic] = await Promise.all([
      userZone(this.prisma, actorId, chatId),
      this.prisma.topic.findFirst({ where: { chatId, threadId: pending.threadId } }),
    ]);
    const parsed = acceptParse(
      await this.parser.parse({
        text: candidate.text,
        now: candidate.now,
        timezone: zone,
        chatId,
        // Топік без запису в БД – без LLM.
        llmExcluded: topic?.llmExcluded ?? true,
      }),
    );
    if (!parsed.ok) {
      return null;
    }
    if (parsed.reminder.dueAt.getTime() === pending.dueAt.getTime()) {
      return { kind: 'consent' };
    }
    return {
      kind: 'counter',
      dueAt: parsed.reminder.dueAt,
      messageId: BigInt(candidate.messageId),
      awaitingFrom: otherSide(pending, actorId),
    };
  }

  private async answer(
    pending: Reminder,
    actorId: bigint,
    transition: ConsentTransition,
    now: Date,
  ): Promise<void> {
    const updated = await this.reminders.answerConsent(pending.id, actorId, transition, now);
    if (!updated) {
      return;
    }
    this.logger.info({ reminderId: updated.id, answer: transition.kind }, 'consent answered');
    if (transition.kind === 'consent') {
      await this.announce(updated);
    }
  }

  /** «⏰ Нагадаю @a і @b …» з [Скасувати] у тому ж топіку, реплаєм на пропозицію. */
  private async announce(reminder: Reminder): Promise<void> {
    try {
      const sent = await this.bot.api.sendMessage(
        Number(reminder.chatId),
        await this.agreedText(reminder),
        {
          ...(reminder.threadId === null ? {} : { message_thread_id: Number(reminder.threadId) }),
          ...(reminder.sourceMessageId === null
            ? {}
            : {
                reply_parameters: {
                  message_id: Number(reminder.sourceMessageId),
                  allow_sending_without_reply: true,
                },
              }),
          reply_markup: agreedKeyboard(reminder.id),
        },
      );
      await this.reminders.attachBotMessage(reminder.id, BigInt(sent.message_id));
    } catch (error) {
      // Нагадування вже заплановане: прийде вчасно й без цього повідомлення.
      this.logger.warn({ reminderId: reminder.id, code: errorCode(error) }, 'agreed send failed');
    }
  }
}

/**
 * Друга сторона пропозиції: автор ↔ адресат. Адресат – `partner_id`, а якщо другим учасником
 * записано автора (виконавець – адресат), то виконавець.
 */
function otherSide(reminder: Reminder, actorId: bigint): bigint {
  const addressee =
    reminder.partnerId === reminder.creatorId || reminder.partnerId === null
      ? (reminder.assigneeId ?? reminder.creatorId)
      : reminder.partnerId;
  return actorId === reminder.creatorId ? addressee : reminder.creatorId;
}
