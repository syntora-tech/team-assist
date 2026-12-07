import { randomUUID } from 'node:crypto';

import type { InlineKeyboard } from 'grammy';
import { describe, expect, it } from 'vitest';

import {
  CALLBACK_DATA_LIMIT,
  decodeTodoCallback,
  encodeTodoCallback,
  paginate,
  TODO_PAGE_SIZE,
  type TodoCallback,
  type TodoState,
  todoSnoozeKeyboard,
  todoView,
} from '../../../src/commands/todo-view';
import { uk } from '../../../src/i18n/uk';
import type { OpenReminder } from '../../../src/reminders/reminders.service';
import { SNOOZE_VARIANTS } from '../../../src/reminders/snooze';

const ZONE = 'Europe/Kyiv';
/** Найбільший tg id, який може бути (2^52), і найдовший номер сторінки. */
const MAX_STATE: TodoState = { mode: 'all', page: 999, invokerId: 2n ** 52n };

function reminders(count: number, text = 'задача'): OpenReminder[] {
  return Array.from({ length: count }, (_, i) => ({
    id: randomUUID(),
    chatId: -1001234567890n,
    threadId: 12345n,
    sourceMessageId: BigInt(100_000 + i),
    dueAt: new Date(Date.UTC(2030, 0, 1, 10, i)),
    text: `${text} ${i + 1}`,
    assigneeId: 1n,
    assigneeUsername: 'a_very_long_username_32_chars_xx',
    assigneeName: null,
    seriesRule: null,
  }));
}

function buttons(keyboard: InlineKeyboard | undefined): { text: string; data: string }[][] {
  return (keyboard?.inline_keyboard ?? []).map((row) =>
    row.map((b) => ({ text: b.text, data: 'callback_data' in b ? b.callback_data : '' })),
  );
}

describe('T22: callback кнопок /todo', () => {
  const id = randomUUID();
  const all: TodoCallback[] = [
    { op: 'page', state: MAX_STATE },
    { op: 'done', state: MAX_STATE, reminderId: id },
    { op: 'menu', state: MAX_STATE, reminderId: id },
    ...SNOOZE_VARIANTS.map((variant): TodoCallback => ({
      op: 'snooze',
      variant,
      state: MAX_STATE,
      reminderId: id,
    })),
  ];

  it('кожен callback ≤ 64 байт навіть для найдовших значень', () => {
    for (const callback of all) {
      expect(Buffer.byteLength(encodeTodoCallback(callback))).toBeLessThanOrEqual(
        CALLBACK_DATA_LIMIT,
      );
    }
  });

  it('декодується назад без пам’яті процесу: режим, сторінка, хто викликав, id', () => {
    for (const callback of all) {
      expect(decodeTodoCallback(encodeTodoCallback(callback))).toEqual(callback);
    }
    const me: TodoCallback = { op: 'page', state: { mode: 'me', page: 2, invokerId: 7221n } };
    expect(decodeTodoCallback(encodeTodoCallback(me))).toEqual(me);
  });

  it('чужі й зіпсовані callback – null', () => {
    for (const data of [
      'rm:done:x',
      'td:p:x1:abc',
      'td:p:m0:abc',
      'td:d:m1:abc',
      'td:s:2h:m1:abc:' + id.replace(/-/g, ''),
      'td:p:m1:abc:' + id.replace(/-/g, ''),
    ]) {
      expect(decodeTodoCallback(data)).toBeNull();
    }
  });
});

