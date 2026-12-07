import type { INestApplication } from '@nestjs/common';
import type { Message, User } from 'grammy/types';
import { DateTime } from 'luxon';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ClassifierRunner } from '../../src/classifier/classifier.runner';
import { ReminderDelivery } from '../../src/commands/reminder-delivery';
import { TopicsLoader } from '../../src/config/topics.loader';
import { PrismaService } from '../../src/db/prisma.service';
import type { Reminder } from '../../src/generated/prisma/client';
import { uk } from '../../src/i18n/uk';
import { REMINDER_JOBS, type ReminderJobs } from '../../src/reminders/jobs';
import { snoozeCallback } from '../../src/reminders/keyboards';
import { SNOOZE_VARIANTS, snoozeDueAt } from '../../src/reminders/snooze';
import { createTestApp } from '../helpers/app';
import type { FakeLlm } from '../helpers/fake-llm';
import { BOT_USER, type FakeTelegram, groupMessage, supergroup } from '../helpers/fake-telegram';

// T21: варіанти відкладання і реплай на нагадування. Свої чати й користувачі – тести
// йдуть паралельно з іншими файлами (test-isolation). Кожен блок – у своєму чаті через
// throttler Bot API (20 повідомлень на хвилину в групу).
const GROUPS = [-1002121212101, -1002121212102, -1002121212103, -1002121212104] as const;
let GROUP: number = GROUPS[0];
const CHAT_IDS = GROUPS.map((id) => BigInt(id));
const SALES = 2;
const TOPICS_YAML = `
topics:
  - key: general
    name: General
    description: Загальні розмови
    is_general: true
  - key: sales
    name: Продажі
    description: Ліди й клієнти
chats:
${GROUPS.map(
  (id) => `  - chat_id: ${id}
    title: Тест відкладання
    threads:
      general: null
      sales: ${SALES}`,
).join('\n')}
`;
const LISBON = 'Europe/Lisbon';
const IVAN: User = { id: 7211, is_bot: false, first_name: 'Іван', username: 't21_ivan' };
const MARTA: User = { id: 7212, is_bot: false, first_name: 'Марта', username: 't21_marta' };
const ADMIN: User = { id: 7213, is_bot: false, first_name: 'Адмін', username: 't21_admin' };
const STRANGER: User = { id: 7214, is_bot: false, first_name: 'Гість', username: 't21_guest' };
const USERS = [IVAN, MARTA, ADMIN, STRANGER].map((user) => BigInt(user.id));

