import { Injectable, type OnModuleInit } from '@nestjs/common';
import type { CommandContext, Context } from 'grammy';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';

import { PrismaService } from '../db/prisma.service';
import { uk } from '../i18n/uk';
import { BotService } from '../telegram/bot.service';
import { ChatGate } from '../telegram/middlewares/chat-gate';
import { replyTo } from './reply';

const VALUES: Readonly<Record<string, boolean>> = { on: true, off: false };

/**
 * T24. `/digest on|off` (у групі й у приваті, для себе) – ранковий дайджест в особисті; без
 * аргументу – поточне. Увімкнення без позначки `/start` (T23) зберігається, але відповідь
 * підказує написати боту `/start`. У приваті – лише для людей, яких бот бачив у дозволеному чаті.
 */
@Injectable()
export class DigestCommand implements OnModuleInit {
  constructor(
    private readonly botService: BotService,
    private readonly chatGate: ChatGate,
    private readonly prisma: PrismaService,
    @InjectPinoLogger(DigestCommand.name) private readonly logger: PinoLogger,
  ) {}

  onModuleInit(): void {
    this.botService.routes.command('digest', (ctx) => this.inGroup(ctx));
    this.chatGate.onPrivate((ctx) => this.inPrivate(ctx));
  }

  private async inGroup(ctx: CommandContext<Context>): Promise<void> {
    // Анонімний адмін пише від імені групи – особистих налаштувань у нього немає.
    const from = ctx.from;
    if (ctx.message?.sender_chat !== undefined || from === undefined) {
      return;
    }
    const tgId = BigInt(from.id);
    const text = await this.handle(ctx.match, tgId, ctx.me.username ?? null, (digest) =>
      this.prisma.user.upsert({
        where: { tgId },
        create: { tgId, username: from.username ?? null, digest },
        update: { digest },
        select: { dmStartedAt: true },
      }),
    );
    await ctx.reply(text, { reply_parameters: replyTo(ctx) });
  }

  private async inPrivate(ctx: Context): Promise<boolean> {
    const from = ctx.from;
    if (from === undefined || !ctx.hasCommand('digest')) {
      return false;
    }
    const tgId = BigInt(from.id);
    // Лише ті, кого бот бачив у дозволеному чаті; решта – звичайна фраза привату.
    const known = await this.prisma.user.findUnique({ where: { tgId }, select: { tgId: true } });
    if (!known) {
      return false;
    }
    const args = ctx.message?.text.replace(/^\/\S+\s*/, '') ?? '';
    const text = await this.handle(args, tgId, ctx.me.username ?? null, (digest) =>
      this.prisma.user.update({
        where: { tgId },
        data: { digest },
        select: { dmStartedAt: true },
      }),
    );
    await ctx.reply(text);
    return true;
  }

  /** Текст відповіді на /digest; `save` записує вибір і повертає позначку /start. */
  private async handle(
    rawArgs: string,
    tgId: bigint,
    botUsername: string | null,
    save: (digest: boolean) => Promise<{ dmStartedAt: Date | null }>,
  ): Promise<string> {
    const texts = uk.commands.digest;
    const arg = rawArgs.trim().toLowerCase();
    if (arg === '') {
      const user = await this.prisma.user.findUnique({
        where: { tgId },
        select: { digest: true, dmStartedAt: true },
      });
      const on = user?.digest === true;
      return on && !user.dmStartedAt
        ? `${texts.current(true)}\n${texts.needStart(botUsername)}`
        : texts.current(on);
    }
    const digest = VALUES[arg];
    if (digest === undefined) {
      return texts.usage;
    }
    const { dmStartedAt } = await save(digest);
    this.logger.info({ userId: String(tgId), digest }, 'digest set');
    if (!digest) {
      return texts.setOff;
    }
    return dmStartedAt === null ? `${texts.setOn}\n${texts.needStart(botUsername)}` : texts.setOn;
  }
}
