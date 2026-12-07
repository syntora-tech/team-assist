import { Inject, Injectable } from '@nestjs/common';
import type { Bot } from 'grammy';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';

import { ChatMembersService } from '../members/chat-members.service';
import { isPresent } from '../members/membership-tracker';
import { TELEGRAM_BOT } from '../telegram/bot.tokens';
import { errorCode } from '../telegram/errors';
import type { ChatUser, ChatUsersRepository } from './chat-users.repository';
import { PrismaChatUsersRepository } from './prisma-chat-users.repository';

/** Не частіше одного getChatMember на пару чат–людина за цей час (T28). */
export const MEMBER_CHECK_TTL_MS = 10 * 60 * 1_000;

/**
 * Учасники чату з БД (повідомлення й `chat_members`), а для відомої з `users`, але ще не
 * учасниці людини – перевірка через getChatMember (T28 пункт 5). Підтверджене членство
 * записується в `chat_members` з source api (далі його бачить БД, зокрема й вихід), тож у пам'яті
 * на 10 хв кешуємо лише «не учасник»: повторного запиту про ту саму пару в цей час не буде.
 */
@Injectable()
export class TelegramChatUsers implements ChatUsersRepository {
  /** Пара чат–людина → коли Telegram сказав «не учасник». */
  private readonly notMembers = new Map<string, number>();

  constructor(
    private readonly db: PrismaChatUsersRepository,
    private readonly members: ChatMembersService,
    @Inject(TELEGRAM_BOT) private readonly bot: Bot,
    @InjectPinoLogger(TelegramChatUsers.name) private readonly logger: PinoLogger,
  ) {}

  async findByUsername(chatId: bigint, username: string): Promise<ChatUser | null> {
    const member = await this.db.findByUsername(chatId, username);
    if (member) {
      return member;
    }
    for (const known of await this.db.knownByUsername(username)) {
      if (await this.checkViaTelegram(chatId, known.tgId)) {
        return known;
      }
    }
    return null;
  }

  findByFirstName(chatId: bigint, firstName: string): Promise<bigint[]> {
    return this.db.findByFirstName(chatId, firstName);
  }

  async isMember(chatId: bigint, tgId: bigint): Promise<boolean> {
    return (await this.db.isMember(chatId, tgId)) || this.checkViaTelegram(chatId, tgId);
  }

  private async checkViaTelegram(chatId: bigint, tgId: bigint): Promise<boolean> {
    const key = `${chatId}:${tgId}`;
    const now = Date.now();
    const checkedAt = this.notMembers.get(key);
    if (checkedAt !== undefined && now - checkedAt < MEMBER_CHECK_TTL_MS) {
      return false;
    }
    let member = false;
    try {
      const status = await this.bot.api.getChatMember(Number(chatId), Number(tgId));
      // Відповідь про іншу людину (чи бота) – не підтвердження.
      member = status.user.id === Number(tgId) && !status.user.is_bot && isPresent(status);
      if (member) {
        await this.members.present(chatId, status.user, 'api');
      }
    } catch (error) {
      this.logger.warn({ chatId: Number(chatId), code: errorCode(error) }, 'member check failed');
    }
    if (member) {
      this.notMembers.delete(key);
    } else {
      this.prune(now);
      this.notMembers.set(key, now);
    }
    return member;
  }

  private prune(now: number): void {
    for (const [key, at] of this.notMembers) {
      if (now - at >= MEMBER_CHECK_TTL_MS) {
        this.notMembers.delete(key);
      }
    }
  }
}
