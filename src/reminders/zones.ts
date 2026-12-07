import { DEFAULT_TIMEZONE, isValidTimezone } from '../config/timezone';
import type { PrismaService } from '../db/prisma.service';

type ZonesDb = Pick<PrismaService, 'user' | 'chat'>;

export interface UserZone {
  zone: string;
  /** true – зону задано через /tz; false – це зона чату з config/topics.yaml. */
  own: boolean;
}

/** Зона чату з config/topics.yaml (T19); чат без рядка в БД – `DEFAULT_TIMEZONE`. */
export async function chatZone(db: ZonesDb, chatId: bigint): Promise<string> {
  const chat = await db.chat.findUnique({ where: { id: chatId }, select: { timezone: true } });
  return chat && isValidTimezone(chat.timezone) ? chat.timezone : DEFAULT_TIMEZONE;
}

/** Зона користувача: `/tz` має пріоритет, інакше зона чату. */
export async function userZone(db: ZonesDb, tgId: bigint, chatId: bigint): Promise<UserZone> {
  const user = await db.user.findUnique({ where: { tgId }, select: { timezone: true } });
  if (user?.timezone && isValidTimezone(user.timezone)) {
    return { zone: user.timezone, own: true };
  }
  return { zone: await chatZone(db, chatId), own: false };
}
