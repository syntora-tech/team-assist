import { InlineKeyboard } from 'grammy';
import type { InlineKeyboardButton } from 'grammy/types';

import { uk } from '../i18n/uk';
import { formatWhen, mention, messageLink } from '../reminders/format';
import { snoozeRows } from '../reminders/keyboards';
import type { OpenReminder } from '../reminders/reminders.service';
import { SNOOZE_VARIANTS, type SnoozeVariant } from '../reminders/snooze';

/** Нагадувань на сторінці `/todo` (T22). */
export const TODO_PAGE_SIZE = 10;
/** Текст нагадування в рядку `/todo` скорочуємо до стількох символів. */
export const TODO_TEXT_LIMIT = 200;
/** Ліміт довжини callback_data у Telegram. */
export const CALLBACK_DATA_LIMIT = 64;
/** Більше сторінок не буває: 999 × 10 відкритих нагадувань в одному чаті. */
const MAX_PAGE = 999;

export type TodoMode = 'me' | 'all';

/**
 * Усе, що потрібно, щоб перемалювати сторінку: режим, номер сторінки (з 1) і хто викликав
 * `/todo` (його список у режимі `me`, лише він гортає). Живе в callback, не в пам'яті процесу.
 */
export interface TodoState {
  mode: TodoMode;
  page: number;
  invokerId: bigint;
}

export type TodoCallback =
  | { op: 'page'; state: TodoState }
  | { op: 'done' | 'menu' | 'series'; state: TodoState; reminderId: string }
  | { op: 'snooze'; variant: SnoozeVariant; state: TodoState; reminderId: string };

/** Усі callback `/todo` починаються з цього префікса. */
export const TODO_CALLBACK = /^td:/;

const PARSE = new RegExp(
  `^td:(?:(p|d|z|c)|s:(${SNOOZE_VARIANTS.join('|')})):([ma])(\\d{1,3}):([0-9a-z]{1,13})(?::([0-9a-f]{32}))?$`,
);

function compactId(uuid: string): string {
  return uuid.replace(/-/g, '');
}

function fullId(compact: string): string {
  return [
    compact.slice(0, 8),
    compact.slice(8, 12),
    compact.slice(12, 16),
    compact.slice(16, 20),
    compact.slice(20),
  ].join('-');
}

/**
 * `td:<op>:<режим><сторінка>:<хто викликав, base36>[:<uuid без дефісів>]`, op: `p` – сторінка
 * (і [← Назад]), `d` – Готово, `z` – меню відкладання, `s:<варіант>` – відкласти,
 * `c` – скасувати серію (T25). До 59 байт.
 */
export function encodeTodoCallback(callback: TodoCallback): string {
  const { mode, page, invokerId } = callback.state;
  const state = `${mode === 'me' ? 'm' : 'a'}${Math.min(Math.max(page, 1), MAX_PAGE)}:${invokerId.toString(36)}`;
  switch (callback.op) {
    case 'page':
      return `td:p:${state}`;
    case 'done':
      return `td:d:${state}:${compactId(callback.reminderId)}`;
    case 'menu':
      return `td:z:${state}:${compactId(callback.reminderId)}`;
    case 'series':
      return `td:c:${state}:${compactId(callback.reminderId)}`;
    case 'snooze':
      return `td:s:${callback.variant}:${state}:${compactId(callback.reminderId)}`;
  }
}

/** null – не наш або зіпсований callback. */
export function decodeTodoCallback(data: string): TodoCallback | null {
  const match = PARSE.exec(data);
  if (!match) {
    return null;
  }
  const [, op, variant, mode, page, invoker, id] = match;
  if (mode === undefined || page === undefined || invoker === undefined) {
    return null;
  }
  const invokerId = parseBase36(invoker);
  const pageNumber = Number(page);
  if (invokerId === null || pageNumber < 1) {
    return null;
  }
  const state: TodoState = { mode: mode === 'm' ? 'me' : 'all', page: pageNumber, invokerId };
  if (op === 'p') {
    return id === undefined ? { op: 'page', state } : null;
  }
  if (id === undefined) {
    return null;
  }
  const reminderId = fullId(id);
  if (variant !== undefined) {
    return { op: 'snooze', variant: variant as SnoozeVariant, state, reminderId };
  }
  return { op: op === 'd' ? 'done' : op === 'c' ? 'series' : 'menu', state, reminderId };
}

function parseBase36(value: string): bigint | null {
  let result = 0n;
  for (const char of value) {
    const digit = parseInt(char, 36);
    if (Number.isNaN(digit)) {
      return null;
    }
    result = result * 36n + BigInt(digit);
  }
  return result;
}

export interface TodoPage<T> {
  items: T[];
  /** Сторінка з 1, обмежена кількістю сторінок. */
  page: number;
  /** Щонайменше 1, навіть для порожнього списку. */
  pages: number;
}

/** Сторінка списку; номер за межами – найближча існуюча сторінка. */
export function paginate<T>(items: readonly T[], page: number): TodoPage<T> {
  const pages = Math.max(1, Math.ceil(items.length / TODO_PAGE_SIZE));
  const current = Math.min(Math.max(page, 1), pages);
  const start = (current - 1) * TODO_PAGE_SIZE;
  return { items: items.slice(start, start + TODO_PAGE_SIZE), page: current, pages };
}

