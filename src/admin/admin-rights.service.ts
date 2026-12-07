import { Inject, Injectable } from '@nestjs/common';
import type { Bot } from 'grammy';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';

import { PrismaService } from '../db/prisma.service';
import { TELEGRAM_BOT } from '../telegram/bot.tokens';
import { errorCode } from '../telegram/errors';

/** Скільки живе кеш прав у users.is_admin. */
export const ADMIN_CACHE_MS = 10 * 60_000;

const ADMIN_STATUSES = new Set(['creator', 'administrator']);

/**
 * Хто адмін групи: getChatMember з кешем у users.is_admin + admin_checked_at на 10 хв.
 * Кеш один на користувача, бо бот працює в одній групі.
 */
@Injectable()
export class AdminRights {
  /** Годинник; тести його підміняють. */
  now: () => number = () => Date.now();

  constructor(
    private readonly prisma: PrismaService,
    @Inject(TELEGRAM_BOT) private readonly bot: Pick<Bot, 'api'>,
    @InjectPinoLogger(AdminRights.name) private readonly logger: PinoLogger,
  ) {}

  async isAdmin(chatId: number, userId: number): Promise<boolean> {
    const tgId = BigInt(userId);
    const cached = await this.prisma.user.findUnique({
      where: { tgId },
      select: { isAdmin: true, adminCheckedAt: true },
    });
    const now = this.now();
    if (cached?.adminCheckedAt && now - cached.adminCheckedAt.getTime() < ADMIN_CACHE_MS) {
      return cached.isAdmin;
    }

    let isAdmin: boolean;
    try {
      const member = await this.bot.api.getChatMember(chatId, userId);
      isAdmin = ADMIN_STATUSES.has(member.status);
    } catch (error) {
      // Не знаємо – не адмін. Помилку не кешуємо, наступна команда спробує знову.
      this.logger.warn({ chatId, userId, code: errorCode(error) }, 'admin check failed');
      return false;
    }
    const adminCheckedAt = new Date(now);
    await this.prisma.user.upsert({
      where: { tgId },
      create: { tgId, isAdmin, adminCheckedAt },
      update: { isAdmin, adminCheckedAt },
    });
    return isAdmin;
  }
}
