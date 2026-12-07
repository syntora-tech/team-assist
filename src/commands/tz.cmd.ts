import { Injectable } from '@nestjs/common';
import type { Composer, Context } from 'grammy';

import { isValidTimezone } from '../config/timezone';
import { chatZone } from '../reminders/zones';
import { PrismaService } from '../db/prisma.service';
import { uk } from '../i18n/uk';
import { replyTo } from './reply';

/** /tz <IANA> – будь-хто задає свою зону; /tz без аргументу – показати поточну. */
@Injectable()
export class TzCommand {
  constructor(private readonly prisma: PrismaService) {}

  register(composer: Composer<Context>): void {
    composer.command('tz', async (ctx) => {
      const from = ctx.from;
      // Анонімний адмін пише від імені групи – особистої зони в нього немає.
      if (!from || ctx.message?.sender_chat !== undefined) {
        return;
      }
      const tgId = BigInt(from.id);
      const zone = ctx.match.trim();
      if (zone === '') {
        const user = await this.prisma.user.findUnique({
          where: { tgId },
          select: { timezone: true },
        });
        const text = user?.timezone
          ? uk.commands.tz.current(user.timezone)
          : uk.commands.tz.defaultZone(await chatZone(this.prisma, BigInt(ctx.chat.id)));
        await ctx.reply(text, { reply_parameters: replyTo(ctx) });
        return;
      }
      if (!isValidTimezone(zone)) {
        await ctx.reply(uk.commands.tz.invalid, { reply_parameters: replyTo(ctx) });
        return;
      }
      await this.prisma.user.upsert({
        where: { tgId },
        create: { tgId, username: from.username ?? null, timezone: zone },
        update: { timezone: zone },
      });
      await ctx.reply(uk.commands.tz.set(zone), { reply_parameters: replyTo(ctx) });
    });
  }
}
