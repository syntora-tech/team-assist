import { Inject, Injectable } from '@nestjs/common';

import type { Env } from '../config/env';
import { ENV } from '../config/env.module';
import { PrismaService } from '../db/prisma.service';

/** Скільки днів зберігаються рядки llm_calls. */
export const LLM_CALLS_RETENTION_DAYS = 90;

const DAY_MS = 86_400_000;

export interface CleanupResult {
  messagesCleared: number;
  llmCallsDeleted: number;
}

/**
 * Нічний `retention.cleanup`: текст повідомлень старших за MESSAGE_RETENTION_DAYS → null
 * (метадані лишаються), llm_calls старші за 90 днів – видаляються.
 */
@Injectable()
export class RetentionService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  async cleanup(now: Date = new Date()): Promise<CleanupResult> {
    const messagesBefore = new Date(now.getTime() - this.env.MESSAGE_RETENTION_DAYS * DAY_MS);
    const callsBefore = new Date(now.getTime() - LLM_CALLS_RETENTION_DAYS * DAY_MS);
    const messages = await this.prisma.message.updateMany({
      where: { sentAt: { lt: messagesBefore }, text: { not: null } },
      data: { text: null },
    });
    const calls = await this.prisma.llmCall.deleteMany({
      where: { createdAt: { lt: callsBefore } },
    });
    return { messagesCleared: messages.count, llmCallsDeleted: calls.count };
  }
}
