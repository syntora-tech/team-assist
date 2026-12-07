import { DateTime } from 'luxon';

import { uk } from '../i18n/uk';
import { mention, messageLink } from '../reminders/format';

/** День і година підсумку в зоні чату: п'ятниця, 17:00 (T26). */
export const SUMMARY_WEEKDAY = 5;
export const SUMMARY_HOUR = 17;
/** Рядків на блок «Виконано» чи «Відкрито», далі – «і ще N». */
export const SUMMARY_BLOCK_LIMIT = 20;
/** Ліміт тексту повідомлення в Telegram – з запасом. */
export const SUMMARY_MAX_LENGTH = 4000;
/** Скорочення тексту нагадування: спершу довше, якщо не влазить у повідомлення – коротше. */
const TEXT_LIMITS = [100, 60, 30, 10] as const;
/** Виконавець у рядку – не довше за стільки символів. */
const WHO_LIMIT = 32;

export interface SummaryWindow {
  /** Понеділок 00:00 цього тижня в зоні чату – і позначка тижня в `chats.summary_week`. */
  weekStart: Date;
  /** Час підсумку: п'ятниця 17:00 у зоні чату. */
  dueAt: Date;
  /** Настав час підсумку: п'ятниця від 17:00 до кінця доби в зоні чату. */
  due: boolean;
}

/** Тиждень (з понеділка) і чи пора надсилати підсумок у зоні чату. */
export function summaryWindow(now: Date, zone: string): SummaryWindow {
  const local = DateTime.fromJSDate(now, { zone });
  const monday = local.startOf('week');
  const dueAt = monday.plus({ days: SUMMARY_WEEKDAY - 1 }).set({ hour: SUMMARY_HOUR });
  return {
    weekStart: monday.toJSDate(),
    dueAt: dueAt.toJSDate(),
    due: local.weekday === SUMMARY_WEEKDAY && local >= dueAt,
  };
}

export interface SummaryReminder {
  chatId: bigint;
  threadId: bigint | null;
  sourceMessageId: bigint | null;
  text: string;
  status: 'done' | 'scheduled' | 'sent';
  /** Виконавець: `assignee_id`, а без нього – автор. */
  who: { tgId: bigint; username: string | null; displayName: string | null };
}

/**
 * Текст підсумку: заголовок з датами тижня, блоки «Виконано» (`done`) і «Відкрито»
 * (`scheduled`, `sent`), до 20 рядків на блок і «і ще N». Порожній блок не показується,
 * порожній тиждень – null.
 */
export function renderSummary(
  reminders: readonly SummaryReminder[],
  window: Pick<SummaryWindow, 'weekStart' | 'dueAt'>,
  zone: string,
): string | null {
  const done = reminders.filter((r) => r.status === 'done');
  const open = reminders.filter((r) => r.status !== 'done');
  if (done.length === 0 && open.length === 0) {
    return null;
  }
  const date = (at: Date) => DateTime.fromJSDate(at, { zone }).toFormat('dd.MM');
  const header = uk.summary.header(date(window.weekStart), date(window.dueAt));

  let text = '';
  for (const limit of TEXT_LIMITS) {
    const block = (title: string, items: readonly SummaryReminder[]): string[] =>
      items.length === 0
        ? []
        : [
            '',
            title,
            ...items.slice(0, SUMMARY_BLOCK_LIMIT).map((r) => line(r, limit)),
            ...(items.length > SUMMARY_BLOCK_LIMIT
              ? [uk.summary.more(items.length - SUMMARY_BLOCK_LIMIT)]
              : []),
          ];
    text = [
      header,
      ...block(uk.summary.done(done.length), done),
      ...block(uk.summary.open(open.length), open),
    ].join('\n');
    if (text.length <= SUMMARY_MAX_LENGTH) {
      break;
    }
  }
  return text;
}

function line(reminder: SummaryReminder, limit: number): string {
  const chars = Array.from(reminder.text.replace(/\s+/g, ' ').trim());
  const text = chars.length > limit ? `${chars.slice(0, limit).join('')}…` : chars.join('');
  const link =
    reminder.sourceMessageId === null
      ? null
      : messageLink(reminder.chatId, reminder.threadId, reminder.sourceMessageId);
  // Ім'я без username може бути до 128 символів – обрізаємо, щоб 40 рядків влізли в ліміт.
  const who = Array.from(mention(reminder.who));
  const name = who.length > WHO_LIMIT ? `${who.slice(0, WHO_LIMIT).join('')}…` : who.join('');
  return uk.summary.line(name, text, link);
}
