import type { INestApplication } from '@nestjs/common';
import type { User } from 'grammy/types';
import { DateTime } from 'luxon';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ReminderDelivery } from '../../src/commands/reminder-delivery';
import { TopicsLoader } from '../../src/config/topics.loader';
import { PrismaService } from '../../src/db/prisma.service';
import type { Reminder } from '../../src/generated/prisma/client';
import { uk } from '../../src/i18n/uk';
import {
  fireJobSchema,
  PgBossReminderJobs,
  REMINDER_FIRE,
  REMINDER_JOBS,
  REMINDER_REPEAT,
  type ReminderJobs,
} from '../../src/reminders/jobs';
import { snoozeCallback } from '../../src/reminders/keyboards';
import { REPEAT_AFTER_MS } from '../../src/reminders/reminders.service';
import { availableSnoozeVariants } from '../../src/reminders/snooze';
import { createTestApp } from '../helpers/app';
import { FakeApiError, type FakeTelegram, supergroup } from '../helpers/fake-telegram';

// Окремі чати й користувачі, щоб не заважати паралельним тестам. Кожен блок – у своєму
// чаті: throttler Bot API пропускає лише 20 повідомлень на хвилину в одну групу.
const GROUPS = [
  -1005555555501, -1005555555502, -1005555555503, -1005555555504, -1005555555505,
] as const;
let GROUP: number = GROUPS[0];
const CHAT_IDS = GROUPS.map((id) => BigInt(id));
const SALES = 2;
/** Топік, якого немає в конфігу. */
const UNKNOWN_THREAD = 6;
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
    title: Тест доставки
    threads:
      general: null
      sales: ${SALES}`,
).join('\n')}
`;
const IVAN: User = { id: 7301, is_bot: false, first_name: 'Іван', username: 't12_ivan' };
const MARTA: User = { id: 7302, is_bot: false, first_name: 'Марта', username: 't12_marta' };
const MAX: User = { id: 7303, is_bot: false, first_name: 'Сашко' };
const ADMIN: User = { id: 7304, is_bot: false, first_name: 'Адмін', username: 't12_admin' };
const STRANGER: User = { id: 7305, is_bot: false, first_name: 'Гість', username: 't12_guest' };
const USERS = [IVAN, MARTA, MAX, ADMIN, STRANGER].map((user) => BigInt(user.id));
const SOURCE_MESSAGE = 900;

