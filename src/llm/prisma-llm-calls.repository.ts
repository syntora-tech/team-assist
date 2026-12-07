import { Injectable } from '@nestjs/common';

import { PrismaService } from '../db/prisma.service';
import type { LlmCallRecord, LlmCallsRepository } from './llm-calls.repository';

@Injectable()
export class PrismaLlmCallsRepository implements LlmCallsRepository {
  constructor(private readonly prisma: PrismaService) {}

  async record(call: LlmCallRecord): Promise<void> {
    await this.prisma.llmCall.create({ data: call });
  }

  async sumInputTokensSince(since: Date): Promise<number> {
    const result = await this.prisma.llmCall.aggregate({
      where: { createdAt: { gte: since } },
      _sum: { inputTokens: true, cacheReadTokens: true },
    });
    return (result._sum.inputTokens ?? 0) + (result._sum.cacheReadTokens ?? 0);
  }
}
