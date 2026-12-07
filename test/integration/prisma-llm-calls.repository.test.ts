import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { loadEnv } from '../../src/config/env';
import { PrismaService } from '../../src/db/prisma.service';
import { PrismaLlmCallsRepository } from '../../src/llm/prisma-llm-calls.repository';
import { validRawEnv } from '../helpers/env';

const MODEL = 'test-model-t04';
const OWN_WINDOW = new Date('2200-01-01T00:00:00.000Z');

describe('PrismaLlmCallsRepository', () => {
  const prisma = new PrismaService(loadEnv(validRawEnv()));
  const repo = new PrismaLlmCallsRepository(prisma);

  beforeAll(async () => {
    await prisma.llmCall.deleteMany({ where: { model: MODEL } });
  });

  afterAll(async () => {
    await prisma.llmCall.deleteMany({ where: { model: MODEL } });
    await prisma.$disconnect();
  });

  it('пише рядок у llm_calls і рахує вхідні токени з моменту since', async () => {
    await repo.record({
      purpose: 'classify',
      model: MODEL,
      inputTokens: 300,
      outputTokens: 40,
      cacheReadTokens: 1_000,
      latencyMs: 120,
      error: null,
    });
    await repo.record({
      purpose: 'parse_reminder',
      model: MODEL,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      latencyMs: 20_000,
      error: 'timeout',
    });

    // Паралельні файли тестів теж пишуть у llm_calls «зараз» (через FakeLlm), а сума – по всій
    // таблиці. Тож переносимо свої рядки у вікно в майбутньому, куди більше ніхто не пише.
    await prisma.llmCall.updateMany({ where: { model: MODEL }, data: { createdAt: OWN_WINDOW } });
    expect(await repo.sumInputTokensSince(OWN_WINDOW)).toBe(1_300);
    expect(await repo.sumInputTokensSince(new Date(OWN_WINDOW.getTime() + 60_000))).toBe(0);

    const rows = await prisma.llmCall.findMany({
      where: { model: MODEL },
      orderBy: { latencyMs: 'asc' },
      select: { purpose: true, error: true },
    });
    expect(rows).toEqual([
      { purpose: 'classify', error: null },
      { purpose: 'parse_reminder', error: 'timeout' },
    ]);
  });
});