describe('T21: відкладання нагадувань', () => {
  let app: INestApplication;
  let telegram: FakeTelegram;
  let llm: FakeLlm;
  let prisma: PrismaService;
  let delivery: ReminderDelivery;
  let runner: ClassifierRunner;
  let nextCallbackId = 1;
  let nextJob = 1;

  async function cleanup(): Promise<void> {
    await prisma.reminder.deleteMany({ where: { chatId: { in: CHAT_IDS } } });
    await prisma.message.deleteMany({ where: { chatId: { in: CHAT_IDS } } });
    await prisma.user.deleteMany({ where: { tgId: { in: USERS } } });
  }

  /** Нагадування від Івана для Марти (зона Лісабон), уже доставлене. */
  async function sent(overrides: Partial<Omit<Reminder, 'id'>> = {}) {
    const jobId = `t21-job-${nextJob++}`;
    const reminder = await prisma.reminder.create({
      data: {
        chatId: BigInt(GROUP),
        threadId: BigInt(SALES),
        sourceMessageId: 900n,
        creatorId: BigInt(IVAN.id),
        assigneeId: BigInt(MARTA.id),
        text: 'Звіт клієнту',
        dueAt: new Date(Date.now() - 1_000),
        status: 'scheduled',
        origin: 'command',
        jobId,
      },
    });
    await delivery.handleFire({ reminderId: reminder.id, jobId, scheduledAt: reminder.dueAt });
    let after = await reload(reminder.id);
    expect(after.status).toBe('sent');
    if (Object.keys(overrides).length > 0) {
      after = await prisma.reminder.update({ where: { id: reminder.id }, data: overrides });
    }
    return { reminder: after, botMessageId: Number(after.botMessageId) };
  }

  async function reload(id: string): Promise<Reminder> {
    return prisma.reminder.findUniqueOrThrow({ where: { id } });
  }

  async function press(data: string, botMessageId: number, from: User): Promise<void> {
    telegram.push({
      callback_query: {
        id: `t21-${nextCallbackId++}`,
        from,
        chat_instance: '1',
        data,
        message: {
          message_id: botMessageId,
          date: Math.floor(Date.now() / 1000),
          chat: supergroup(GROUP),
          is_topic_message: true,
          message_thread_id: SALES,
          text: 'нагадування',
        },
      },
    });
    await telegram.drain();
  }

  /** Реплай людини на повідомлення бота в топіку Продажі. */
  async function reply(text: string, botMessageId: number, from: User): Promise<void> {
    const replyTo = {
      message_id: botMessageId,
      date: Math.floor(Date.now() / 1000),
      chat: supergroup(GROUP),
      from: BOT_USER,
      is_topic_message: true,
      message_thread_id: SALES,
      text: '⏰ нагадування',
    } as unknown as Message['reply_to_message'];
    telegram.push({
      message: groupMessage({
        chatId: GROUP,
        threadId: SALES,
        text,
        from,
        extra: { reply_to_message: replyTo },
      }),
    });
    await telegram.drain();
    await runner.idle();
  }

  function lastToast(): string {
    return String(telegram.callsOf('answerCallbackQuery').at(-1)?.payload.text);
  }

  function lastSentText(): string {
    return String(telegram.callsOf('sendMessage').at(-1)?.payload.text);
  }

  /** Завтра 12:00 у Лісабоні – щоб нові due_at гарантовано були в майбутньому. */
  function tomorrowAt(hour: number, minute = 0): Date {
    return DateTime.now()
      .setZone(LISBON)
      .plus({ days: 1 })
      .set({ hour, minute, second: 0, millisecond: 0 })
      .toJSDate();
  }

  beforeAll(async () => {
    let llmFake: FakeLlm;
    ({ app, telegram, llm: llmFake } = await createTestApp({ ALLOWED_CHAT_IDS: GROUPS.join(',') }));
    llm = llmFake;
    await app.init();
    prisma = app.get(PrismaService);
    delivery = app.get(ReminderDelivery);
    runner = app.get(ClassifierRunner);
    await app.get(TopicsLoader).load(TOPICS_YAML);
    await telegram.waitForPolling();
    telegram.on('getChatMember', (p) => ({
      status: p.user_id === ADMIN.id ? 'administrator' : 'member',
      user: { id: p.user_id, is_bot: false, first_name: 'x' },
    }));
  });

  beforeEach(async () => {
    await cleanup();
    delivery.now = () => new Date();
    telegram.calls.length = 0;
    llm.requests.length = 0;
    await prisma.user.createMany({
      data: [
        { tgId: BigInt(IVAN.id), username: IVAN.username ?? null, displayName: 'Іван' },
        {
          tgId: BigInt(MARTA.id),
          username: MARTA.username ?? null,
          displayName: 'Марта',
          timezone: LISBON,
        },
      ],
    });
  });

  afterAll(async () => {
    await cleanup();
    await app.close();
  });

  describe('кнопки варіантів', () => {
    beforeAll(() => {
      GROUP = GROUPS[0];
    });

    it.each(SNOOZE_VARIANTS)(
      'rm:sn:%s → scheduled з due_at з чистої функції в зоні виконавця, новий job',
      async (variant) => {
        const { reminder, botMessageId } = await sent();
        const now = tomorrowAt(12);
        delivery.now = () => now;
        const data = snoozeCallback(variant, reminder.id);
        expect(Buffer.byteLength(data)).toBeLessThanOrEqual(64);
        await press(data, botMessageId, MARTA);
        const after = await reload(reminder.id);
        expect(after.status).toBe('scheduled');
        expect(after.dueAt).toEqual(snoozeDueAt(variant, now, LISBON));
        expect(after.jobId).not.toBeNull();
        expect(after.jobId).not.toBe(reminder.jobId);
        const edit = telegram.callsOf('editMessageText').at(-1)?.payload;
        expect(String(edit?.text)).toContain('⏰ Перенесено на');
        expect(edit?.reply_markup).toBeUndefined();
      },
    );

    it('старі callback rm:snooze1h і rm:tomorrow працюють як раніше', async () => {
      const now = tomorrowAt(12);
      const first = await sent();
      delivery.now = () => now;
      await press(`rm:snooze1h:${first.reminder.id}`, first.botMessageId, IVAN);
      expect((await reload(first.reminder.id)).dueAt).toEqual(
        new Date(now.getTime() + 60 * 60_000),
      );

      delivery.now = () => new Date();
      const second = await sent();
      delivery.now = () => now;
      await press(`rm:tomorrow:${second.reminder.id}`, second.botMessageId, ADMIN);
      const after = await reload(second.reminder.id);
      expect(after.status).toBe('scheduled');
      expect(after.dueAt).toEqual(snoozeDueAt('tmrw', now, LISBON));
    });
  });

  describe('кнопки: права і [Сьогодні 18:00]', () => {
    beforeAll(() => {
      GROUP = GROUPS[1];
    });

    it('[Сьогодні 18:00] після 18:00 на старому повідомленні – тост, без змін', async () => {
      const { reminder, botMessageId } = await sent();
      delivery.now = () => tomorrowAt(18, 5);
      await press(snoozeCallback('today', reminder.id), botMessageId, MARTA);
      expect(lastToast()).toBe(uk.reminders.delivery.toasts.tooLateToday);
      const after = await reload(reminder.id);
      expect(after.status).toBe('sent');
      expect(after.dueAt).toEqual(reminder.dueAt);
      expect(telegram.callsOf('editMessageText')).toHaveLength(0);
    });

    it('не-виконавець – тост, статус не змінюється', async () => {
      const { reminder, botMessageId } = await sent();
      for (const variant of SNOOZE_VARIANTS) {
        await press(snoozeCallback(variant, reminder.id), botMessageId, STRANGER);
        expect(lastToast()).toBe(uk.reminders.delivery.toasts.notAllowed);
      }
      expect((await reload(reminder.id)).status).toBe('sent');
      expect(telegram.callsOf('editMessageText')).toHaveLength(0);
    });

    it('після [Готово] варіант – «Вже оброблено»', async () => {
      const { reminder, botMessageId } = await sent();
      await press(`rm:done:${reminder.id}`, botMessageId, MARTA);
      await press(snoozeCallback('mon', reminder.id), botMessageId, MARTA);
      expect(lastToast()).toBe(uk.reminders.toasts.alreadyHandled);
      expect((await reload(reminder.id)).status).toBe('done');
    });
  });

  describe('реплай з новим часом', () => {
    beforeAll(() => {
      GROUP = GROUPS[2];
    });

    it('«через годину» від виконавиці – scheduled на +1 год, повідомлення відредаговано', async () => {
      const { reminder, botMessageId } = await sent();
      const now = new Date();
      delivery.now = () => now;
      await reply('через годину', botMessageId, MARTA);
      const after = await reload(reminder.id);
      expect(after.status).toBe('scheduled');
      expect(after.dueAt).toEqual(new Date(now.getTime() + 60 * 60_000));
      expect(after.jobId).not.toBe(reminder.jobId);
      expect(after.repeatSent).toBe(reminder.repeatSent);
      const edit = telegram.callsOf('editMessageText').at(-1)?.payload;
      expect(edit).toMatchObject({ chat_id: GROUP, message_id: botMessageId });
      expect(String(edit?.text)).toContain('⏰ Перенесено на');
      expect(String(edit?.text)).toContain(`(${LISBON})`);
      expect(edit?.reply_markup).toBeUndefined();
    });

    it('«перенеси на 15:00» і «15:00» – найближча 15:00 у зоні того, хто пише', async () => {
      for (const [text, from, zone] of [
        ['перенеси на 15:00', MARTA, LISBON],
        ['15:00', IVAN, 'Europe/Kyiv'],
      ] as const) {
        const { reminder, botMessageId } = await sent();
        const before = Date.now();
        await reply(text, botMessageId, from);
        const after = await reload(reminder.id);
        expect(after.status).toBe('scheduled');
        const due = DateTime.fromJSDate(after.dueAt, { zone });
        expect(due.toFormat('HH:mm')).toBe('15:00');
        expect(after.dueAt.getTime()).toBeGreaterThan(before);
        expect(after.dueAt.getTime()).toBeLessThanOrEqual(before + 24 * 60 * 60_000);
      }
    });

    it('повторний реплай на вже відкладене (scheduled) – новий час, старий job не доставляє', async () => {
      const { reminder, botMessageId } = await sent();
      await reply('через годину', botMessageId, MARTA);
      const first = await reload(reminder.id);
      await reply('через 2 години', botMessageId, MARTA);
      const second = await reload(reminder.id);
      expect(second.status).toBe('scheduled');
      expect(second.dueAt.getTime()).toBeGreaterThan(first.dueAt.getTime());
      expect(second.jobId).not.toBe(first.jobId);
      const sentBefore = telegram.callsOf('sendMessage').length;
      await delivery.handleFire({
        reminderId: reminder.id,
        jobId: first.jobId ?? '',
        scheduledAt: first.dueAt,
      });
      expect((await reload(reminder.id)).status).toBe('scheduled');
      expect(telegram.callsOf('sendMessage')).toHaveLength(sentBefore);
    });

    it('LLM commitment і класифікатор для такого реплаю не викликаються', async () => {
      const { botMessageId } = await sent();
      await reply('через годину', botMessageId, MARTA);
      await reply('перенеси на 15:00', botMessageId, IVAN);
      expect(llm.requests).toHaveLength(0);
      expect(
        await prisma.reminder.count({ where: { chatId: BigInt(GROUP), origin: 'auto' } }),
      ).toBe(0);
    });
  });

  describe('реплай: без змін', () => {
    beforeAll(() => {
      GROUP = GROUPS[3];
    });

    it('нерозібраний час – відповідь з uk.ts, нагадування не змінюється', async () => {
      const { reminder, botMessageId } = await sent();
      await reply('дякую, гляну', botMessageId, MARTA);
      expect(lastSentText()).toBe(uk.reminders.delivery.reply.unparsed);
      const after = await reload(reminder.id);
      expect(after.status).toBe('sent');
      expect(after.dueAt).toEqual(reminder.dueAt);
      // Лише parse_reminder – ні класифікатора, ні detect_commitment.
      expect(
        llm.requests.every(
          (r) => r.tool_choice?.type === 'tool' && r.tool_choice.name === 'parse_reminder',
        ),
      ).toBe(true);
    });

    it('час у минулому – відповідь, без змін', async () => {
      const { reminder, botMessageId } = await sent();
      await reply('перенеси на 01.01.2020 10:00', botMessageId, MARTA);
      expect(lastSentText()).toBe(uk.reminders.delivery.reply.past);
      expect((await reload(reminder.id)).status).toBe('sent');
    });

    it('реплай від сторонньої людини – без змін і без відповіді', async () => {
      const { reminder, botMessageId } = await sent();
      const sentBefore = telegram.callsOf('sendMessage').length;
      await reply('через годину', botMessageId, STRANGER);
      const after = await reload(reminder.id);
      expect(after.status).toBe('sent');
      expect(after.dueAt).toEqual(reminder.dueAt);
      expect(telegram.callsOf('sendMessage')).toHaveLength(sentBefore);
      expect(telegram.callsOf('editMessageText')).toHaveLength(0);
      expect(llm.requests).toHaveLength(0);
    });

    it('реплай на done – відповідь «вже закрите», без змін', async () => {
      const { reminder, botMessageId } = await sent({ status: 'done' });
      await reply('через годину', botMessageId, MARTA);
      expect(lastSentText()).toBe(uk.reminders.delivery.reply.closed);
      expect((await reload(reminder.id)).status).toBe('done');
      expect(telegram.callsOf('editMessageText')).toHaveLength(0);
    });

    it('збій постановки job – відповідь, нагадування лишається sent', async () => {
      const { reminder, botMessageId } = await sent();
      const jobs = app.get<ReminderJobs>(REMINDER_JOBS);
      const spy = vi.spyOn(jobs, 'scheduleFire').mockRejectedValueOnce(new Error('db down'));
      await reply('через годину', botMessageId, MARTA);
      spy.mockRestore();
      expect(lastSentText()).toBe(uk.reminders.delivery.reply.failed);
      const after = await reload(reminder.id);
      expect(after.status).toBe('sent');
      expect(after.dueAt).toEqual(reminder.dueAt);
    });
  });
});
