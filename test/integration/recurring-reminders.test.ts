import { randomUUID } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';
import type { User } from 'grammy/types';
import { DateTime } from 'luxon';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { RemindCommand } from '../../src/commands/remind.cmd';
import { ReminderDelivery } from '../../src/commands/reminder-delivery';
import { encodeTodoCallback, type TodoState } from '../../src/commands/todo-view';
import { TopicsLoader } from '../../src/config/topics.loader';
import { PrismaService } from '../../src/db/prisma.service';
import type { Reminder, ReminderSeries } from '../../src/generated/prisma/client';
import { uk } from '../../src/i18n/uk';
import { REMINDER_JOBS, type ReminderJobs } from '../../src/reminders/jobs';
import { cancelSeriesCallback } from '../../src/reminders/keyboards';
import { nextOccurrence } from '../../src/reminders/recurrence';
import { SeriesService } from '../../src/reminders/series.service';
import { createTestApp } from '../helpers/app';
import { type FakeTelegram, groupMessage, supergroup } from '../helpers/fake-telegram';

// T25: повторювані нагадування. Свої чати й користувачі (test-isolation). Кожен тест – у своєму
// чаті: throttler Bot API пропускає лише 20 викликів на хвилину в одну групу.
const GROUPS = Array.from({ length: 20 }, (_, i) => -1002525252501 - i);
let groupIndex = 0;
let GROUP: number = GROUPS[0] ?? 0;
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
    title: Тест серій
    threads:
      general: null
      sales: ${SALES}`,
).join('\n')}
`;
const KYIV = 'Europe/Kyiv';
const LISBON = 'Europe/Lisbon';
const IVAN: User = { id: 7251, is_bot: false, first_name: 'Іван', username: 't25_ivan' };
const MARTA: User = { id: 7252, is_bot: false, first_name: 'Марта', username: 't25_marta' };
const ADMIN: User = { id: 7253, is_bot: false, first_name: 'Адмін', username: 't25_admin' };
const STRANGER: User = { id: 7254, is_bot: false, first_name: 'Гість', username: 't25_guest' };
const USERS = [IVAN, MARTA, ADMIN, STRANGER].map((user) => BigInt(user.id));
const MONDAY_10 = { kind: 'weekly', weekday: 1, hour: 10, minute: 0 } as const;
/** Повідомлення бота зі списком /todo. */
const TODO_MESSAGE = 88_001;

interface Button {
  text: string;
  data: string;
}

