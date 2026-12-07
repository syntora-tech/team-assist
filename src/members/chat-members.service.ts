import { Injectable } from '@nestjs/common';
import type { User } from 'grammy/types';

import { PrismaService } from '../db/prisma.service';
import type { ChatMemberSource } from '../generated/prisma/client';

/** Людина з Telegram (не бот): id, username, імена. */
export type TgPerson = Pick<User, 'id' | 'first_name' | 'last_name' | 'username'>;

/**
 * Облік учасників чату (T28) у `users` і `chat_members`. Викликається лише для чатів з
 * ALLOWED_CHAT_IDS і лише з оновлень, що пройшли allowlist (або подій рівня чату).
 */
@Injectable()
export class ChatMembersService {
  constructor(private readonly prisma: PrismaService) {}

  /** Людина в `users`: username і імена – як в останньому оновленні. */
  async saveUser(user: TgPerson): Promise<void> {
    await this.prisma.user.upsert(userUpsert(user));
  }

  /** Людина зараз у чаті: рядок без `left_at`. */
  async present(
    chatId: number | bigint,
    user: TgPerson,
    source: ChatMemberSource,
    now = new Date(),
  ): Promise<void> {
    const key = { chatId: BigInt(chatId), userId: BigInt(user.id) };
    await this.prisma.$transaction([
      this.prisma.user.upsert(userUpsert(user)),
      this.prisma.chatMember.upsert({
        where: { chatId_userId: key },
        create: { ...key, source, seenAt: now },
        update: { source, seenAt: now, leftAt: null },
      }),
    ]);
  }

  /**
   * Людина вийшла або її забанили: `left_at` – момент події з Telegram. Повідомлення до цього
   * моменту членства не дають.
   */
  async left(chatId: number | bigint, user: TgPerson, now = new Date()): Promise<void> {
    const key = { chatId: BigInt(chatId), userId: BigInt(user.id) };
    await this.prisma.$transaction([
      this.prisma.user.upsert(userUpsert(user)),
      this.prisma.chatMember.upsert({
        where: { chatId_userId: key },
        create: { ...key, source: 'join', seenAt: now, leftAt: now },
        update: { seenAt: now, leftAt: now },
      }),
    ]);
  }
}

function userUpsert(user: TgPerson) {
  const tgId = BigInt(user.id);
  const data = {
    username: user.username ?? null,
    displayName: [user.first_name, user.last_name].filter(Boolean).join(' '),
    firstName: user.first_name,
  };
  return { where: { tgId }, create: { tgId, ...data }, update: data };
}
