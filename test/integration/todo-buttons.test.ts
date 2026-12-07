import { randomUUID } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';
import type { User } from 'grammy/types';
import { DateTime } from 'luxon';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ReminderDelivery } from '../../src/commands/reminder-delivery';
import {
  CALLBACK_DATA_LIMIT,
  decodeTodoCallback,
  encodeTodoCallback,
  type TodoState,
} from '../../src/commands/todo-view';
import { TopicsLoader } from '../../src/config/topics.loader';
import { PrismaService } from '../../src/db/prisma.service';
import type { Reminder, ReminderStatus } from '../../src/generated/prisma/client';
import { uk } from '../../src/i18n/uk';
import { REMINDER_JOBS, type ReminderJobs } from '../../src/reminders/jobs';
import { SNOOZE_VARIANTS, snoozeDueAt } from '../../src/reminders/snooze';
import { createTestApp } from '../helpers/app';
import { type FakeTelegram, groupMessage, supergroup } from '../helpers/fake-telegram';

// T22: кнопки під /todo. Свої чати й користувачі (test-isolation). Кожен тест – у своєму чаті:
// throttler Bot API пропускає лише 20 викликів на хвилину в одну групу.
const GROUPS = Array.from({ length: 20 }, (_, i) => -1002323232301 - i);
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
    title: Тест /todo
    threads:
      general: null
      sales: ${SALES}`,
).join('\n')}
`;
const LISBON = 'Europe/Lisbon';
const IVAN: User = { id: 7221, is_bot: false, first_name: 'Іван', username: 't22_ivan' };
const MARTA: User = { id: 7222, is_bot: false, first_name: 'Марта', username: 't22_marta' };
const ADMIN: User = { id: 7223, is_bot: false, first_name: 'Адмін', username: 't22_admin' };
const STRANGER: User = { id: 7224, is_bot: false, first_name: 'Гість', username: 't22_guest' };
const USERS = [IVAN, MARTA, ADMIN, STRANGER].map((user) => BigInt(user.id));
/** Повідомлення бота зі списком /todo – кнопки натискаються на ньому. */
const TODO_MESSAGE = 77_001;
/** Повідомлення доставки для `sent`. */
const DELIVERY_MESSAGE = 77_002;

interface Button {
  text: string;
  data: string;
}