/** Рядок `/todo`: номер на сторінці, дата в зоні того, хто дивиться, @виконавець, текст, джерело. */
export function todoLine(n: number, reminder: OpenReminder, viewerZone: string): string {
  const who =
    reminder.assigneeId === null
      ? '–'
      : mention({
          tgId: reminder.assigneeId,
          username: reminder.assigneeUsername,
          displayName: reminder.assigneeName,
        });
  const link =
    reminder.sourceMessageId === null
      ? '–'
      : messageLink(reminder.chatId, reminder.threadId, reminder.sourceMessageId);
  const chars = Array.from(reminder.text);
  const text =
    chars.length > TODO_TEXT_LIMIT ? `${chars.slice(0, TODO_TEXT_LIMIT).join('')}…` : reminder.text;
  const when = formatWhen(reminder.dueAt, viewerZone);
  return reminder.seriesRule === null
    ? uk.todo.line(n, when, who, text, link)
    : uk.todo.seriesLine(n, when, uk.reminders.series.mark(reminder.seriesRule), who, text, link);
}

export interface TodoView {
  text: string;
  /** undefined – список порожній, кнопок немає. */
  keyboard: InlineKeyboard | undefined;
  /** Фактична сторінка після обмеження. */
  page: number;
}

/**
 * Сторінка `/todo`: заголовок, до 10 нумерованих рядків, «сторінка 2 з 3», якщо сторінок кілька.
 * Кнопки: [✓ N] [⏰ N] для кожного рядка (по два нагадування в ряд), під ними [‹] [›].
 * Входження серії (T25) – окремим рядом [✓ N] [⏰ N] [✗🔁 N].
 */
export function todoView(
  reminders: readonly OpenReminder[],
  viewerZone: string,
  state: TodoState,
): TodoView {
  const all = state.mode === 'all';
  if (reminders.length === 0) {
    return { text: all ? uk.todo.emptyAll : uk.todo.emptyMine, keyboard: undefined, page: 1 };
  }
  const { items, page, pages } = paginate(reminders, state.page);
  const current: TodoState = { ...state, page };
  const lines = [
    all ? uk.todo.headerAll : uk.todo.headerMine,
    ...items.map((reminder, i) => todoLine(i + 1, reminder, viewerZone)),
    ...(pages > 1 ? [uk.todo.page(page, pages)] : []),
  ];

  const rows: InlineKeyboardButton.CallbackButton[][] = [];
  // Останній ряд має місце для ще одного звичайного нагадування.
  let pairOpen = false;
  items.forEach((reminder, i) => {
    const n = i + 1;
    const pair: InlineKeyboardButton.CallbackButton[] = [
      {
        text: uk.todo.buttons.done(n),
        callback_data: encodeTodoCallback({ op: 'done', state: current, reminderId: reminder.id }),
      },
      {
        text: uk.todo.buttons.snooze(n),
        callback_data: encodeTodoCallback({ op: 'menu', state: current, reminderId: reminder.id }),
      },
    ];
    if (reminder.seriesRule !== null) {
      // [✓ N] закриває лише це входження, [✗🔁 N] – усю серію.
      pair.push({
        text: uk.todo.buttons.cancelSeries(n),
        callback_data: encodeTodoCallback({
          op: 'series',
          state: current,
          reminderId: reminder.id,
        }),
      });
      rows.push(pair);
      pairOpen = false;
      return;
    }
    const last = rows.at(-1);
    if (pairOpen && last) {
      last.push(...pair);
      pairOpen = false;
    } else {
      rows.push(pair);
      pairOpen = true;
    }
  });
  const nav: InlineKeyboardButton.CallbackButton[] = [];
  if (page > 1) {
    nav.push({
      text: uk.todo.buttons.prev,
      callback_data: encodeTodoCallback({ op: 'page', state: { ...current, page: page - 1 } }),
    });
  }
  if (page < pages) {
    nav.push({
      text: uk.todo.buttons.next,
      callback_data: encodeTodoCallback({ op: 'page', state: { ...current, page: page + 1 } }),
    });
  }
  if (nav.length > 0) {
    rows.push(nav);
  }
  return { text: lines.join('\n'), keyboard: InlineKeyboard.from(rows), page };
}

/**
 * Меню [⏰ N]: варіанти T21 для нагадування (ті самі правила показу [Сьогодні 18:00] у зоні
 * виконавця) і [← Назад] на ту саму сторінку.
 */
export function todoSnoozeKeyboard(
  reminderId: string,
  state: TodoState,
  now: Date,
  assigneeZone: string,
): InlineKeyboard {
  return InlineKeyboard.from([
    ...snoozeRows(now, assigneeZone, (variant) =>
      encodeTodoCallback({ op: 'snooze', variant, state, reminderId }),
    ),
    [{ text: uk.todo.buttons.back, callback_data: encodeTodoCallback({ op: 'page', state }) }],
  ]);
}
