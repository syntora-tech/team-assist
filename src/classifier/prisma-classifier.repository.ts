import { Injectable } from '@nestjs/common';

import { PrismaService } from '../db/prisma.service';
import {
  type ClassifierRepository,
  MANUAL_MOVE_REASON,
  type NewSuggestion,
} from './classifier.repository';
import type { ClassifierTopic, NegativeExample } from './classifier.types';

@Injectable()
export class PrismaClassifierRepository implements ClassifierRepository {
  constructor(private readonly prisma: PrismaService) {}

  async isPaused(chatId: number): Promise<boolean> {
    const chat = await this.prisma.chat.findUnique({
      where: { id: BigInt(chatId) },
      select: { paused: true },
    });
    return chat?.paused ?? false;
  }

  async isReminderMessage(chatId: number, messageId: number): Promise<boolean> {
    const found = await this.prisma.reminder.findFirst({
      where: {
        chatId: BigInt(chatId),
        botMessageId: BigInt(messageId),
        status: { not: 'proposed' },
      },
      select: { id: true },
    });
    return found !== null;
  }

  async topics(chatId: number): Promise<ClassifierTopic[]> {
    const rows = await this.prisma.topic.findMany({
      where: { chatId: BigInt(chatId) },
      orderBy: [{ isGeneral: 'desc' }, { threadId: 'asc' }],
    });
    return rows.map((row) => ({
      id: row.id,
      key: row.key,
      name: row.name,
      description: row.description,
      threadId: row.threadId === null ? null : Number(row.threadId),
      isGeneral: row.isGeneral,
      llmExcluded: row.llmExcluded,
    }));
  }

  async lastSuggestionAt(chatId: number, authorId: number): Promise<Date | null> {
    const row = await this.prisma.moveSuggestion.findFirst({
      where: {
        chatId: BigInt(chatId),
        authorId: BigInt(authorId),
        status: { not: 'skipped' },
        // Ручний /move (reason = 'manual') – не пропозиція бота: паузу не запускає (T19).
        OR: [{ reason: null }, { reason: { not: MANUAL_MOVE_REASON } }],
      },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    });
    return row?.createdAt ?? null;
  }

  async recentTexts(
    chatId: number,
    threadId: number | null,
    beforeMessageId: number,
    limit: number,
  ): Promise<string[]> {
    const rows = await this.prisma.message.findMany({
      where: {
        chatId: BigInt(chatId),
        threadId: threadId === null ? null : BigInt(threadId),
        messageId: { lt: BigInt(beforeMessageId) },
        deletedAt: null,
        text: { not: null },
      },
      orderBy: { messageId: 'desc' },
      take: limit,
      select: { text: true },
    });
    return rows
      .map((row) => row.text)
      .filter((text): text is string => text !== null)
      .reverse();
  }

  async negativeExamples(chatId: number, limit: number): Promise<NegativeExample[]> {
    const rows = await this.prisma.moveSuggestion.findMany({
      where: { chatId: BigInt(chatId), status: 'dismissed', predictedTopicId: { not: null } },
      orderBy: { createdAt: 'desc' },
      take: limit,
      select: { messageIds: true, predictedTopic: { select: { key: true } } },
    });
    const firstIds = rows
      .map((row) => row.messageIds[0])
      .filter((id): id is bigint => id !== undefined);
    const messages = await this.prisma.message.findMany({
      where: { chatId: BigInt(chatId), messageId: { in: firstIds } },
      select: { messageId: true, text: true },
    });
    const texts = new Map(messages.map((message) => [message.messageId, message.text]));
    const examples: NegativeExample[] = [];
    for (const row of rows) {
      const [firstId] = row.messageIds;
      const text = firstId === undefined ? undefined : texts.get(firstId);
      if (text && row.predictedTopic) {
        examples.push({ text, topicKey: row.predictedTopic.key });
      }
    }
    return examples;
  }

  async createSuggestion(suggestion: NewSuggestion): Promise<string> {
    const row = await this.prisma.moveSuggestion.create({
      data: {
        chatId: BigInt(suggestion.chatId),
        sourceThreadId:
          suggestion.sourceThreadId === null ? null : BigInt(suggestion.sourceThreadId),
        messageIds: suggestion.messageIds.map(BigInt),
        authorId: BigInt(suggestion.authorId),
        predictedTopicId: suggestion.predictedTopicId,
        confidence: suggestion.confidence,
        reason: suggestion.reason,
        status: suggestion.status,
        expiresAt: suggestion.expiresAt,
      },
      select: { id: true },
    });
    return row.id;
  }
}
