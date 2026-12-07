import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { loadEnv } from '../../src/config/env';
import { PrismaService } from '../../src/db/prisma.service';
import { uk } from '../../src/i18n/uk';
import { collectMetrics, formatMetrics, parseDaysArg } from '../../src/maintenance/metrics';
import { validRawEnv } from '../helpers/env';

// Свій чат і модель, вікно – січень 2020: рядки паралельних тестів у нього не потрапляють.
const CHAT = -1007151515151;
const MODEL = 'test-model-t14-metrics';
const UNTIL = new Date('2020-01-15T00:00:00Z');
const IN = new Date('2020-01-10T12:00:00Z');
const BEFORE = new Date('2019-12-20T12:00:00Z');

describe('метрики (pnpm report:metrics і /stats)', () => {
  const prisma = new PrismaService(loadEnv(validRawEnv()));

  async function clean(): Promise<void> {
    const chatId = BigInt(CHAT);
    await prisma.moveSuggestion.deleteMany({ where: { chatId } });
    await prisma.reminder.deleteMany({ where: { chatId } });
    await prisma.message.deleteMany({ where: { chatId } });
    await prisma.llmCall.deleteMany({ where: { model: MODEL } });
  }

  beforeAll(async () => {
    await clean();
    const chatId = BigInt(CHAT);
    await prisma.chat.upsert({ where: { id: chatId }, create: { id: chatId }, update: {} });

    const suggestion = (status: string, createdAt = IN, shown = true) => ({
      chatId,
      messageIds: [1n],
      authorId: 1n,
      status: status as 'moved',
      botMessageId: shown ? 100n : null,
      createdAt,
      expiresAt: shown ? createdAt : null,
    });
    await prisma.moveSuggestion.createMany({
      data: [
        ...Array.from({ length: 5 }, () => suggestion('moved')),
        suggestion('dismissed'),
        suggestion('dismissed'),
        suggestion('expired'),
        // Не показані – не рахуються.
        suggestion('skipped', IN, false),
        suggestion('skipped', IN, false),
        // Поза вікном.
        suggestion('moved', BEFORE),
      ],
    });

    // Джерела автонагадувань: час пропозиції – час повідомлення-джерела.
    await prisma.message.createMany({
      data: [
        { chatId, messageId: 10n, sentAt: IN, fromId: 1n },
        { chatId, messageId: 11n, sentAt: IN, fromId: 1n },
        { chatId, messageId: 12n, sentAt: BEFORE, fromId: 1n },
      ],
    });
    const reminder = (
      status: 'sent' | 'done' | 'scheduled' | 'cancelled',
      origin: 'auto' | 'command',
      sourceMessageId: bigint | null,
      dueAt = IN,
    ) => ({
      chatId,
      creatorId: 1n,
      text: 'нагадування',
      dueAt,
      status,
      origin,
      sourceMessageId,
      botMessageId: origin === 'auto' ? 200n : null,
    });
    await prisma.reminder.createMany({
      data: [
        reminder('done', 'auto', 10n),
        reminder('cancelled', 'auto', 11n),
        reminder('done', 'command', null),
        reminder('done', 'command', null),
        reminder('sent', 'command', null),
        // Ще не настав або поза вікном.
        reminder('scheduled', 'command', null),
        // Автонагадування, яке не показали, – не повідомлення бота.
        { ...reminder('cancelled', 'auto', 11n), botMessageId: null },
        reminder('done', 'auto', 12n, BEFORE),
      ],
    });

    const call = (purpose: 'classify' | 'parse_reminder', input: number, createdAt = IN) => ({
      purpose,
      model: MODEL,
      inputTokens: input,
      outputTokens: input / 10,
      cacheReadTokens: input * 2,
      latencyMs: 1,
      createdAt,
    });
    await prisma.llmCall.createMany({
      data: [
        call('classify', 100),
        call('classify', 200),
        call('parse_reminder', 50),
        call('classify', 9_999, BEFORE),
      ],
    });
  });

  afterAll(async () => {
    await clean();
    await prisma.chat.deleteMany({ where: { id: BigInt(CHAT) } });
    await prisma.$disconnect();
  });

  it('рахує частки пропозицій, повідомлення без команди, done і токени по метах', async () => {
    const metrics = await collectMetrics(prisma, { until: UNTIL, days: 14 });

    expect(metrics.since).toEqual(new Date('2020-01-01T00:00:00Z'));
    expect(metrics.suggestions).toEqual({ shown: 8, moved: 5, dismissed: 2, expired: 1 });
    expect(metrics.unprompted).toEqual({ suggestions: 8, autoReminders: 2, total: 10 });
    // T19: усі автонагадування з джерелом у вікні, і показані окремо, і кнопкою [⏰ Нагадати].
    expect(metrics.autoReminders).toEqual({ proposed: 3, confirmed: 1, cancelled: 2 });
    expect(metrics.reminders).toEqual({ delivered: 4, done: 3 });
    expect(metrics.tokens).toEqual([
      { purpose: 'classify', calls: 2, input: 300, output: 30, cacheRead: 600 },
      { purpose: 'parse_reminder', calls: 1, input: 50, output: 5, cacheRead: 100 },
    ]);
  });

  it('друкує таблицю', async () => {
    const text = formatMetrics(await collectMetrics(prisma, { until: UNTIL, days: 14 }));
    const lines = text.split('\n');

    expect(lines[0]).toBe(uk.metrics.header(14, '01.01.2020', '15.01.2020'));
    expect(text).toContain(uk.metrics.suggestionsShown(8));
    expect(lines).toContainEqual(expect.stringMatching(/^moved\s+5\s+63%$/));
    expect(lines).toContainEqual(expect.stringMatching(/^dismissed\s+2\s+25%$/));
    expect(lines).toContainEqual(expect.stringMatching(/^expired\s+1\s+13%$/));
    expect(text).toContain(uk.metrics.unprompted('0,7', 8, 2));
    expect(text).toContain(uk.metrics.autoReminders(3, 1, 2));
    expect(text).toContain('Автонагадування: запропоновано 3, підтверджено 1, скасовано 2');
    expect(text).toContain(uk.metrics.remindersDone(3, 4, '75%'));
    expect(lines).toContainEqual(expect.stringMatching(/^classify\s+2\s+300\s+30\s+600$/));
    expect(lines).toContainEqual(expect.stringMatching(/^parse_reminder\s+1\s+50\s+5\s+100$/));
  });

  it('порожнє вікно – прочерки замість часток', async () => {
    const text = formatMetrics(
      await collectMetrics(prisma, { until: new Date('2000-01-15T00:00:00Z'), days: 7 }),
    );
    expect(text).toContain(uk.metrics.suggestionsShown(0));
    expect(text).toContain(uk.metrics.remindersDone(0, 0, '–'));
    expect(text).toContain(uk.metrics.noTokens);
  });

  it('--days: за замовчуванням 14, некоректне значення – помилка', () => {
    expect(parseDaysArg([])).toBe(14);
    expect(parseDaysArg(['--days', '30'])).toBe(30);
    expect(parseDaysArg(['--days=7'])).toBe(7);
    expect(() => parseDaysArg(['--days', '0'])).toThrow();
    expect(() => parseDaysArg(['--days', 'abc'])).toThrow();
  });
});
