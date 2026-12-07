import { Injectable } from '@nestjs/common';
import type { Composer, Context } from 'grammy';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';

import { AdminRights } from '../admin/admin-rights.service';
import { PrismaService } from '../db/prisma.service';
import { uk } from '../i18n/uk';
import { replyTo } from './reply';

/** /bot pause|resume, /bot summary off|on і /topics – лише для адмінів групи. */
@Injectable()
export class AdminCommands {
  constructor(
    private readonly prisma: PrismaService,
    private readonly rights: AdminRights,
    @InjectPinoLogger(AdminCommands.name) private readonly logger: PinoLogger,
  ) {}

  register(composer: Composer<Context>): void {
    composer.command('bot', async (ctx) => {
      if (await this.denied(ctx)) {
        return;
      }
      const args = ctx.match.trim().toLowerCase().split(/\s+/);
      if (args[0] === 'summary') {
        await this.summary(ctx, args.slice(1).join(' '));
        return;
      }
      await this.pause(ctx, args.join(' '));
    });
    composer.command('topics', async (ctx) => {
      if (await this.denied(ctx)) {
        return;
      }
      await this.topics(ctx);
    });
  }

  /** Не адмін → відмова у відповідь, true. */
  private async denied(ctx: Context): Promise<boolean> {
    const chat = ctx.chat;
    const message = ctx.message;
    if (!chat || !message) {
      return true;
    }
    // Анонімний адмін пише від імені самої групи.
    const anonymousAdmin = message.sender_chat?.id === chat.id;
    const allowed =
      anonymousAdmin ||
      (ctx.from !== undefined && (await this.rights.isAdmin(chat.id, ctx.from.id)));
    if (!allowed) {
      await ctx.reply(uk.commands.adminOnly, { reply_parameters: replyTo(ctx) });
    }
    return !allowed;
  }

  private async pause(ctx: Context, action: string): Promise<void> {
    const chatId = ctx.chat?.id;
    if (chatId === undefined) {
      return;
    }
    if (action !== 'pause' && action !== 'resume') {
      await ctx.reply(uk.commands.bot.usage, { reply_parameters: replyTo(ctx) });
      return;
    }
    const paused = action === 'pause';
    await this.prisma.chat.upsert({
      where: { id: BigInt(chatId) },
      create: { id: BigInt(chatId), paused },
      update: { paused },
    });
    this.logger.info({ chatId, paused, by: ctx.from?.id }, 'chat pause changed');
    await ctx.reply(paused ? uk.commands.bot.paused : uk.commands.bot.resumed, {
      reply_parameters: replyTo(ctx),
    });
  }

  /** /bot summary off|on – тижневий підсумок T26, за замовчуванням увімкнений. */
  private async summary(ctx: Context, action: string): Promise<void> {
    const chatId = ctx.chat?.id;
    if (chatId === undefined) {
      return;
    }
    if (action !== 'on' && action !== 'off') {
      await ctx.reply(uk.commands.bot.usage, { reply_parameters: replyTo(ctx) });
      return;
    }
    const summaryEnabled = action === 'on';
    await this.prisma.chat.upsert({
      where: { id: BigInt(chatId) },
      create: { id: BigInt(chatId), summaryEnabled },
      update: { summaryEnabled },
    });
    this.logger.info({ chatId, summaryEnabled, by: ctx.from?.id }, 'weekly summary changed');
    await ctx.reply(summaryEnabled ? uk.commands.bot.summaryOn : uk.commands.bot.summaryOff, {
      reply_parameters: replyTo(ctx),
    });
  }

  private async topics(ctx: Context): Promise<void> {
    const chatId = ctx.chat?.id;
    if (chatId === undefined) {
      return;
    }
    const topics = await this.prisma.topic.findMany({
      where: { chatId: BigInt(chatId) },
      orderBy: [{ isGeneral: 'desc' }, { threadId: 'asc' }],
      select: { key: true, name: true, threadId: true, llmExcluded: true },
    });
    if (topics.length === 0) {
      await ctx.reply(uk.commands.topics.empty, { reply_parameters: replyTo(ctx) });
      return;
    }
    // Сама команда /topics уже в журналі – її не рахуємо.
    const self = ctx.message ? { messageId: BigInt(ctx.message.message_id) } : undefined;
    const lines: string[] = [];
    for (const topic of topics) {
      const seen = await this.prisma.message.findFirst({
        where: { chatId: BigInt(chatId), threadId: topic.threadId, NOT: self },
        select: { messageId: true },
      });
      lines.push(
        uk.commands.topics.line({
          key: topic.key,
          name: topic.name,
          threadId: topic.threadId === null ? null : topic.threadId.toString(),
          llmExcluded: topic.llmExcluded,
          seen: seen !== null,
        }),
      );
    }
    await ctx.reply([uk.commands.topics.header, ...lines].join('\n'), {
      reply_parameters: replyTo(ctx),
    });
  }
}
