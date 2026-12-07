import { DateTime } from 'luxon';

/**
 * Варіанти відкладання нагадування (T21). Їх показують кнопки доставленого нагадування,
 * а T22 – кнопки під `/todo`. Код варіанта – частина callback, тож короткий.
 */
export const SNOOZE_VARIANTS = ['15m', '1h', 'today', 'tmrw', 'mon'] as const;
export type SnoozeVariant = (typeof SNOOZE_VARIANTS)[number];

/** [Сьогодні 18:00] – година в зоні виконавця. */
export const TODAY_HOUR = 18;
/** [Завтра 10:00] – година в зоні виконавця (як у T12). */
export const TOMORROW_HOUR = 10;
/** [Пн 10:00] – година в зоні виконавця. */
export const MONDAY_HOUR = 10;

const MINUTE_MS = 60_000;

export function isSnoozeVariant(value: string): value is SnoozeVariant {
  return (SNOOZE_VARIANTS as readonly string[]).includes(value);
}

/**
 * Новий `due_at` для варіанта, порахований у зоні виконавця від моменту натискання `now`.
 * - `15m`, `1h` – `now` + 15 хв / 1 год;
 * - `today` – сьогодні 18:00; null, якщо вже 18:00 або пізніше;
 * - `tmrw` – завтра 10:00;
 * - `mon` – 10:00 найближчого понеділка після сьогодні (у понеділок – наступного тижня).
 * Неіснуючий через перехід на літній час момент luxon зсуває на годину вперед.
 */
export function snoozeDueAt(variant: SnoozeVariant, now: Date, timezone: string): Date | null {
  switch (variant) {
    case '15m':
      return new Date(now.getTime() + 15 * MINUTE_MS);
    case '1h':
      return new Date(now.getTime() + 60 * MINUTE_MS);
    default:
      break;
  }
  const local = DateTime.fromJSDate(now, { zone: timezone });
  if (!local.isValid) {
    throw new RangeError(`Невідома таймзона: ${timezone}`);
  }
  const at = (day: DateTime, hour: number): Date =>
    day.set({ hour, minute: 0, second: 0, millisecond: 0 }).toJSDate();
  switch (variant) {
    case 'today':
      return local.hour >= TODAY_HOUR ? null : at(local, TODAY_HOUR);
    case 'tmrw':
      return at(local.plus({ days: 1 }), TOMORROW_HOUR);
    case 'mon': {
      // luxon: 1 – понеділок, 7 – неділя. У понеділок – через 7 днів.
      const days = 8 - local.weekday;
      return at(local.plus({ days }), MONDAY_HOUR);
    }
  }
}

/** Варіанти, які показуємо зараз: [Сьогодні 18:00] – лише до 18:00 у зоні виконавця. */
export function availableSnoozeVariants(now: Date, timezone: string): SnoozeVariant[] {
  return SNOOZE_VARIANTS.filter((variant) => snoozeDueAt(variant, now, timezone) !== null);
}

const RESCHEDULE_VERB =
  /^(?:(?:будь\s+ласка|пожалуйста)[,\s]+)?(?:перенес(?:и|іть|імо|емо|ти)|перенеси(?:те)?|відклад(?:и|іть|імо|емо)|відкласти|отложи(?:те)?|давай(?:те)?)(?![\p{L}\p{N}])[,\s]*(?:(?:це|його|нагадування|это|его|напоминание)(?![\p{L}\p{N}])\s*)?/iu;
/** «на 15:00», «на завтра» – прийменник, з яким парсер час не розбирає. */
const ON_BEFORE_TIME =
  /^на\s+(?=\d|(?:завтра|сьогодні|післязавтра|сегодня|послезавтра)(?![\p{L}\p{N}]))/iu;

/**
 * Час із реплаю на нагадування (T21): «перенеси на 15:00» → «15:00», «відклади на завтра» →
 * «завтра», «через годину» і «завтра о 10» – без змін. Розбирає далі парсер T10/T19.1.
 */
export function rescheduleWhenText(text: string): string {
  const withoutVerb = text.trim().replace(RESCHEDULE_VERB, '');
  return withoutVerb
    .replace(ON_BEFORE_TIME, '')
    .replace(/[\s.!]+$/u, '')
    .trim();
}