describe('T22: /todo з кнопками', () => {
  let app: INestApplication;
  let telegram: FakeTelegram;
  let prisma: PrismaService;
  let delivery: ReminderDelivery;
  let jobs: ReminderJobs;
  let nextMessageId = 700_000;
  let nextCallbackId = 1;

  async function cleanup(): Promise<void> {
    await prisma.reminder.deleteMany({ where: { chatId: { in: CHAT_IDS } } });
    await prisma.message.deleteMany({ where: { chatId: { in: CHAT_IDS } } });
    await prisma.user.deleteMany({ where: { tgId: { in: USERS } } });
  }

  /** Нагадування від Івана для Марти (зона Лісабон), за замовчуванням ще не доставлене. */
  async function create(
    count = 1,
    overrides: { status?: ReminderStatus; creatorId?: bigint; assigneeId?: bigint } = {},
  ): Promise<Reminder[]> {
    const {
      status = 'scheduled',
      creatorId = BigInt(IVAN.id),
      assigneeId = BigInt(MARTA.id),
    } = overrides;
    const created: Reminder[] = [];
    for (let i = 0; i < count; i += 1) {
      created.push(
        await prisma.reminder.create({
          data: {
            chatId: BigInt(GROUP),
            threadId: BigInt(SALES),
            sourceMessageId: BigInt(900 + i),
            creatorId,
            assigneeId,
            text: `задача ${i + 1}`,
            dueAt: new Date(Date.UTC(2031, 0, 1, 9, i)),
            status,
            origin: 'command',
            jobId: randomUUID(),
            // У `scheduled` це підтвердження /remind, у `sent` – повідомлення доставки.
            botMessageId: BigInt(status === 'sent' ? DELIVERY_MESSAGE : 66_000 + i),
          },
        }),
      );
    }
    return created;
  }

  async function reload(id: string): Promise<Reminder> {
    return prisma.reminder.findUniqueOrThrow({ where: { id } });
  }

  async function todo(args = '', from: User = IVAN): Promise<void> {
    const text = `/todo${args}`;
    telegram.push({
      message: groupMessage({
        chatId: GROUP,
        threadId: SALES,
        text,
        from,
        messageId: nextMessageId++,
        extra: { entities: [{ type: 'bot_command', offset: 0, length: 5 }] },
      }),
    });
    await telegram.drain();
  }

  async function press(data: string, from: User = IVAN): Promise<void> {
    telegram.push({
      callback_query: {
        id: `t22-${nextCallbackId++}`,
        from,
        chat_instance: '1',
        data,
        message: {
          message_id: TODO_MESSAGE,
          date: Math.floor(Date.now() / 1000),
          chat: supergroup(GROUP),
          is_topic_message: true,
          message_thread_id: SALES,
          text: 'список',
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

  function sentList(): { text: string; rows: Button[][] } {
    const call = telegram.callsOf('sendMessage').at(-1);
    return { text: String(call?.payload.text), rows: rowsOf(call?.payload.reply_markup) };
  }

  /** Останнє перемальовування списку (`editMessageText` повідомлення /todo). */
  function redrawn(): { text: string; rows: Button[][] } | null {
    const call = telegram
      .callsOf('editMessageText')
      .filter((c) => c.payload.message_id === TODO_MESSAGE)
      .at(-1);
    return call
      ? { text: String(call.payload.text), rows: rowsOf(call.payload.reply_markup) }
      : null;
  }

  function button(rows: Button[][], text: string): string {
    const found = rows.flat().find((b) => b.text === text);
    if (!found) {
      throw new Error(`немає кнопки ${text}`);
    }
    return found.data;
  }

  function lastToast(): string {
    return String(telegram.callsOf('answerCallbackQuery').at(-1)?.payload.text);
  }

  function edits(): number {
    return (
      telegram.callsOf('editMessageText').length + telegram.callsOf('editMessageReplyMarkup').length
    );
  }

  /** Завтра у Лісабоні – щоб нові due_at гарантовано були в майбутньому. */
  function tomorrowAt(hour: number, minute = 0): Date {
    return DateTime.now()
      .setZone(LISBON)
      .plus({ days: 1 })
      .set({ hour, minute, second: 0, millisecond: 0 })
      .toJSDate();
  }

  const state = (overrides: Partial<TodoState> = {}): TodoState => ({
    mode: 'me',
    page: 1,
    invokerId: BigInt(IVAN.id),
    ...overrides,
  });

  beforeAll(async () => {
    ({ app, telegram } = await createTestApp({ ALLOWED_CHAT_IDS: GROUPS.join(',') }));
    await app.init();
    prisma = app.get(PrismaService);
    delivery = app.get(ReminderDelivery);
    jobs = app.get<ReminderJobs>(REMINDER_JOBS);
    await app.get(TopicsLoader).load(TOPICS_YAML);
    // На старті бот перевіряє права в кожному з 20 чатів через throttler – це кілька секунд.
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

  it('під /todo – [✓ N] і [⏰ N] для кожного рядка, callback ≤ 64 байт', async () => {
    const [, , third] = await create(3);
    await todo();
    const { text, rows } = sentList();
    expect(text.split('\n')).toHaveLength(4);
    expect(rows.flat().map((b) => b.text)).toEqual([
      uk.todo.buttons.done(1),
      uk.todo.buttons.snooze(1),
      uk.todo.buttons.done(2),
      uk.todo.buttons.snooze(2),
      uk.todo.buttons.done(3),
      uk.todo.buttons.snooze(3),
    ]);
    expect(decodeTodoCallback(button(rows, uk.todo.buttons.done(3)))).toEqual({
      op: 'done',
      state: state(),
      reminderId: third?.id,
    });
    for (const b of rows.flat()) {
      expect(decodeTodoCallback(b.data)).not.toBeNull();
      expect(Buffer.byteLength(b.data)).toBeLessThanOrEqual(CALLBACK_DATA_LIMIT);
    }
  });

  it('Готово на scheduled – done, job скасовано, список перемальовано', async () => {
    const [reminder, other] = await create(2);
    const cancelFire = vi.spyOn(jobs, 'cancelFire');
    await todo();
    await press(button(sentList().rows, uk.todo.buttons.done(1)));
    const after = await reload(reminder?.id ?? '');
    expect(after.status).toBe('done');
    expect(cancelFire).toHaveBeenCalledWith(reminder?.jobId);
    cancelFire.mockRestore();
    expect(lastToast()).toBe(uk.reminders.delivery.toasts.done);
    // Підтвердження /remind (bot_message_id у scheduled) не чіпаємо.
    expect(
      telegram.callsOf('editMessageText').filter((c) => c.payload.message_id !== TODO_MESSAGE),
    ).toHaveLength(0);
    const page = redrawn();
    expect(page?.text).not.toContain('задача 1');
    expect(page?.text).toContain('задача 2');
    expect(decodeTodoCallback(button(page?.rows ?? [], uk.todo.buttons.done(1)))).toMatchObject({
      reminderId: other?.id,
    });
  });

  it('Готово на sent – done, повідомлення нагадування «✓ готово», як у T12', async () => {
    const [reminder] = await create(1, { status: 'sent' });
    await todo();
    await press(button(sentList().rows, uk.todo.buttons.done(1)));
    expect((await reload(reminder?.id ?? '')).status).toBe('done');
    const deliveryEdit = telegram
      .callsOf('editMessageText')
      .find((c) => c.payload.message_id === DELIVERY_MESSAGE);
    expect(String(deliveryEdit?.payload.text)).toMatch(/✓ готово$/);
    expect(deliveryEdit?.payload.reply_markup).toBeUndefined();
    expect(redrawn()?.text).toBe(uk.todo.emptyMine);
    expect(redrawn()?.rows).toEqual([]);
  });

  it('[⏰ N] показує варіанти T21 і [← Назад]; Назад повертає сторінку', async () => {
    await create(2);
    delivery.now = () => tomorrowAt(12);
    await todo();
    await press(button(sentList().rows, uk.todo.buttons.snooze(2)));
    const markup = telegram.callsOf('editMessageReplyMarkup').at(-1);
    expect(markup?.payload.message_id).toBe(TODO_MESSAGE);
    const menu = rowsOf(markup?.payload.reply_markup);
    expect(menu.flat().map((b) => b.text)).toEqual([
      uk.reminders.delivery.buttons.snooze15m,
      uk.reminders.delivery.buttons.snooze1h,
      uk.reminders.delivery.buttons.today,
      uk.reminders.delivery.buttons.tomorrow,
      uk.reminders.delivery.buttons.monday,
      uk.todo.buttons.back,
    ]);

    // [← Назад] від іншої людини – тост, без змін.
    const before = edits();
    await press(button(menu, uk.todo.buttons.back), MARTA);
    expect(lastToast()).toBe(uk.todo.toasts.notYours);
    expect(edits()).toBe(before);

    await press(button(menu, uk.todo.buttons.back));
    expect(
      redrawn()
        ?.rows.flat()
        .map((b) => b.text),
    ).toEqual(
      sentList()
        .rows.flat()
        .map((b) => b.text),
    );
  });

  it('після 18:00 у зоні виконавця [Сьогодні 18:00] у меню немає, стара кнопка – тост', async () => {
    const [reminder] = await create(1);
    delivery.now = () => tomorrowAt(12);
    await todo();
    await press(button(sentList().rows, uk.todo.buttons.snooze(1)));
    const morningMenu = rowsOf(
      telegram.callsOf('editMessageReplyMarkup').at(-1)?.payload.reply_markup,
    );
    const today = button(morningMenu, uk.reminders.delivery.buttons.today);

    delivery.now = () => tomorrowAt(18, 5);
    await press(button(sentList().rows, uk.todo.buttons.snooze(1)));
    const eveningMenu = rowsOf(
      telegram.callsOf('editMessageReplyMarkup').at(-1)?.payload.reply_markup,
    );
    expect(eveningMenu.flat().map((b) => b.text)).not.toContain(
      uk.reminders.delivery.buttons.today,
    );
    await press(today);
    expect(lastToast()).toBe(uk.reminders.delivery.toasts.tooLateToday);
    expect((await reload(reminder?.id ?? '')).dueAt).toEqual(reminder?.dueAt);
  });

  describe('кожен варіант відкладання', () => {
    for (const variant of SNOOZE_VARIANTS) {
      it(`${variant}: scheduled – новий due_at у зоні виконавця, новий job, старий скасовано`, async () => {
        const [reminder] = await create(1);
        const now = tomorrowAt(12);
        delivery.now = () => now;
        const cancelFire = vi.spyOn(jobs, 'cancelFire');
        const scheduleFire = vi.spyOn(jobs, 'scheduleFire');
        await press(
          encodeTodoCallback({
            op: 'snooze',
            variant,
            state: state(),
            reminderId: reminder?.id ?? '',
          }),
        );
        const after = await reload(reminder?.id ?? '');
        const expected = snoozeDueAt(variant, now, LISBON);
        expect(after.status).toBe('scheduled');
        expect(after.dueAt).toEqual(expected);
        expect(scheduleFire).toHaveBeenCalledWith(reminder?.id, expected);
        expect(after.jobId).not.toBe(reminder?.jobId);
        expect(cancelFire).toHaveBeenCalledWith(reminder?.jobId);
        cancelFire.mockRestore();
        scheduleFire.mockRestore();
        expect(lastToast()).toContain(uk.reminders.delivery.toasts.snoozed('').trim());
        expect(redrawn()?.text).toContain('задача 1');
      });
    }

    it('sent – повідомлення нагадування «⏰ Перенесено на …»', async () => {
      const [reminder] = await create(1, { status: 'sent' });
      delivery.now = () => tomorrowAt(12);
      await press(
        encodeTodoCallback({
          op: 'snooze',
          variant: '1h',
          state: state(),
          reminderId: reminder?.id ?? '',
        }),
      );
      expect((await reload(reminder?.id ?? '')).status).toBe('scheduled');
      const deliveryEdit = telegram
        .callsOf('editMessageText')
        .find((c) => c.payload.message_id === DELIVERY_MESSAGE);
      expect(String(deliveryEdit?.payload.text)).toContain('⏰ Перенесено на');
    });
  });

  describe('пагінація', () => {
    it('0 нагадувань – «немає», без кнопок', async () => {
      await todo();
      expect(sentList().text).toBe(uk.todo.emptyMine);
      expect(telegram.callsOf('sendMessage').at(-1)?.payload.reply_markup).toBeUndefined();
    });

    it('10 – одна сторінка без гортання', async () => {
      await create(10);
      await todo();
      const { text, rows } = sentList();
      expect(text).not.toContain(uk.todo.page(1, 1));
      expect(rows.flat()).toHaveLength(20);
    });

    it('11 – [›] на другу сторінку з одним нагадуванням, [‹] назад', async () => {
      await create(11);
      await todo();
      const first = sentList();
      expect(first.text.split('\n').at(-1)).toBe(uk.todo.page(1, 2));
      await press(button(first.rows, uk.todo.buttons.next));
      const second = redrawn();
      expect(second?.text.split('\n')).toHaveLength(3);
      expect(second?.text).toContain('задача 11');
      expect(second?.text.split('\n').at(-1)).toBe(uk.todo.page(2, 2));
      await press(button(second?.rows ?? [], uk.todo.buttons.prev));
      expect(redrawn()?.text).toBe(first.text);
    });

    it('25 – три сторінки; гортає лише той, хто викликав', async () => {
      await create(25);
      await todo(' all');
      const first = sentList();
      expect(first.text.split('\n').at(-1)).toBe(uk.todo.page(1, 3));
      const next = button(first.rows, uk.todo.buttons.next);

      await press(next, STRANGER);
      expect(lastToast()).toBe(uk.todo.toasts.notYours);
      expect(redrawn()).toBeNull();

      await press(next);
      const second = redrawn();
      expect(second?.text.split('\n').at(-1)).toBe(uk.todo.page(2, 3));
      expect(second?.rows.at(-1)?.map((b) => b.text)).toEqual([
        uk.todo.buttons.prev,
        uk.todo.buttons.next,
      ]);
      await press(button(second?.rows ?? [], uk.todo.buttons.next));
      const third = redrawn();
      expect(third?.text.split('\n')).toHaveLength(1 + 5 + 1);
      expect(decodeTodoCallback(button(third?.rows ?? [], uk.todo.buttons.done(5)))).toMatchObject({
        state: { mode: 'all', page: 3 },
      });
    });
  });

  describe('права', () => {
    it('стороння людина тисне Готово чи ⏰ – тост, без змін', async () => {
      const [reminder] = await create(1);
      await todo(' all', STRANGER);
      const { rows } = sentList();
      const before = edits();
      await press(button(rows, uk.todo.buttons.done(1)), STRANGER);
      expect(lastToast()).toBe(uk.reminders.delivery.toasts.notAllowed);
      await press(button(rows, uk.todo.buttons.snooze(1)), STRANGER);
      expect(lastToast()).toBe(uk.reminders.delivery.toasts.notAllowed);
      await press(
        encodeTodoCallback({
          op: 'snooze',
          variant: 'tmrw',
          state: state({ mode: 'all', invokerId: BigInt(STRANGER.id) }),
          reminderId: reminder?.id ?? '',
        }),
        STRANGER,
      );
      expect(lastToast()).toBe(uk.reminders.delivery.toasts.notAllowed);
      expect(edits()).toBe(before);
      expect(await reload(reminder?.id ?? '')).toEqual(reminder);
    });

    it('у /todo all чужого виклику: виконавець і адмін можуть, сторінка – того, хто викликав', async () => {
      const [first, second] = await create(2);
      await todo(' all', STRANGER);
      const { rows } = sentList();
      await press(button(rows, uk.todo.buttons.done(1)), MARTA);
      expect((await reload(first?.id ?? '')).status).toBe('done');
      // Після дії сторінка – та сама /todo all, номери оновлені.
      const page = redrawn();
      expect(page?.text.split('\n')[0]).toBe(uk.todo.headerAll);
      await press(button(page?.rows ?? [], uk.todo.buttons.done(1)), ADMIN);
      expect((await reload(second?.id ?? '')).status).toBe('done');
      expect(redrawn()?.text).toBe(uk.todo.emptyAll);
    });
  });

  it('кнопка зі старої сторінки, коли нагадування вже done, – тост і перемальована сторінка', async () => {
    const [reminder] = await create(2);
    await todo();
    const stale = sentList().rows;
    await prisma.reminder.update({ where: { id: reminder?.id ?? '' }, data: { status: 'done' } });

    await press(button(stale, uk.todo.buttons.done(1)));
    expect(lastToast()).toBe(uk.reminders.toasts.alreadyHandled);
    expect(redrawn()?.text).not.toContain('задача 1');
    expect(redrawn()?.text).toContain('задача 2');

    telegram.calls.length = 0;
    await press(button(stale, uk.todo.buttons.snooze(1)));
    expect(lastToast()).toBe(uk.reminders.toasts.alreadyHandled);
    expect(telegram.callsOf('editMessageReplyMarkup')).toHaveLength(0);
    expect(redrawn()?.text).toContain('задача 2');
  });
});
