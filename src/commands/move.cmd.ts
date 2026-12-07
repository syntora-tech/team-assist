import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import type { Bot, CommandContext, Context } from 'grammy';
import type { Message } from 'grammy/types';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';

import { MANUAL_MOVE_REASON } from '../classifier/classifier.repository';
import type { Env } from '../config/env';
import { ENV } from '../config/env.module';
import { PrismaService } from '../db/prisma.service';
import { uk } from '../i18n/uk';
import { hasMediaOf } from '../ingest/ingest.service';
import { MoveService } from '../move/move.service';
import { SUGGESTION_JOBS, type SuggestionJobs } from '../move/suggestion-jobs';
import { manualKeyboard, shortId } from '../move/suggestion-keyboard';
import { BotService } from '../telegram/bot.service';
import { TELEGRAM_BOT } from '../telegram/bot.tokens';
import { errorCode } from '../telegram/errors';
import { threadIdOf } from '../telegram/thread';
import { explicitReplyOf } from './reply';

/**
 * `/move` (FR-4): реплаєм на повідомлення показує клавіатуру з топіками з конфігу, крім
 * поточного. Пропозиція – звичайний рядок `move_suggestions` (`confidence = null`,
 * `reason = 'manual'`), далі кнопки обробляє SuggestionService, а перенесення – MoveService.
 * Команду бот видаляє після обробки (теж через MoveService). Тексти в лог не потрапляють.
 */
@Injectable()
export class MoveCommand implements OnModuleInit {
  /** Годинник; тести його підміняють. */
  now: () => Date = () => new Date();

  constructor(
    private readonly botService: BotService,
    @Inject(TELEGRAM_BOT) private readonly bot: Pick<Bot, 'api'>,
    private readonly prisma: PrismaService,
    private readonly move: MoveService,
    @Inject(SUGGESTION_JOBS) private readonly jobs: SuggestionJobs,
    @Inject(ENV) private readonly env: Env,
    @InjectPinoLogger(MoveCommand.name) private readonly logger: PinoLogger,
  ) {}

  onModuleInit(): void {
    this.botService.routes.command('move', (ctx) => this.handleMove(ctx));
  }

  async handleMove(ctx: CommandContext<Context>): Promise<void> {
    const message = ctx.message;
    if (!message) {
      return;
    }
    try {
      await this.process(message);
    } finally {
      await this.move.deleteCommand(message.chat.id, message.message_id);
    }
  }

  private async process(command: Message): Promise<void> {
    const chatId = command.chat.id;
    const threadId = threadIdOf(command);
    const inThread = threadId === null ? {} : { message_thread_id: threadId };

    const target = explicitReplyOf(command);
    if (!target) {
      // Команду зараз видалимо, тож підказка – просто в той самий топік.
      await this.say(chatId, uk.move.replyRequired, inThread);
      return;
    }
    const replyToTarget = {
      ...inThread,
      reply_parameters: { message_id: target.message_id, allow_sending_without_reply: true },
    };
    if (isService(target)) {
      await this.say(chatId, uk.move.serviceMessage, replyToTarget);
      return;
    }
    const author = target.from;
    // Без from – допис від імені каналу; анонімний адмін приходить як GroupAnonymousBot.
    if (!author || author.is_bot) {
      await this.say(chatId, uk.move.botMessage, replyToTarget);
      return;
    }

    const topics = await this.prisma.topic.findMany({
      where: { chatId: BigInt(chatId) },
      orderBy: { id: 'asc' },
      select: { key: true, name: true, threadId: true },
    });
    const targets = topics
      .map((topic) => ({
        key: topic.key,
        name: topic.name,
        threadId: topic.threadId === null ? null : Number(topic.threadId),
      }))
      .filter((topic) => topic.threadId !== threadId);
    if (targets.length === 0) {
      await this.say(chatId, uk.move.noTargets, replyToTarget);
      return;
    }

    const messageIds = await this.messageIds(chatId, target);
    const replies = await this.prisma.message.count({
      where: {
        chatId: BigInt(chatId),
        replyToMessageId: { in: messageIds },
        deletedAt: null,
        // Сама команда /move – теж реплай на це повідомлення.
        messageId: { not: BigInt(command.message_id) },
      },
    });

    const expiresAt = new Date(this.now().getTime() + this.env.SUGGESTION_TTL_MIN * 60_000);
    const suggestion = await this.prisma.moveSuggestion.create({
      data: {
        chatId: BigInt(chatId),
        sourceThreadId: threadId === null ? null : BigInt(threadId),
        messageIds,
        authorId: BigInt(author.id),
        confidence: null,
        reason: MANUAL_MOVE_REASON,
        status: 'pending',
        expiresAt,
      },
    });

    let botMessageId: number;
    try {
      const sent = await this.bot.api.sendMessage(
        chatId,
        replies > 0 ? uk.move.chooseWithReplies(replies) : uk.move.choose,
        {
          ...inThread,
          reply_markup: manualKeyboard(shortId(suggestion.id), targets, threadId),
          reply_parameters: { message_id: target.message_id, allow_sending_without_reply: false },
        },
      );
      botMessageId = sent.message_id;
    } catch (error) {
      // Без повідомлення з кнопками пропозиції немає.
      await this.prisma.moveSuggestion.updateMany({
        where: { id: suggestion.id, status: 'pending' },
        data: { status: 'failed', error: `send:${errorCode(error)}` },
      });
      this.logger.warn({ suggestionId: suggestion.id, code: errorCode(error) }, 'move menu failed');
      return;
    }

    await this.prisma.moveSuggestion.update({
      where: { id: suggestion.id },
      data: { botMessageId: BigInt(botMessageId) },
    });
    try {
      await this.jobs.scheduleExpire(suggestion.id, expiresAt);
    } catch (error) {
      this.logger.error(
        { suggestionId: suggestion.id, code: errorCode(error) },
        'move menu expire not scheduled',
      );
    }
    this.logger.info(
      { suggestionId: suggestion.id, chatId, botMessageId, count: messageIds.length, replies },
      'move menu shown',
    );
  }

  /** Повідомлення і, для альбому, решта його частин із журналу. */
  private async messageIds(chatId: number, target: Message): Promise<bigint[]> {
    const ids = new Set<bigint>([BigInt(target.message_id)]);
    if (target.media_group_id !== undefined) {
      const album = await this.prisma.message.findMany({
        where: { chatId: BigInt(chatId), mediaGroupId: target.media_group_id, deletedAt: null },
        select: { messageId: true },
      });
      for (const row of album) {
        ids.add(row.messageId);
      }
    }
    return [...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }

  private async say(
    chatId: number,
    text: string,
    options: Parameters<Bot['api']['sendMessage']>[2],
  ): Promise<void> {
    try {
      await this.bot.api.sendMessage(chatId, text, options);
    } catch (error) {
      this.logger.warn({ chatId, code: errorCode(error) }, 'move reply failed');
    }
  }
}

/** Сервісне: без тексту, підпису й медіа (вступ у групу, закріплення тощо). */
function isService(message: Message): boolean {
  return message.text === undefined && message.caption === undefined && !hasMediaOf(message);
}
