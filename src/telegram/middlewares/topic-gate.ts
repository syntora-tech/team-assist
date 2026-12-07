import { Injectable } from '@nestjs/common';
import type { MiddlewareFn } from 'grammy';

import { TopicAllowlist } from '../../config/topic-allowlist';
import { PrismaService } from '../../db/prisma.service';
import { updateThreadOf } from '../thread';

/**
 * Allowlist топіків – другий middleware, одразу після allowlist чатів.
 * Оновлення з топіка поза config/topics.yaml зупиняється тут: далі не йде ні в ingest,
 * ні в класифікатор, ні в команди. Тут свідомо немає логера – лише лічильник.
 *
 * Реакція (`message_reaction`, T19.2) не має thread_id: її пропускаємо, лише якщо повідомлення
 * вже є в `messages` (туди потрапляє лише дозволене) і його топік досі в конфігу.
 */
@Injectable()
export class TopicGate {
  private ignored = 0;

  constructor(
    private readonly allowlist: TopicAllowlist,
    private readonly prisma: PrismaService,
  ) {}

  /** Скільки оновлень відкинуто з моменту старту. */
  get ignoredCount(): number {
    return this.ignored;
  }

  readonly middleware: MiddlewareFn = async (ctx, next) => {
    const chatId = ctx.chat?.id;
    const reaction = ctx.update.message_reaction;
    const threadId =
      reaction && chatId !== undefined
        ? await this.storedThreadOf(chatId, reaction.message_id)
        : updateThreadOf(ctx.update);
    if (
      chatId === undefined ||
      threadId === undefined ||
      !this.allowlist.allows(chatId, threadId)
    ) {
      this.ignored += 1;
      return;
    }
    await next();
  };

  /** Топік повідомлення з журналу; undefined – повідомлення в журналі немає. */
  private async storedThreadOf(
    chatId: number,
    messageId: number,
  ): Promise<number | null | undefined> {
    const stored = await this.prisma.message.findUnique({
      where: { chatId_messageId: { chatId: BigInt(chatId), messageId: BigInt(messageId) } },
      select: { threadId: true },
    });
    if (!stored) {
      return undefined;
    }
    return stored.threadId === null ? null : Number(stored.threadId);
  }
}
