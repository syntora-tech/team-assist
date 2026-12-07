import { Inject, Injectable } from '@nestjs/common';
import type { Bot } from 'grammy';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';

import type {
  CommitmentHandler,
  ConsentAddressee,
  DetectedCommitment,
  SyncCommitment,
} from '../classifier/commitment';
import { isValidTimezone } from '../config/timezone';
import { PrismaService } from '../db/prisma.service';
import type { Reminder } from '../generated/prisma/client';
import { uk } from '../i18n/uk';
import { TELEGRAM_BOT } from '../telegram/bot.tokens';
import { errorCode } from '../telegram/errors';
import { acceptParse } from './accept-parse';
import { CHAT_USERS_REPOSITORY, type ChatUsersRepository } from './chat-users.repository';
import { formatShort, mention } from './format';
import { autoProposalKeyboard } from './keyboards';
import { ReminderParser } from './parser';
import { AUTO_PROPOSAL_TTL_MS, RemindersService } from './reminders.service';
import { userZone } from './zones';

/** Довший текст обіцянки обрізаємо, як і в `/remind`. */
export const AUTO_TEXT_LIMIT = 1_000;

const USERNAME = /^@([A-Za-z0-9_]{4,32})$/;
/** Одне ім'я без пробілів: «Марта», «Marta». */
const NAME = /^[\p{L}'’ʼ-]{2,64}$/u;
/** Як модель позначає самого автора. */
const SELF = new Set(['me', 'я']);

interface UserLike {
  tgId: bigint;
  username: string | null;
  displayName: string | null;
}

/**
 * «⏰ Нагадати @bohdan 26.11 10:00: написати QA Harbour?» у зоні виконавця.
 * Якщо автор не задав /tz (`showZone`), – ще й зона та підказка про /tz (T19).
 */
export function autoProposalText(
  reminder: Reminder,
  assignee: UserLike | null,
  zone: string,
  showZone: boolean,
): string {
  const who = mention(
    assignee ?? {
      tgId: reminder.assigneeId ?? reminder.creatorId,
      username: null,
      displayName: null,
    },
  );
  // «…?» у кінці додає шаблон: власна кінцева пунктуація дала б «…??» чи «….?».
  const text = reminder.text.replace(/[\s.!?…]+$/u, '') || reminder.text;
  const when = formatShort(reminder.dueAt, zone);
  return showZone
    ? uk.autoReminders.proposeWithZone(who, when, zone, text)
    : uk.autoReminders.propose(who, when, text);
}

/**
 * Автодетект обіцянок (T13): з `commitment` класифікатора – нагадування `proposed`,
 * `origin = 'auto'`, автоскасування через 2 год. [Так] / [Ні] обробляє `RemindCommand` (T11).
 * Тексти повідомлень у лог не потрапляють.
 */
@Injectable()
export class AutoRemindersService implements CommitmentHandler {
  constructor(
    private readonly prisma: PrismaService,
    private readonly parser: ReminderParser,
    private readonly reminders: RemindersService,
    @Inject(CHAT_USERS_REPOSITORY) private readonly users: ChatUsersRepository,
    @Inject(TELEGRAM_BOT) private readonly bot: Bot,
    @InjectPinoLogger(AutoRemindersService.name) private readonly logger: PinoLogger,
  ) {}

  async prepare(detected: DetectedCommitment): Promise<string | null> {
    const { chatId, authorId, commitment, now } = detected;
    const chat = BigInt(chatId);
    const when = commitment.when.trim();
    const author = await this.prisma.user.findUnique({ where: { tgId: BigInt(authorId) } });
    const sync = detected.sync;
    // Пропозиція відомому учаснику чату (T19.2): нагадування лише після його згоди.
    const addresseeId = await this.consentAddressee(detected.addressee ?? null, chat, authorId);
    const text = sync
      ? // Після згоди нагадаємо обом: «⏰ Нагадаю @a і @b …: синк».
        uk.autoReminders.sync(addresseeId === null ? await this.syncPartner(sync, chat) : null)
      : firstChars(commitment.what, AUTO_TEXT_LIMIT);
    if (text === '' || when === '') {
      return null;
    }
    // Не більше однієї пропозиції нагадування на одне повідомлення (T19).
    const existing = await this.prisma.reminder.findFirst({
      where: { chatId: chat, sourceMessageId: BigInt(detected.messageId), origin: 'auto' },
      select: { id: true },
    });
    if (existing) {
      return null;
    }
    // Синк – завжди нагадування автору.
    const assigneeId = sync
      ? BigInt(authorId)
      : await this.resolveWho(commitment.who, chat, {
          tgId: BigInt(authorId),
          username: author?.username ?? null,
        });
    // Час рахуємо в зоні, названій у фразі, інакше – в зоні автора (/tz або зона чату).
    const phraseZone =
      commitment.timezone && isValidTimezone(commitment.timezone) ? commitment.timezone : null;
    const timezone = phraseZone ?? (await userZone(this.prisma, BigInt(authorId), chat)).zone;
    const parsed = acceptParse(
      await this.parser.parse({
        text: when,
        now,
        timezone,
        chatId: chat,
        llmExcluded: detected.llmExcluded,
      }),
    );
    if (!parsed.ok) {
      this.logger.debug({ chatId, code: parsed.error.code }, 'commitment without concrete time');
      return null;
    }
    if (addresseeId !== null) {
      const awaiting = await this.reminders.awaitConsent(
        {
          chatId: chat,
          threadId: detected.threadId === null ? null : BigInt(detected.threadId),
          sourceMessageId: BigInt(detected.messageId),
          creatorId: BigInt(authorId),
          assigneeId,
          text,
          dueAt: parsed.reminder.dueAt,
          // Другий учасник: адресат, а якщо виконавець – сам адресат, то автор.
          partnerId: assigneeId === addresseeId ? BigInt(authorId) : addresseeId,
          awaitingFrom: addresseeId,
          consentMessageId: BigInt(detected.messageId),
        },
        now,
        AUTO_PROPOSAL_TTL_MS,
      );
      this.logger.info(
        { reminderId: awaiting.id, source: parsed.reminder.source, sync: sync !== null },
        'auto reminder awaits consent',
      );
      // Бот нічого не пише, доки адресат не погодиться.
      return null;
    }
    const reminder = await this.reminders.propose(
      {
        chatId: chat,
        threadId: detected.threadId === null ? null : BigInt(detected.threadId),
        sourceMessageId: BigInt(detected.messageId),
        creatorId: BigInt(authorId),
        assigneeId,
        text,
        dueAt: parsed.reminder.dueAt,
      },
      now,
      { origin: 'auto', ttlMs: AUTO_PROPOSAL_TTL_MS },
    );
    this.logger.info(
      {
        reminderId: reminder.id,
        source: parsed.reminder.source,
        textLength: text.length,
        sync: sync !== null,
        phraseZone: phraseZone !== null,
      },
      'auto reminder proposed',
    );
    return reminder.id;
  }

  async show(reminderId: string): Promise<void> {
    const reminder = await this.prisma.reminder.findUnique({ where: { id: reminderId } });
    if (reminder?.status !== 'proposed' || reminder.sourceMessageId === null) {
      return;
    }
    const sent = await this.bot.api.sendMessage(
      Number(reminder.chatId),
      await this.proposalText(reminder),
      {
        ...(reminder.threadId === null ? {} : { message_thread_id: Number(reminder.threadId) }),
        reply_parameters: {
          message_id: Number(reminder.sourceMessageId),
          allow_sending_without_reply: true,
        },
        reply_markup: autoProposalKeyboard(reminder.id),
        // Тиха пропозиція (FR-9): без звуку сповіщення.
        disable_notification: true,
      },
    );
    await this.reminders.attachBotMessage(reminder.id, BigInt(sent.message_id));
  }

  async discard(reminderId: string): Promise<void> {
    await this.reminders.expire(reminderId);
  }

  /** Текст пропозиції – і для показу, і для редагування після [Так], [Ні] та автоскасування. */
  async proposalText(reminder: Reminder): Promise<string> {
    const assigneeId = reminder.assigneeId ?? reminder.creatorId;
    const assignee = await this.prisma.user.findUnique({ where: { tgId: assigneeId } });
    // Виконавцю – у його зоні; зону показуємо, якщо автор не задав /tz.
    const [{ zone }, author] = await Promise.all([
      userZone(this.prisma, assigneeId, reminder.chatId),
      userZone(this.prisma, reminder.creatorId, reminder.chatId),
    ]);
    return autoProposalText(reminder, assignee, zone, !author.own);
  }

  /**
   * Адресат пропозиції (T19.2) – учасник чату, не сам автор; інакше null і поведінка T19.
   * `@username` шукаємо серед учасників; автор реплаю – учасник, якщо писав у цей чат.
   */
  private async consentAddressee(
    addressee: ConsentAddressee | null,
    chatId: bigint,
    authorId: number,
  ): Promise<bigint | null> {
    if (addressee === null) {
      return null;
    }
    try {
      let found: bigint | null = null;
      if (addressee.username !== null) {
        found = (await this.users.findByUsername(chatId, addressee.username))?.tgId ?? null;
      } else if (addressee.replyToAuthorId !== null) {
        const tgId = BigInt(addressee.replyToAuthorId);
        found = (await this.users.isMember(chatId, tgId)) ? tgId : null;
      }
      return found === BigInt(authorId) ? null : found;
    } catch (error) {
      this.logger.warn({ code: errorCode(error) }, 'consent addressee lookup failed');
      return null;
    }
  }

  /** Кого згадати в «синк з …»: автора повідомлення, на яке відповіли, або `@username` з тексту. */
  private async syncPartner(sync: SyncCommitment, chatId: bigint): Promise<string | null> {
    if (sync.replyToAuthorId !== null) {
      const user = await this.prisma.user.findUnique({
        where: { tgId: BigInt(sync.replyToAuthorId) },
      });
      return user ? mention(user) : null;
    }
    if (sync.username !== null) {
      const user = await this.users.findByUsername(chatId, sync.username).catch(() => null);
      return `@${user?.username ?? sync.username}`;
    }
    return null;
  }

  /**
   * `me` / порожньо / username автора – автор; `@username` учасника чату – він; ім'я, що
   * збігається з `first_name` рівно одного учасника, – він. Інакше – автор (T19).
   */
  private async resolveWho(
    who: string,
    chatId: bigint,
    author: { tgId: bigint; username: string | null },
  ): Promise<bigint> {
    const value = who.trim();
    if (value === '' || SELF.has(value.toLowerCase())) {
      return author.tgId;
    }
    try {
      const username = USERNAME.exec(value)?.[1];
      if (username !== undefined) {
        const user = await this.users.findByUsername(chatId, username);
        return user?.tgId ?? author.tgId;
      }
      const named = NAME.test(value) ? await this.users.findByFirstName(chatId, value) : [];
      return named.length === 1 && named[0] !== undefined ? named[0] : author.tgId;
    } catch (error) {
      this.logger.warn({ code: errorCode(error) }, 'commitment assignee lookup failed');
      return author.tgId;
    }
  }
}

/** Перші `limit` символів (кодових точок, щоб не різати емодзі). */
function firstChars(text: string, limit: number): string {
  return Array.from(text.trim()).slice(0, limit).join('').trim();
}
