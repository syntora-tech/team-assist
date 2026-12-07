import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { loadEnv } from '../../src/config/env';
import { PrismaService } from '../../src/db/prisma.service';
import {
  LLM_CALLS_RETENTION_DAYS,
  RetentionService,
} from '../../src/maintenance/retention.service';
import { validRawEnv } from '../helpers/env';

// Свій чат і модель. «Зараз» – 1990 рік, щоб cleanup не зачепив рядки паралельних тестів:
// вони всі новіші за межу ретеншну.
const CHAT = -1007141414141;
const MODEL = 'test-model-t14-retention';
const NOW = new Date('1990-06-30T03:00:00Z');
const DAY = 86_400_000;

function daysAgo(days: number): Date {
  return new Date(NOW.getTime() - days * DAY);
}

describe('retention.cleanup', () => {
  const env = loadEnv(validRawEnv({ MESSAGE_RETENTION_DAYS: '30' }));
  const prisma = new PrismaService(env);
  const service = new RetentionService(prisma, env);

  async function clean(): Promise<void> {
    await prisma.message.deleteMany({ where: { chatId: BigInt(CHAT) } });
    await prisma.llmCall.deleteMany({ where: { model: MODEL } });
  }

  beforeAll(async () => {
    await clean();
    await prisma.chat.upsert({
      where: { id: BigInt(CHAT) },
      create: { id: BigInt(CHAT) },
      update: {},
    });
    const messages: [number, number][] = [
      // [message_id, вік у днях]
      [1, 365],
      [2, 31],
      [3, 29],
      [4, 1],
    ];
    await prisma.message.createMany({
      data: messages.map(([messageId, age]) => ({
        chatId: BigInt(CHAT),
        messageId: BigInt(messageId),
        sentAt: daysAgo(age),
        text: `повідомлення ${messageId}`,
        fromId: 1n,
      })),
    });
    await prisma.llmCall.createMany({
      data: [400, 91, 89, 0].map((age) => ({
        purpose: 'classify' as const,
        model: MODEL,
        inputTokens: age,
        latencyMs: 1,
        createdAt: daysAgo(age),
      })),
    });
  });

  afterAll(async () => {
    await clean();
    await prisma.chat.deleteMany({ where: { id: BigInt(CHAT) } });
    await prisma.$disconnect();
  });

  it('чистить текст старших за MESSAGE_RETENTION_DAYS і видаляє llm_calls старші за 90 днів', async () => {
    expect(LLM_CALLS_RETENTION_DAYS).toBe(90);

    const result = await service.cleanup(NOW);

    const messages = await prisma.message.findMany({
      where: { chatId: BigInt(CHAT) },
      orderBy: { messageId: 'asc' },
      select: { messageId: true, text: true, sentAt: true, fromId: true },
    });
    expect(messages.map((m) => [Number(m.messageId), m.text])).toEqual([
      [1, null],
      [2, null],
      [3, 'повідомлення 3'],
      [4, 'повідомлення 4'],
    ]);
    // Метадані лишаються.
    expect(messages.every((m) => m.fromId === 1n)).toBe(true);

    const calls = await prisma.llmCall.findMany({
      where: { model: MODEL },
      orderBy: { createdAt: 'asc' },
      select: { inputTokens: true },
    });
    expect(calls.map((c) => c.inputTokens)).toEqual([89, 0]);

    expect(result).toEqual({ messagesCleared: 2, llmCallsDeleted: 2 });
  });

  it('повторний запуск нічого не змінює', async () => {
    expect(await service.cleanup(NOW)).toEqual({ messagesCleared: 0, llmCallsDeleted: 0 });
  });
});