describe('T25: повторювані нагадування', () => {
  let app: INestApplication;
  let telegram: FakeTelegram;
  let prisma: PrismaService;
  let delivery: ReminderDelivery;
  let series: SeriesService;
  let jobs: ReminderJobs;
  let nextMessageId = 880_000;
  let nextCallbackId = 1;

  async function cleanup(): Promise<void> {
    await prisma.reminder.deleteMany({ where: { chatId: { in: CHAT_IDS } } });
    await prisma.reminderSeries.deleteMany({ where: { chatId: { in: CHAT_IDS } } });
    await prisma.message.deleteMany({ where: { chatId: { in: CHAT_IDS } } });
    await prisma.user.deleteMany({ where: { tgId: { in: USERS } } });
  }

  async function send(text: string, from: User = IVAN): Promise<void> {
    telegram.push({
      message: groupMessage({
        chatId: GROUP,
        threadId: SALES,
        text,
        from,
        messageId: nextMessageId++,
        ...(text.startsWith('/')
          ? {
              extra: {
                entities: [
                  { type: 'bot_command', offset: 0, length: text.split(' ')[0]?.length ?? 0 },
                ],
              },
            }
          : {}),
      }),
    });
    await telegram.drain();
  }

  async function press(data: string, from: User = IVAN, messageId = TODO_MESSAGE): Promise<void> {
    telegram.push({
      callback_query: {
        id: `t25-${nextCallbackId++}`,
        from,
        chat_instance: '1',
        data,
        message: {
          message_id: messageId,
          date: Math.floor(Date.now() / 1000),
          chat: supergroup(GROUP),
          is_topic_message: true,
          message_thread_id: SALES,
          text: 'повідомлення',
        },
      },
    });
    await telegram.drain();
  }

  function rowsOf(markup: unknown): Button[][] {
    const keyboard = (
      markup as { inline_keyboard?: { text: string; callback_data?: string }[][] } | undefined
    )?.inline_keyboard;
    return (keyboard ?? []).map((row) =>
      row.map((b) => ({ text: b.text, data: String(b.callback_data) })),
    );
  }

  function lastSent(): { text: string; rows: Button[][] } {
    const call = telegram.callsOf('sendMessage').at(-1);
    return { text: String(call?.payload.text), rows: rowsOf(call?.payload.reply_markup) };
  }

  function lastToast(): string {
    return String(telegram.callsOf('answerCallbackQuery').at(-1)?.payload.text);
  }

  async function seriesOf(id: string): Promise<ReminderSeries> {
    const reminder = await reload(id);
    return prisma.reminderSeries.findUniqueOrThrow({ where: { id: reminder.seriesId ?? '' } });
  }

  async function reload(id: string): Promise<Reminder> {
    return prisma.reminder.findUniqueOrThrow({ where: { id } });
  }

  async function occurrences(seriesId: string): Promise<Reminder[]> {
    return prisma.reminder.findMany({ where: { seriesId }, orderBy: { occursAt: 'asc' } });
  }

  /** Серія «щопонеділка о 10:00» (зона Київ) від Івана для Марти і її входження. */
  async function createSeries(
    occursAt: Date,
    overrides: Partial<Omit<Reminder, 'id'>> = {},
  ): Promise<{ series: ReminderSeries; occurrence: Reminder; jobId: string }> {
    const created = await prisma.reminderSeries.create({
      data: {
        chatId: BigInt(GROUP),
        creatorId: BigInt(IVAN.id),
        kind: 'weekly',
        weekday: 1,
        hour: 10,
        minute: 0,
        timezone: KYIV,
      },
    });
    const jobId = randomUUID();
    const occurrence = await prisma.reminder.create({
      data: {
        chatId: BigInt(GROUP),
        threadId: BigInt(SALES),
        sourceMessageId: 900n,
        creatorId: BigInt(IVAN.id),
        assigneeId: BigInt(MARTA.id),
        text: 'тижневий звіт',
        dueAt: occursAt,
        occursAt,
        status: 'scheduled',
        origin: 'command',
        jobId,
        seriesId: created.id,
        ...overrides,
      },
    });
    return { series: created, occurrence, jobId };
  }

  /** Понеділок 10:00 за Києвом у минулому – входження вже настав час доставити. */
  function lastMonday(): Date {
    return nextOccurrence(
      MONDAY_10,
      KYIV,
      DateTime.now().setZone(KYIV).minus({ days: 7 }).toJSDate(),
    );
  }

  async function fire(reminder: Reminder, jobId: string): Promise<void> {
    await delivery.handleFire({ reminderId: reminder.id, jobId, scheduledAt: reminder.dueAt });
  }

  const todoState = (): TodoState => ({ mode: 'all', page: 1, invokerId: BigInt(IVAN.id) });

  beforeAll(async () => {
    ({ app, telegram } = await createTestApp({ ALLOWED_CHAT_IDS: GROUPS.join(',') }));
    await app.init();
    prisma = app.get(PrismaService);
    delivery = app.get(ReminderDelivery);
    series = app.get(SeriesService);
    jobs = app.get<ReminderJobs>(REMINDER_JOBS);
    await app.get(TopicsLoader).load(TOPICS_YAML);
    await telegram.waitForPolling(45_000);
    telegram.on('getChatMember', (p) => ({
      status: p.user_id === ADMIN.id ? 'administrator' : 'member',
      user: { id: p.user_id, is_bot: false, first_name: 'x' },
    }));
  }, 60_000);

  beforeEach(async () => {
    GROUP = GROUPS[groupIndex++] ?? 0;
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
          timezone: LISBON,
        },
      ],
    });
  });

  afterAll(async () => {
    await cleanup();
    await app.close();
  });

  describe('/remind з правилом', () => {
    it('«/remind щопонеділка о 10 звіт»: підтвердження з правилом, [Ок] – scheduled', async () => {
      const before = new Date();
      await send('/remind щопонеділка о 10 звіт');
      const reminder = await prisma.reminder.findFirstOrThrow({
        where: { chatId: BigInt(GROUP) },
      });
      const expected = nextOccurrence(MONDAY_10, KYIV, before);
      expect(reminder).toMatchObject({
        status: 'proposed',
        text: 'звіт',
        dueAt: expected,
        occursAt: expected,
        assigneeId: BigInt(IVAN.id),
      });
      expect(await seriesOf(reminder.id)).toMatchObject({
        kind: 'weekly',
        weekday: 1,
        monthDay: null,
        hour: 10,
        minute: 0,
        timezone: KYIV,
        cancelledAt: null,
      });
      const { text, rows } = lastSent();
      expect(text).toContain('🔁');
      expect(text).toContain('щопонеділка о 10:00');
      expect(text).toContain(`(${KYIV})`);
      expect(rows.flat().map((b) => b.data)).toEqual([
        `rm:ok:${reminder.id}`,
        `rm:cancel:${reminder.id}`,
      ]);

      await press(`rm:ok:${reminder.id}`, IVAN, Number(reminder.botMessageId));
      const confirmed = await reload(reminder.id);
      expect(confirmed.status).toBe('scheduled');
      expect(confirmed.jobId).not.toBeNull();
      const edited = telegram.callsOf('editMessageText').at(-1);
      expect(String(edited?.payload.text)).toContain('щопонеділка о 10:00');
    });

    it('«/remind every 1 10:00 рахунки» і «нагадай мені щоп’ятниці о 17 звіт» – серії', async () => {
      await send('/remind every 1 10:00 рахунки');
      await send('нагадай мені щоп’ятниці о 17 звіт');
      const created = await prisma.reminderSeries.findMany({
        where: { chatId: BigInt(GROUP) },
        orderBy: { createdAt: 'asc' },
      });
      expect(created.map((s) => [s.kind, s.weekday, s.monthDay, s.hour])).toEqual([
        ['monthly', null, 1, 10],
        ['weekly', 5, null, 17],
      ]);
      expect(lastSent().text).toContain("щоп'ятниці о 17:00");
    });

    it('«/remind @user every пн 09:30 …» – виконавець з групи, зона правила – автора', async () => {
      await send('/remind @t25_nobody every пн 09:30 стендап');
      expect(lastSent().text).toBe(uk.reminders.unknownUser('t25_nobody'));
      // Марта писала в групі – тепер її знаємо.
      await send('привіт', MARTA);
      await send('/remind @t25_marta every пн 09:30 стендап');
      const reminder = await prisma.reminder.findFirstOrThrow({
        where: { chatId: BigInt(GROUP) },
      });
      expect(reminder.assigneeId).toBe(BigInt(MARTA.id));
      expect((await seriesOf(reminder.id)).timezone).toBe(KYIV);
      expect(lastSent().text).toContain('@t25_marta');
    });

    it('невалідне правило – підказка, нічого в БД', async () => {
      await send('/remind щопонеділка о 25 звіт');
      expect(lastSent().text).toBe(uk.reminders.series.invalid);
      await send('/remind кожного 32-го числа рахунки');
      expect(lastSent().text).toBe(uk.reminders.series.invalid);
      expect(await prisma.reminderSeries.count({ where: { chatId: BigInt(GROUP) } })).toBe(0);
      expect(await prisma.reminder.count({ where: { chatId: BigInt(GROUP) } })).toBe(0);
    });

    it('10 хв без [Ок] – серія закривається', async () => {
      await send('/remind щопонеділка о 10 звіт');
      const reminder = await prisma.reminder.findFirstOrThrow({
        where: { chatId: BigInt(GROUP) },
      });
      await app.get(RemindCommand).handleExpire({ reminderId: reminder.id });
      expect((await reload(reminder.id)).status).toBe('cancelled');
      expect((await seriesOf(reminder.id)).cancelledAt).not.toBeNull();
    });

    it('[Скасувати] на підтвердженні закриває серію', async () => {
      await send('/remind щопонеділка о 10 звіт');
      const reminder = await prisma.reminder.findFirstOrThrow({
        where: { chatId: BigInt(GROUP) },
      });
      await press(`rm:cancel:${reminder.id}`, IVAN, Number(reminder.botMessageId));
      expect((await reload(reminder.id)).status).toBe('cancelled');
      expect((await seriesOf(reminder.id)).cancelledAt).not.toBeNull();
    });
  });

  describe('наступне входження', () => {
    it('доставка створює наступне входження рівно один раз; на доставці – [Скасувати серію]', async () => {
      const occursAt = lastMonday();
      const { series: created, occurrence, jobId } = await createSeries(occursAt);
      const scheduleFire = vi.spyOn(jobs, 'scheduleFire');
      await fire(occurrence, jobId);
      await fire(occurrence, jobId);
      await series.ensureNext(await reload(occurrence.id), new Date());

      const all = await occurrences(created.id);
      expect(all.map((r) => r.status)).toEqual(['sent', 'scheduled']);
      const next = all[1];
      expect(next?.occursAt).toEqual(nextOccurrence(MONDAY_10, KYIV, new Date()));
      expect(next).toMatchObject({
        text: 'тижневий звіт',
        assigneeId: BigInt(MARTA.id),
        threadId: BigInt(SALES),
      });
      expect(next?.jobId).not.toBeNull();
      expect(scheduleFire).toHaveBeenCalledTimes(1);
      scheduleFire.mockRestore();

      const buttons = lastSent().rows.flat();
      expect(buttons.at(-1)).toEqual({
        text: uk.reminders.series.buttons.cancel,
        data: cancelSeriesCallback(occurrence.id),
      });
    });

    it('після рестарту (job наступного не поставився, повтор job доставки) – одне входження з job', async () => {
      const { series: created, occurrence, jobId } = await createSeries(lastMonday());
      const scheduleFire = vi
        .spyOn(jobs, 'scheduleFire')
        .mockRejectedValueOnce(new Error('pg-boss down'));
      await expect(fire(occurrence, jobId)).rejects.toThrow('pg-boss down');
      // Доставка вже в чаті, наступне входження є, але без job.
      expect(telegram.callsOf('sendMessage')).toHaveLength(1);
      let all = await occurrences(created.id);
      expect(all.map((r) => [r.status, r.jobId === null])).toEqual([
        ['sent', false],
        ['scheduled', true],
      ]);

      // pg-boss повторює той самий job: повідомлення не дублюється, наступне отримує job.
      await fire(occurrence, jobId);
      expect(telegram.callsOf('sendMessage')).toHaveLength(1);
      all = await occurrences(created.id);
      expect(all).toHaveLength(2);
      expect(all[1]?.jobId).not.toBeNull();
      scheduleFire.mockRestore();
    });

    it('паралельні виклики ensureNext – одне входження', async () => {
      const { series: created, occurrence } = await createSeries(lastMonday(), {
        status: 'sent',
      });
      await Promise.all([
        series.ensureNext(occurrence, new Date()),
        series.ensureNext(occurrence, new Date()),
        series.ensureNext(occurrence, new Date()),
      ]);
      expect(await occurrences(created.id)).toHaveLength(2);
    });

    it('відкладене входження не зсуває наступне', async () => {
      // Пн 10:00, відкладено на 15:00; доставка о 15:00 – наступне пн 10:00, а не 15:00.
      const occursAt = DateTime.fromISO('2031-01-06T10:00', { zone: KYIV }).toJSDate();
      const snoozed = DateTime.fromISO('2031-01-06T15:00', { zone: KYIV }).toJSDate();
      const {
        series: created,
        occurrence,
        jobId,
      } = await createSeries(occursAt, {
        dueAt: snoozed,
      });
      delivery.now = () => snoozed;
      await fire(occurrence, jobId);
      const next = (await occurrences(created.id))[1];
      expect(next?.dueAt).toEqual(DateTime.fromISO('2031-01-13T10:00', { zone: KYIV }).toJSDate());
    });

    it('відкладання доставленого входження через кнопку не створює ще одного', async () => {
      const { series: created, occurrence, jobId } = await createSeries(lastMonday());
      await fire(occurrence, jobId);
      const delivered = await reload(occurrence.id);
      await press(`rm:sn:1h:${occurrence.id}`, MARTA, Number(delivered.botMessageId));
      expect((await reload(occurrence.id)).status).toBe('scheduled');
      const all = await occurrences(created.id);
      expect(all).toHaveLength(2);
      // Повторна доставка відкладеного – наступне те саме.
      const snoozed = await reload(occurrence.id);
      await fire(snoozed, snoozed.jobId ?? '');
      expect(await occurrences(created.id)).toHaveLength(2);
    });
  });

  describe('скасування', () => {
    it('[✓ N] у /todo закриває лише поточне входження – серія йде далі', async () => {
      const occursAt = nextOccurrence(MONDAY_10, KYIV, new Date());
      const { series: created, occurrence } = await createSeries(occursAt);
      await press(
        encodeTodoCallback({ op: 'done', state: todoState(), reminderId: occurrence.id }),
        MARTA,
      );
      expect(lastToast()).toBe(uk.reminders.delivery.toasts.done);
      const all = await occurrences(created.id);
      expect(all.map((r) => r.status)).toEqual(['done', 'scheduled']);
      expect(all[1]?.occursAt).toEqual(nextOccurrence(MONDAY_10, KYIV, occursAt));
      expect(
        (await prisma.reminderSeries.findUniqueOrThrow({ where: { id: created.id } })).cancelledAt,
      ).toBeNull();
    });

    it('[Готово] на доставленому – лише це входження', async () => {
      const { series: created, occurrence, jobId } = await createSeries(lastMonday());
      await fire(occurrence, jobId);
      await press(
        `rm:done:${occurrence.id}`,
        MARTA,
        Number((await reload(occurrence.id)).botMessageId),
      );
      const all = await occurrences(created.id);
      expect(all.map((r) => r.status)).toEqual(['done', 'scheduled']);
    });

    it('[Скасувати серію] на доставленому: нових немає, доставлене лишається, кнопки T21 без серії', async () => {
      const { series: created, occurrence, jobId } = await createSeries(lastMonday());
      await fire(occurrence, jobId);
      const delivered = await reload(occurrence.id);
      const cancelFire = vi.spyOn(jobs, 'cancelFire');
      await press(cancelSeriesCallback(occurrence.id), MARTA, Number(delivered.botMessageId));
      expect(lastToast()).toBe(uk.reminders.series.toasts.cancelled);

      const all = await occurrences(created.id);
      expect(all.map((r) => r.status)).toEqual(['sent', 'cancelled']);
      expect(cancelFire).toHaveBeenCalledWith(all[1]?.jobId);
      cancelFire.mockRestore();
      expect(
        (await prisma.reminderSeries.findUniqueOrThrow({ where: { id: created.id } })).cancelledAt,
      ).not.toBeNull();
      const markup = telegram.callsOf('editMessageReplyMarkup').at(-1);
      const data = rowsOf(markup?.payload.reply_markup)
        .flat()
        .map((b) => b.data);
      expect(data).toContain(`rm:done:${occurrence.id}`);
      expect(data).not.toContain(cancelSeriesCallback(occurrence.id));

      // Доставлене входження далі працює; повтор – «вже скасовано»; нових входжень немає.
      await press(cancelSeriesCallback(occurrence.id), MARTA, Number(delivered.botMessageId));
      expect(lastToast()).toBe(uk.reminders.series.toasts.alreadyCancelled);
      await press(`rm:done:${occurrence.id}`, MARTA, Number(delivered.botMessageId));
      expect((await reload(occurrence.id)).status).toBe('done');
      expect(await series.ensureNext(await reload(occurrence.id), new Date())).toBeNull();
      expect(await occurrences(created.id)).toHaveLength(2);
    });

    it('[Скасувати серію] після відкладання доставленого: відкладене лишається, наступне скасоване', async () => {
      const { series: created, occurrence, jobId } = await createSeries(lastMonday());
      await fire(occurrence, jobId);
      const message = Number((await reload(occurrence.id)).botMessageId);
      await press(`rm:sn:1h:${occurrence.id}`, MARTA, message);
      expect((await reload(occurrence.id)).status).toBe('scheduled');
      await press(cancelSeriesCallback(occurrence.id), MARTA, message);
      expect(lastToast()).toBe(uk.reminders.series.toasts.cancelled);
      expect((await occurrences(created.id)).map((r) => r.status)).toEqual([
        'scheduled',
        'cancelled',
      ]);
    });

    it('скасована серія: job уже скасованого входження нічого не надсилає і не створює', async () => {
      const occursAt = nextOccurrence(MONDAY_10, KYIV, new Date());
      const { series: created, occurrence, jobId } = await createSeries(occursAt);
      expect((await series.cancel(occurrence.id, BigInt(GROUP), new Date())).ok).toBe(true);
      await fire(occurrence, jobId);
      expect(telegram.callsOf('sendMessage')).toHaveLength(0);
      expect((await occurrences(created.id)).map((r) => r.status)).toEqual(['cancelled']);
    });

    it('доставка в особисті (T23): [Скасувати серію] під повідомленням і в особистих', async () => {
      await prisma.user.update({
        where: { tgId: BigInt(MARTA.id) },
        data: { delivery: 'dm', dmStartedAt: new Date() },
      });
      const { series: created, occurrence, jobId } = await createSeries(lastMonday());
      await fire(occurrence, jobId);
      const dm = telegram.callsOf('sendMessage').at(-1);
      expect(dm?.payload.chat_id).toBe(MARTA.id);
      expect(rowsOf(dm?.payload.reply_markup).flat().at(-1)?.data).toBe(
        cancelSeriesCallback(occurrence.id),
      );
      const messageId = Number((await reload(occurrence.id)).botMessageId);
      telegram.push({
        callback_query: {
          id: `t25-${nextCallbackId++}`,
          from: MARTA,
          chat_instance: '1',
          data: cancelSeriesCallback(occurrence.id),
          message: {
            message_id: messageId,
            date: Math.floor(Date.now() / 1000),
            chat: { id: MARTA.id, type: 'private', first_name: MARTA.first_name },
            text: 'нагадування',
          },
        },
      });
      await telegram.drain();
      expect(lastToast()).toBe(uk.reminders.series.toasts.cancelled);
      expect((await occurrences(created.id)).map((r) => r.status)).toEqual(['sent', 'cancelled']);
      expect(telegram.callsOf('editMessageReplyMarkup').at(-1)?.payload.chat_id).toBe(MARTA.id);
    });

    it('права на [Скасувати серію]: стороння людина – ні, адмін – так', async () => {
      const { series: created, occurrence, jobId } = await createSeries(lastMonday());
      await fire(occurrence, jobId);
      const message = Number((await reload(occurrence.id)).botMessageId);
      await press(cancelSeriesCallback(occurrence.id), STRANGER, message);
      expect(lastToast()).toBe(uk.reminders.delivery.toasts.notAllowed);
      expect(
        (await prisma.reminderSeries.findUniqueOrThrow({ where: { id: created.id } })).cancelledAt,
      ).toBeNull();
      await press(cancelSeriesCallback(occurrence.id), ADMIN, message);
      expect(lastToast()).toBe(uk.reminders.series.toasts.cancelled);
    });
  });

  describe('/todo', () => {
    it('правило біля входження і [✗🔁 N]; [✗🔁 N] від сторонньої людини – відмова, від автора – серія скасована', async () => {
      const occursAt = nextOccurrence(MONDAY_10, KYIV, new Date());
      const { series: created, occurrence } = await createSeries(occursAt);
      // Звичайне нагадування поруч – без правила і без кнопки серії.
      await prisma.reminder.create({
        data: {
          chatId: BigInt(GROUP),
          threadId: BigInt(SALES),
          sourceMessageId: 901n,
          creatorId: BigInt(IVAN.id),
          assigneeId: BigInt(IVAN.id),
          text: 'разове',
          dueAt: new Date(occursAt.getTime() + 60_000),
          status: 'scheduled',
          origin: 'command',
          jobId: randomUUID(),
        },
      });
      await send('/todo all');
      const { text, rows } = lastSent();
      const lines = text.split('\n');
      expect(lines[1]).toContain('🔁 щопонеділка о 10:00');
      expect(lines[1]).toContain('тижневий звіт');
      expect(lines[2]).not.toContain('🔁');
      expect(rows.map((row) => row.map((b) => b.text))).toEqual([
        [uk.todo.buttons.done(1), uk.todo.buttons.snooze(1), uk.todo.buttons.cancelSeries(1)],
        [uk.todo.buttons.done(2), uk.todo.buttons.snooze(2)],
      ]);
      const cancel = rows[0]?.[2]?.data ?? '';
      expect(Buffer.byteLength(cancel)).toBeLessThanOrEqual(64);

      await press(cancel, STRANGER);
      expect(lastToast()).toBe(uk.reminders.delivery.toasts.notAllowed);
      expect((await reload(occurrence.id)).status).toBe('scheduled');

      await press(cancel, IVAN);
      expect(lastToast()).toBe(uk.reminders.series.toasts.cancelled);
      expect((await occurrences(created.id)).map((r) => r.status)).toEqual(['cancelled']);
      // Перемальований список – без скасованого входження.
      const redrawn = telegram
        .callsOf('editMessageText')
        .filter((c) => c.payload.message_id === TODO_MESSAGE)
        .at(-1);
      expect(String(redrawn?.payload.text)).not.toContain('тижневий звіт');
    });
  });
});
