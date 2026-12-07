import { Injectable, type OnModuleInit } from '@nestjs/common';
import type { CommandContext, Context } from 'grammy';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';

import { PrismaService } from '../db/prisma.service';
import type { DeliveryChannel } from '../generated/prisma/client';
import { uk } from '../i18n/uk';
import { BotService } from '../telegram/bot.service';
import { ChatGate } from '../telegram/middlewares/chat-gate';
import { replyTo } from './reply';

const CHANNELS: Readonly<Record<string, DeliveryChannel>> = { dm: 'dm', topic: 'topic' };

/**
 * T23. `/delivery dm|topic` (у групі й у приваті, для себе) – куди доставляти нагадування, де
 * людина виконавець; без аргументу – поточне. `/start` у приваті від людини, яку бот уже бачив у
 * дозволеному чаті, ставить позначку «писав /start». Від невідомої людини – звичайна фраза
 * привату і нічого в БД.
 */
@Injectable()
export class DeliveryCommand implements OnModuleInit {
  /** Годинник; тести його підміняють. */
  now: () => Date = () => new Date();

  constructor(
    private readonly botService: BotService,
    private readonly chatGate: ChatGate,
    private readonly prisma: PrismaService,
    @InjectPinoLogger(DeliveryCommand.name) private readonly logger: PinoLogger,
  ) {}

  onModuleInit(): void {
    this.botService.routes.command('delivery', (ctx) => this.inGroup(ctx));
    this.chatGate.onPrivate((ctx) => this.inPrivate(ctx));
  }

  private async inGroup(ctx: CommandContext<Context>): Promise<void> {
    // Анонімний адмін пише від імені групи – особистих налаштувань у нього немає.
    const from = ctx.from;
    if (ctx.message?.sender_chat !== undefined || from === undefined) {
      return;
    }
    const tgId = BigInt(from.id);
    const text = await this.handle(ctx.match, tgId, ctx.me.username ?? null, (channel) =>
      this.prisma.user.upsert({
        where: { tgId },
        create: { tgId, username: from.username ?? null, delivery: channel },
        update: { delivery: channel },
        select: { dmStartedAt: true },
      }),
    );
    await ctx.reply(text, { reply_parameters: replyTo(ctx) });
  }

  private async inPrivate(ctx: Context): Promise<boolean> {
    const from = ctx.from;
    if (from === undefined) {
      return false;
    }
    const command = ctx.hasCommand('start')
      ? 'start'
      : ctx.hasCommand('delivery')
        ? 'delivery'
        : null;
    if (command === null) {
      return false;
    }
    const tgId = BigInt(from.id);
    // Лише ті, кого бот бачив у дозволеному чаті; решта – звичайна фраза привату.
    const known = await this.prisma.user.findUnique({ where: { tgId }, select: { tgId: true } });
    if (!known) {
      return false;
    }
    if (command === 'start') {
      await this.prisma.user.update({ where: { tgId }, data: { dmStartedAt: this.now() } });
      this.logger.info({ userId: String(tgId) }, 'dm started');
      await ctx.reply(uk.commands.start);
      return true;
    }
    // Аргумент – усе після команди (/delivery dm).
    const args = ctx.message?.text?.replace(/^\/\S+\s*/, '') ?? '';
    const text = await this.handle(args, tgId, ctx.me.username ?? null, (channel) =>
      this.prisma.user.update({
        where: { tgId },
        data: { delivery: channel },
        select: { dmStartedAt: true },
      }),
    );
    await ctx.reply(text);
    return true;
  }

  /** Текст відповіді на /delivery; `save` записує вибір і повертає позначку /start. */
  private async handle(
    rawArgs: string,
    tgId: bigint,
    botUsername: string | null,
    save: (channel: DeliveryChannel) => Promise<{ dmStartedAt: Date | null }>,
  ): Promise<string> {
    const texts = uk.commands.delivery;
    const arg = rawArgs.trim().toLowerCase();
    if (arg === '') {
      const user = await this.prisma.user.findUnique({
        where: { tgId },
        select: { delivery: true, dmStartedAt: true },
      });
      const dm = user?.delivery === 'dm';
      return dm && !user.dmStartedAt
        ? `${texts.current(true)}\n${texts.needStart(botUsername)}`
        : texts.current(dm);
    }
    const channel = CHANNELS[arg];
    if (channel === undefined) {
      return texts.usage;
    }
    const { dmStartedAt } = await save(channel);
    this.logger.info({ userId: String(tgId), channel }, 'delivery channel set');
    if (channel === 'topic') {
      return texts.setTopic;
    }
    return dmStartedAt === null ? `${texts.setDm}\n${texts.needStart(botUsername)}` : texts.setDm;
  }
}
