import { Injectable } from '@nestjs/common';

import { PrismaService } from '../db/prisma.service';
import { Prisma } from '../generated/prisma/client';
import type { ChatUser, ChatUsersRepository } from './chat-users.repository';

/**
 * Умова «u – учасник чату» (T28): рядок `chat_members` без `left_at` або повідомлення в цьому
 * чаті, надіслане після останнього виходу (без рядка з `left_at` – будь-яке повідомлення).
 */
function memberOf(chatId: bigint): Prisma.Sql {
  return Prisma.sql`(
    EXISTS (
      SELECT 1 FROM chat_members cm
      WHERE cm.chat_id = ${chatId} AND cm.user_id = u.tg_id AND cm.left_at IS NULL
    )
    OR EXISTS (
      SELECT 1 FROM messages m
      WHERE m.chat_id = ${chatId} AND m.from_id = u.tg_id
        AND NOT EXISTS (
          SELECT 1 FROM chat_members gone
          WHERE gone.chat_id = ${chatId} AND gone.user_id = u.tg_id
            AND gone.left_at IS NOT NULL AND gone.left_at >= m.sent_at
        )
    )
  )`;
}

@Injectable()
export class PrismaChatUsersRepository implements ChatUsersRepository {
  constructor(private readonly prisma: PrismaService) {}

  async findByUsername(chatId: bigint, username: string): Promise<ChatUser | null> {
    const rows = await this.prisma.$queryRaw<{ tg_id: bigint; username: string }[]>`
      SELECT u.tg_id, u.username FROM users u
      WHERE lower(u.username) = lower(${username}) AND ${memberOf(chatId)}
      ORDER BY u.tg_id
      LIMIT 1`;
    const [row] = rows;
    return row ? { tgId: row.tg_id, username: row.username } : null;
  }

  async findByFirstName(chatId: bigint, firstName: string): Promise<bigint[]> {
    const rows = await this.prisma.$queryRaw<{ tg_id: bigint }[]>`
      SELECT u.tg_id FROM users u
      WHERE lower(u.first_name) = lower(${firstName}) AND ${memberOf(chatId)}
      ORDER BY u.tg_id`;
    return rows.map((row) => row.tg_id);
  }

  async isMember(chatId: bigint, tgId: bigint): Promise<boolean> {
    const rows = await this.prisma.$queryRaw<{ tg_id: bigint }[]>`
      SELECT u.tg_id FROM users u WHERE u.tg_id = ${tgId} AND ${memberOf(chatId)}`;
    return rows.length > 0;
  }

  /** Користувачі з `users` з таким username (без урахування регістру), учасники чи ні. */
  async knownByUsername(username: string): Promise<ChatUser[]> {
    const users = await this.prisma.user.findMany({
      where: { username: { equals: username, mode: 'insensitive' } },
      select: { tgId: true, username: true },
      orderBy: { tgId: 'asc' },
    });
    return users.flatMap((user) =>
      user.username === null ? [] : [{ tgId: user.tgId, username: user.username }],
    );
  }
}