describe('доставка нагадувань', () => {
  let app: INestApplication;
  let telegram: FakeTelegram;
  let prisma: PrismaService;
  let delivery: ReminderDelivery;
  let jobs: ReminderJobs;
  let nextCallbackId = 1;
  let nextJob = 1;

  async function cleanup(): Promise<void> {
    await prisma.reminder.deleteMany({ where: { chatId: { in: CHAT_IDS } } });
    await prisma.user.deleteMany({ where: { tgId: { in: USERS } } });
  }

  /** Нагадування від Івана для Марти в Продажах, уже `scheduled` з job `jobId`. */
  async function scheduled(
    overrides: Partial<Omit<Reminder, 'id'>> = {},
  ): Promise<{ reminder: Reminder; jobId: string }> {
    const jobId = `job-${nextJob++}`;
    const reminder = await prisma.reminder.create({
      data: {
        chatId: BigInt(GROUP),
        threadId: BigInt(SALES),
        sourceMessageId: BigInt(SOURCE_MESSAGE),
        creatorId: BigInt(IVAN.id),
        assigneeId: BigInt(MARTA.id),
        text: 'Звіт <клієнту> & рахунок',
        dueAt: new Date(Date.now() - 1_000),
        status: 'scheduled',
        origin: 'command',
        jobId,
        ...overrides,
      },
    });
    return { reminder, jobId };
  }

  async function fire(
    reminder: Reminder,
    jobId: string,
    scheduledAt: Date | null = reminder.dueAt,
  ) {
    await delivery.handleFire({ reminderId: reminder.id, jobId, scheduledAt });
  }

  /** Доставлене нагадування і id повідомлення бота. */
  async function sent(overrides: Partial<Omit<Reminder, 'id'>> = {}) {
    const { reminder, jobId } = await scheduled(overrides);
    await fire(reminder, jobId);
    const after = await reload(reminder.id);
    expect(after.status).toBe('sent');
    return { reminder: after, botMessageId: Number(after.botMessageId) };
  }

  async function reload(id: string): Promise<Reminder> {
    return prisma.reminder.findUniqueOrThrow({ where: { id } });
  }

  async function press(data: string, botMessageId: number, from: User): Promise<void> {
    telegram.push({
      callback_query: {
        id: String(nextCallbackId++),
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

  function lastSent(): Record<string, unknown> {
    const call = telegram.callsOf('sendMessage').at(-1);
    if (!call) {
      throw new Error('бот нічого не надіслав');
    }
    return call.payload;
  }

  function lastToast(): string {
    return String(telegram.callsOf('answerCallbackQuery').at(-1)?.payload.text);
  }

  function buttons(payload: Record<string, unknown>): string[] {
    const markup = payload.reply_markup as
      { inline_keyboard: { callback_data: string }[][] } | undefined;
    return markup?.inline_keyboard.flat().map((button) => button.callback_data) ?? [];
  }

  beforeAll(async () => {
    ({ app, telegram } = await createTestApp({ ALLOWED_CHAT_IDS: GROUPS.join(',') }));
    await app.init();
    prisma = app.get(PrismaService);
    delivery = app.get(ReminderDelivery);
    jobs = app.get<ReminderJobs>(REMINDER_JOBS);
    await app.get(TopicsLoader).load(TOPICS_YAML);
    await telegram.waitForPolling();
    // Адмін – лише ADMIN; решта – звичайні учасники.
    telegram.on('getChatMember', (p) => ({
      status: p.user_id === ADMIN.id ? 'administrator' : 'member',
      user: { id: p.user_id, is_bot: false, first_name: 'x' },
    }));
  });

  beforeEach(async () => {
    await cleanup();
    delivery.now = () => new Date();
    telegram.calls.length = 0;
    await prisma.user.createMany({
      data: [
        { tgId: BigInt(IVAN.id), username: IVAN.username ?? null, displayName: 'Іван' },
        {
          tgId: BigInt(MARTA.id),
          username: MARTA.username ?? null,
          displayName: 'Марта',
          timezone: 'Europe/Lisbon',
        },
        { tgId: BigInt(MAX.id), username: null, displayName: 'Сашко <Л>' },
      ],
    });
  });

  afterAll(async () => {
    await cleanup();
    await app.close();
  });

  describe('reminder.fire', () => {
    beforeAll(() => {
      GROUP = GROUPS[0];
    });

    it('scheduled → sent: у топік реплаєм на джерело, @згадка, кнопки, повтор на +24 год', async () => {
      const scheduleRepeat = vi.spyOn(jobs, 'scheduleRepeat');
      const now = new Date();
      delivery.now = () => now;
      const { reminder, jobId } = await scheduled();
      await fire(reminder, jobId);

      const after = await reload(reminder.id);
      const payload = lastSent();
      expect(after.status).toBe('sent');
      expect(payload).toMatchObject({
        chat_id: GROUP,
        message_thread_id: SALES,
        parse_mode: 'HTML',
        reply_parameters: { message_id: SOURCE_MESSAGE, allow_sending_without_reply: true },
      });
      expect(payload.text).toBe(
        uk.reminders.delivery.text('@t12_marta', 'Звіт &lt;клієнту&gt; &amp; рахунок'),
      );
      // Кнопки T21 у зоні виконавиці (Лісабон): [Сьогодні 18:00] – лише до 18:00.
      expect(buttons(payload)).toEqual([
        `rm:done:${reminder.id}`,
        ...availableSnoozeVariants(now, 'Europe/Lisbon').map((v) => snoozeCallback(v, reminder.id)),
      ]);
      expect(buttons(payload).every((data) => Buffer.byteLength(data) <= 64)).toBe(true);
      expect(after.botMessageId).not.toBeNull();
      expect(scheduleRepeat).toHaveBeenCalledWith(
        reminder.id,
        after.botMessageId,
        new Date(now.getTime() + REPEAT_AFTER_MS),
      );
      scheduleRepeat.mockRestore();
    });

    it('виконавець без username – згадка посиланням tg://user з іменем', async () => {
      const { reminder, jobId } = await scheduled({ assigneeId: BigInt(MAX.id) });
      await fire(reminder, jobId);
      expect(String(lastSent().text)).toContain(
        `<a href="tg://user?id=${MAX.id}">Сашко &lt;Л&gt;</a>`,
      );
    });

    it('General і нагадування без джерела: без message_thread_id і reply_parameters', async () => {
      const { reminder, jobId } = await scheduled({ threadId: null, sourceMessageId: null });
      await fire(reminder, jobId);
      const payload = lastSent();
      expect(payload).not.toHaveProperty('message_thread_id');
      expect(payload).not.toHaveProperty('reply_parameters');
      expect((await reload(reminder.id)).status).toBe('sent');
    });

    it('повторний або чужий job нічого не надсилає', async () => {
      const { reminder, jobId } = await scheduled();
      await fire(reminder, 'stale-job');
      expect(telegram.callsOf('sendMessage')).toHaveLength(0);
      expect((await reload(reminder.id)).status).toBe('scheduled');

      await fire(reminder, jobId);
      await fire(reminder, jobId);
      expect(telegram.callsOf('sendMessage')).toHaveLength(1);
    });

    it('job ще не записаний у reminders.job_id ([Ок] після due_at) – доставляє', async () => {
      const { reminder } = await scheduled({ jobId: null });
      await fire(reminder, 'fresh-job');
      expect((await reload(reminder.id)).status).toBe('sent');
    });

    it('proposed, done і cancelled не доставляються', async () => {
      for (const status of ['proposed', 'done', 'cancelled'] as const) {
        const { reminder, jobId } = await scheduled({ status });
        await fire(reminder, jobId);
        expect((await reload(reminder.id)).status).toBe(status);
      }
      expect(telegram.callsOf('sendMessage')).toHaveLength(0);
    });

    it('Telegram відмовив – назад у scheduled, помилка для повтору job', async () => {
      telegram.on('sendMessage', () => {
        throw new FakeApiError(400, 'Bad Request: chat not found');
      });
      try {
        const { reminder, jobId } = await scheduled();
        await expect(fire(reminder, jobId)).rejects.toThrow();
        expect((await reload(reminder.id)).status).toBe('scheduled');
      } finally {
        telegram.on('sendMessage', (p) => ({
          message_id: 20_000 + telegram.calls.length,
          date: Math.floor(Date.now() / 1000),
          chat: { id: p.chat_id, type: 'supergroup' },
          text: p.text,
        }));
      }
    });

    it('топіка вже немає в конфігу – нічого не надсилає, cancelled', async () => {
      const { reminder, jobId } = await scheduled({ threadId: BigInt(UNKNOWN_THREAD) });
      await fire(reminder, jobId);
      expect(telegram.callsOf('sendMessage')).toHaveLength(0);
      expect((await reload(reminder.id)).status).toBe('cancelled');
    });
  });

  describe('запізнений job після перезапуску', () => {
    beforeAll(() => {
      GROUP = GROUPS[1];
    });

    it('due_at минув 30 хв тому – позначка «запізнено на 30 хв»', async () => {
      const now = new Date();
      delivery.now = () => now;
      const dueAt = new Date(now.getTime() - 30 * 60_000);
      const { reminder, jobId } = await scheduled({ dueAt });
      await fire(reminder, jobId, new Date(dueAt.getTime() - 60 * 60_000));
      expect(String(lastSent().text)).toContain(uk.reminders.delivery.late(30));
      expect((await reload(reminder.id)).status).toBe('sent');
    });

    it('job без scheduledAt (поставлений до T12) – доставляє, запізнення від due_at', async () => {
      const now = new Date();
      delivery.now = () => now;
      const dueAt = new Date(now.getTime() - 15 * 60_000);
      const { reminder, jobId } = await scheduled({ dueAt });
      await fire(reminder, jobId, null);
      expect(String(lastSent().text)).toContain(uk.reminders.delivery.late(15));
      expect((await reload(reminder.id)).status).toBe('sent');
    });

    it('payload без scheduledAt проходить схему reminder.fire', () => {
      const id = '00000000-0000-4000-8000-000000000000';
      expect(fireJobSchema.safeParse({ reminderId: id }).success).toBe(true);
    });

    it('запізнення до 1 хв – без позначки', async () => {
      const now = new Date();
      delivery.now = () => now;
      const dueAt = new Date(now.getTime() - 50_000);
      const { reminder, jobId } = await scheduled({ dueAt });
      await fire(reminder, jobId, new Date(dueAt.getTime() - 60_000));
      expect(String(lastSent().text)).not.toContain('запізнено');
    });

    it('job поставлено вже після due_at ([Ок] після часу) – без позначки', async () => {
      const now = new Date();
      delivery.now = () => now;
      const dueAt = new Date(now.getTime() - 30 * 60_000);
      const { reminder, jobId } = await scheduled({ dueAt });
      await fire(reminder, jobId, new Date(now.getTime() - 5_000));
      expect(String(lastSent().text)).not.toContain('запізнено');
    });

    it(
      'справжній worker pg-boss одразу виконує job із due_at у минулому',
      { timeout: 25_000 },
      async () => {
        const { reminder } = await scheduled({ jobId: null, dueAt: new Date(Date.now() - 60_000) });
        const jobId = await jobs.scheduleFire(reminder.id, reminder.dueAt);
        await prisma.reminder.update({ where: { id: reminder.id }, data: { jobId } });
        const boss = await app.get(PgBossReminderJobs).instance();
        // Схема pg-boss спільна для тестових застосунків: job може взяти worker іншого файлу,
        // у якого інший allowlist чатів, – тож перевіряємо, що job виконано і статус змінився.
        await vi.waitFor(
          async () => {
            const [job] = await boss.findJobs(REMINDER_FIRE, { id: jobId });
            expect(job?.state).toBe('completed');
            expect((await reload(reminder.id)).status).not.toBe('scheduled');
          },
          { timeout: 20_000, interval: 200 },
        );
        const [job] = await boss.findJobs(REMINDER_FIRE, { id: jobId });
        expect(job?.retryLimit).toBeGreaterThan(0);
      },
    );
  });

  describe('кнопки', () => {
    beforeAll(() => {
      GROUP = GROUPS[2];
    });

    it('[Готово] від виконавця: done, кнопки прибрано, «✓ готово»', async () => {
      const { reminder, botMessageId } = await sent();
      await press(`rm:done:${reminder.id}`, botMessageId, MARTA);
      expect((await reload(reminder.id)).status).toBe('done');
      expect(lastToast()).toBe(uk.reminders.delivery.toasts.done);
      const edit = telegram.callsOf('editMessageText').at(-1)?.payload;
      expect(edit).toMatchObject({ chat_id: GROUP, message_id: botMessageId, parse_mode: 'HTML' });
      expect(String(edit?.text)).toMatch(/✓ готово$/);
      expect(edit?.reply_markup).toBeUndefined();
    });

    it('[+1 год] від автора: scheduled, due_at = момент натискання + 1 год, новий job', async () => {
      const { reminder, botMessageId } = await sent();
      const now = new Date();
      delivery.now = () => now;
      await press(`rm:snooze1h:${reminder.id}`, botMessageId, IVAN);
      const after = await reload(reminder.id);
      expect(after.status).toBe('scheduled');
      expect(after.dueAt).toEqual(new Date(now.getTime() + 60 * 60_000));
      expect(after.jobId).not.toBe(reminder.jobId);
      const [job] = await (
        await app.get(PgBossReminderJobs).instance()
      ).findJobs(REMINDER_FIRE, {
        id: after.jobId ?? '',
      });
      expect(job?.startAfter).toEqual(after.dueAt);
      const edit = telegram.callsOf('editMessageText').at(-1)?.payload;
      expect(String(edit?.text)).toContain('⏰ Перенесено на');
      expect(edit?.reply_markup).toBeUndefined();
    });

    it('[+1 год] від виконавця і тост із зоною виконавця', async () => {
      const { reminder, botMessageId } = await sent();
      await press(`rm:snooze1h:${reminder.id}`, botMessageId, MARTA);
      expect((await reload(reminder.id)).status).toBe('scheduled');
      expect(lastToast()).toContain('(Europe/Lisbon)');
    });

    it('[Завтра 10:00] від адміна: 10:00 наступного дня в зоні виконавця', async () => {
      const { reminder, botMessageId } = await sent();
      // 23:30 у Лісабоні → 10:00 наступного дня в Лісабоні. Дата – завтрашня від справжнього
      // часу: якби нова due_at була в минулому, справжній worker pg-boss одразу доставив би
      // нагадування знову (scheduled → sent), і тест залежав би від годинника.
      const lateEvening = DateTime.now()
        .setZone('Europe/Lisbon')
        .plus({ days: 1 })
        .set({ hour: 23, minute: 30, second: 0, millisecond: 0 });
      delivery.now = () => lateEvening.toJSDate();
      await press(`rm:tomorrow:${reminder.id}`, botMessageId, ADMIN);
      const after = await reload(reminder.id);
      expect(after.status).toBe('scheduled');
      expect(after.dueAt).toEqual(
        lateEvening.plus({ days: 1 }).set({ hour: 10, minute: 0 }).toJSDate(),
      );
    });

    it('сторонній учасник – тост, статус не змінюється', async () => {
      const { reminder, botMessageId } = await sent();
      for (const action of ['done', 'snooze1h', 'tomorrow']) {
        await press(`rm:${action}:${reminder.id}`, botMessageId, STRANGER);
        expect(lastToast()).toBe(uk.reminders.delivery.toasts.notAllowed);
      }
      expect((await reload(reminder.id)).status).toBe('sent');
      expect(telegram.callsOf('editMessageText')).toHaveLength(0);
    });
  });

  describe('кнопки: повторні натискання й збої', () => {
    beforeAll(() => {
      GROUP = GROUPS[3];
    });

    it('повторне натискання після [Готово] – «Вже оброблено»', async () => {
      const { reminder, botMessageId } = await sent();
      await press(`rm:done:${reminder.id}`, botMessageId, MARTA);
      await press(`rm:snooze1h:${reminder.id}`, botMessageId, MARTA);
      expect(lastToast()).toBe(uk.reminders.toasts.alreadyHandled);
      expect((await reload(reminder.id)).status).toBe('done');
    });

    it('нагадування з іншого чату – «не знайдено»', async () => {
      const { reminder, botMessageId } = await sent();
      await prisma.reminder.update({
        where: { id: reminder.id },
        data: { chatId: BigInt(GROUPS[0]) },
      });
      await press(`rm:done:${reminder.id}`, botMessageId, MARTA);
      expect(lastToast()).toBe(uk.reminders.toasts.notFound);
      await prisma.reminder.update({ where: { id: reminder.id }, data: { chatId: BigInt(GROUP) } });
    });

    it('job для перенесення не поставився – лишається sent зі старим due_at', async () => {
      const { reminder, botMessageId } = await sent();
      const spy = vi.spyOn(jobs, 'scheduleFire').mockRejectedValueOnce(new Error('db down'));
      await press(`rm:snooze1h:${reminder.id}`, botMessageId, MARTA);
      spy.mockRestore();
      const after = await reload(reminder.id);
      expect(after.status).toBe('sent');
      expect(after.dueAt).toEqual(reminder.dueAt);
      expect(after.jobId).toBe(reminder.jobId);
      expect(lastToast()).toBe(uk.reminders.toasts.failed);
    });

    it('перенесене нагадування знову доставляється новим job', async () => {
      const { reminder, botMessageId } = await sent();
      await press(`rm:snooze1h:${reminder.id}`, botMessageId, MARTA);
      const after = await reload(reminder.id);
      await fire(after, after.jobId ?? '');
      expect((await reload(reminder.id)).status).toBe('sent');
      expect(telegram.callsOf('sendMessage')).toHaveLength(2);
    });
  });

  describe('повтор через 24 год', () => {
    beforeAll(() => {
      GROUP = GROUPS[4];
    });

    it('без реакції: одне повторне нагадування, repeat_sent = true, старі кнопки прибрано', async () => {
      const { reminder, botMessageId } = await sent();
      await delivery.handleRepeat({ reminderId: reminder.id, botMessageId: BigInt(botMessageId) });
      const after = await reload(reminder.id);
      expect(after.repeatSent).toBe(true);
      expect(after.status).toBe('sent');
      const payload = lastSent();
      expect(String(payload.text)).toBe(
        uk.reminders.delivery.repeat('@t12_marta', 'Звіт &lt;клієнту&gt; &amp; рахунок'),
      );
      expect(payload).toMatchObject({ message_thread_id: SALES });
      expect(buttons(payload)[0]).toBe(`rm:done:${reminder.id}`);
      expect(buttons(payload)).toContain(`rm:sn:15m:${reminder.id}`);
      expect(after.botMessageId).not.toBe(BigInt(botMessageId));
      expect(telegram.callsOf('editMessageReplyMarkup').at(-1)?.payload).toMatchObject({
        chat_id: GROUP,
        message_id: botMessageId,
      });

      // Другий повтор не надсилається.
      await delivery.handleRepeat({ reminderId: reminder.id, botMessageId: BigInt(botMessageId) });
      await delivery.handleRepeat({
        reminderId: reminder.id,
        botMessageId: after.botMessageId ?? 0n,
      });
      expect(telegram.callsOf('sendMessage')).toHaveLength(2);
    });

    it('після [Готово] повтору немає', async () => {
      const { reminder, botMessageId } = await sent();
      await press(`rm:done:${reminder.id}`, botMessageId, MARTA);
      await delivery.handleRepeat({ reminderId: reminder.id, botMessageId: BigInt(botMessageId) });
      expect(telegram.callsOf('sendMessage')).toHaveLength(1);
      expect((await reload(reminder.id)).repeatSent).toBe(false);
    });

    it('після [+1 год] старий повтор не спрацьовує й після нової доставки', async () => {
      const { reminder, botMessageId } = await sent();
      await press(`rm:snooze1h:${reminder.id}`, botMessageId, MARTA);
      await delivery.handleRepeat({ reminderId: reminder.id, botMessageId: BigInt(botMessageId) });
      expect(telegram.callsOf('sendMessage')).toHaveLength(1);

      const snoozed = await reload(reminder.id);
      await fire(snoozed, snoozed.jobId ?? '');
      await delivery.handleRepeat({ reminderId: reminder.id, botMessageId: BigInt(botMessageId) });
      expect(telegram.callsOf('sendMessage')).toHaveLength(2);
    });

    it('повтор уже був – нова доставка після перенесення повтор не ставить', async () => {
      const scheduleRepeat = vi.spyOn(jobs, 'scheduleRepeat');
      const { reminder, jobId } = await scheduled({ repeatSent: true });
      await fire(reminder, jobId);
      expect(scheduleRepeat).not.toHaveBeenCalled();
      scheduleRepeat.mockRestore();
    });

    it('job повтору стоїть у pg-boss на доставку + 24 год', async () => {
      const now = new Date();
      delivery.now = () => now;
      const { reminder, botMessageId } = await sent();
      const found = await (
        await app.get(PgBossReminderJobs).instance()
      ).findJobs(REMINDER_REPEAT, { data: { reminderId: reminder.id } });
      expect(found).toHaveLength(1);
      expect(found[0]?.startAfter).toEqual(new Date(now.getTime() + REPEAT_AFTER_MS));
      expect(found[0]?.data).toEqual({
        reminderId: reminder.id,
        botMessageId: String(botMessageId),
      });
    });
  });
});