describe('T22: сторінки /todo', () => {
  const state: TodoState = { mode: 'me', page: 1, invokerId: 7221n };

  it('0 нагадувань – текст «немає», без кнопок', () => {
    const view = todoView([], ZONE, state);
    expect(view.text).toBe(uk.todo.emptyMine);
    expect(view.keyboard).toBeUndefined();
    expect(todoView([], ZONE, { ...state, mode: 'all' }).text).toBe(uk.todo.emptyAll);
  });

  it('10 – одна сторінка, 10 пар кнопок, без гортання і «сторінка …»', () => {
    const view = todoView(reminders(10), ZONE, state);
    const lines = view.text.split('\n');
    expect(lines).toHaveLength(11);
    expect(lines[1]).toMatch(/^1\. /);
    expect(lines[10]).toMatch(/^10\. /);
    const rows = buttons(view.keyboard);
    expect(rows).toHaveLength(5);
    expect(rows.flat().map((b) => b.text)).toEqual(
      Array.from({ length: 10 }, (_, i) => [
        uk.todo.buttons.done(i + 1),
        uk.todo.buttons.snooze(i + 1),
      ]).flat(),
    );
  });

  it('11 – дві сторінки: на першій [›], на другій одне нагадування з номером 1 і [‹]', () => {
    const list = reminders(11);
    const first = todoView(list, ZONE, state);
    expect(first.text.split('\n').at(-1)).toBe(uk.todo.page(1, 2));
    const firstRows = buttons(first.keyboard);
    expect(firstRows.at(-1)).toEqual([
      {
        text: uk.todo.buttons.next,
        data: encodeTodoCallback({ op: 'page', state: { ...state, page: 2 } }),
      },
    ]);

    const second = todoView(list, ZONE, { ...state, page: 2 });
    const lines = second.text.split('\n');
    expect(lines).toEqual([uk.todo.headerMine, expect.stringMatching(/^1\. /), uk.todo.page(2, 2)]);
    expect(lines[1]).toContain('задача 11');
    const rows = buttons(second.keyboard);
    expect(rows[0]?.map((b) => b.text)).toEqual([
      uk.todo.buttons.done(1),
      uk.todo.buttons.snooze(1),
    ]);
    expect(decodeTodoCallback(rows[0]?.[0]?.data ?? '')).toEqual({
      op: 'done',
      state: { ...state, page: 2 },
      reminderId: list[10]?.id,
    });
    expect(rows.at(-1)?.map((b) => b.text)).toEqual([uk.todo.buttons.prev]);
  });

  it('25 – три сторінки, на середній [‹] і [›], на останній 5 нагадувань', () => {
    const list = reminders(25);
    const middle = todoView(list, ZONE, { ...state, page: 2 });
    expect(middle.text.split('\n').at(-1)).toBe(uk.todo.page(2, 3));
    expect(
      buttons(middle.keyboard)
        .at(-1)
        ?.map((b) => b.text),
    ).toEqual([uk.todo.buttons.prev, uk.todo.buttons.next]);
    const last = todoView(list, ZONE, { ...state, page: 3 });
    expect(last.text.split('\n')).toHaveLength(1 + 5 + 1);
    expect(last.text).toContain('задача 25');
  });

  it('сторінка за межами (список скоротився) – остання існуюча', () => {
    expect(paginate(reminders(11), 5)).toMatchObject({ page: 2, pages: 2 });
    expect(paginate([], 3)).toMatchObject({ page: 1, pages: 1, items: [] });
    expect(todoView(reminders(3), ZONE, { ...state, page: 4 }).page).toBe(1);
  });

  it('сторінка з 10 найдовших рядків вміщається в 4096 символів', () => {
    const view = todoView(reminders(TODO_PAGE_SIZE, 'д'.repeat(1_000)), ZONE, {
      ...state,
      page: 1,
    });
    expect(view.text.length).toBeLessThanOrEqual(4096);
  });
});

describe('T22: меню [⏰ N]', () => {
  const state: TodoState = { mode: 'all', page: 2, invokerId: 7221n };
  const id = randomUUID();

  it('варіанти T21 і [← Назад] на ту саму сторінку', () => {
    const morning = new Date('2030-01-02T08:00:00Z'); // 10:00 у Києві
    const rows = buttons(todoSnoozeKeyboard(id, state, morning, ZONE));
    expect(rows.flat().map((b) => b.text)).toEqual([
      uk.reminders.delivery.buttons.snooze15m,
      uk.reminders.delivery.buttons.snooze1h,
      uk.reminders.delivery.buttons.today,
      uk.reminders.delivery.buttons.tomorrow,
      uk.reminders.delivery.buttons.monday,
      uk.todo.buttons.back,
    ]);
    expect(rows.flat().map((b) => decodeTodoCallback(b.data))).toEqual([
      ...SNOOZE_VARIANTS.map((variant) => ({ op: 'snooze', variant, state, reminderId: id })),
      { op: 'page', state },
    ]);
  });

  it('після 18:00 у зоні виконавця [Сьогодні 18:00] немає', () => {
    const evening = new Date('2030-01-02T17:30:00Z'); // 19:30 у Києві
    const texts = buttons(todoSnoozeKeyboard(id, state, evening, ZONE))
      .flat()
      .map((b) => b.text);
    expect(texts).not.toContain(uk.reminders.delivery.buttons.today);
    expect(texts).toContain(uk.reminders.delivery.buttons.tomorrow);
  });
});
