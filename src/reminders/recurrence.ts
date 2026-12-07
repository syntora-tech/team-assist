import { DateTime } from 'luxon';

import { uk } from '../i18n/uk';
import { clock, TIME_DEFAULTS } from './time-defaults';

/**
 * Повторювані нагадування (T25): правило «щотижня в день тижня» або «щомісяця в число».
 * Розбір детермінований, без LLM; час без години – 10:00, як у T19.
 */
export type RecurrenceRule =
  | {
      kind: 'weekly';
      /** 1 – пн … 7 – нд (як у luxon). */ weekday: number;
      hour: number;
      minute: number;
    }
  | { kind: 'monthly'; /** 1–31. */ monthDay: number; hour: number; minute: number };

export interface ParsedRecurrence {
  rule: RecurrenceRule;
  /** `me` або `@username` як у тексті. */
  assignee: string;
  text: string;
}

export type RecurrenceParse =
  | { ok: true; recurrence: ParsedRecurrence }
  /** Схоже на правило, але число, година чи хвилини поза межами («щопонеділка о 25», «кожного 32-го»). */
  | { ok: false; error: 'invalid' };

const L = '(?<![\\p{L}\\p{N}])';
const R = '(?![\\p{L}\\p{N}])';
const APOS = "['’ʼ`]";
const USERNAME = '@[A-Za-z0-9_]{4,32}';

/** «щопонеділка», «кожного понеділка», «кожної п'ятниці»: родовий відмінок. */
const WEEKDAY_GENITIVE: readonly (readonly [number, string])[] = [
  [1, 'понеділка'],
  [2, 'вівторка'],
  [3, 'середи'],
  [4, 'четверга'],
  [5, `п${APOS}ятниці`],
  [6, 'суботи'],
  [7, 'неділі'],
];
/** `every пн`, `every mon`. */
const WEEKDAY_SHORT: readonly (readonly [number, string])[] = [
  [1, 'пн|mon'],
  [2, 'вт|tue'],
  [3, 'ср|wed'],
  [4, 'чт|thu'],
  [5, 'пт|fri'],
  [6, 'сб|sat'],
  [7, 'нд|sun'],
];

const genitive = WEEKDAY_GENITIVE.map(([, word]) => word).join('|');
const short = WEEKDAY_SHORT.map(([, word]) => word).join('|');

// Число місяця після «кожного»: «1-го», «1го» або «1 числа» – щоб «кожного 2 години» не було
// правилом. Після «щомісяця» – будь-яке з них або просто число.
const MONTH_DAY = `(?<md>\\d{1,3})(?:-?го(?:\\s+числа)?|\\s+числа)`;
const MONTH_DAY_LOOSE = `(?<md2>\\d{1,3})(?:-?го)?(?:\\s+числа)?`;
const RULE = [
  `every\\s+(?:(?<ew>${short})|(?<emd>\\d{1,3}))`,
  `(?:що|кожного\\s+|кожної\\s+)(?<gw>${genitive})`,
  `кожного\\s+${MONTH_DAY}`,
  `щомісяця\\s+${MONTH_DAY_LOOSE}`,
].join('|');
// Час: «10:00», «о 10», «об 11:30», «в 9:15». Година без хвилин – лише після «о/об», щоб
// «щопонеділка 3 задачі» не стало 03:00. Число до 99 – «о 25» дає помилку, а не текст.
const TIME = `\\s+(?:(?:о|об|at)\\s+(?<h>\\d{1,2})(?:[:.](?<m>\\d{2}))?|(?:(?:в|у)\\s+)?(?<h2>\\d{1,2})[:.](?<m2>\\d{2}))`;

const RECURRENCE = new RegExp(
  `^(?:(?<who>me|${USERNAME})\\s+)?(?:${RULE})${R}(?:${TIME}${R})?(?:[\\s,:]+(?<rest>[\\s\\S]*))?$`,
  'iu',
);
/** Початок правила без меж – щоб розпізнати «щопонеділка о 25» і «кожного 32-го» як помилку. */
const RULE_START = new RegExp(`^(?:(?:me|${USERNAME})\\s+)?${L}(?:${RULE})`, 'iu');

function weekdayOf(table: readonly (readonly [number, string])[], word: string): number | null {
  for (const [weekday, pattern] of table) {
    if (new RegExp(`^(?:${pattern})$`, 'iu').test(word)) {
      return weekday;
    }
  }
  return null;
}

/**
 * `[me|@user] every пн 10:00 <що>`, `every 1 10:00 <що>`, `щопонеділка о 10 <що>`,
 * `кожного 1-го числа о 10 <що>`. null – це не правило (розбирає звичайний `/remind`).
 */
export function parseRecurrence(input: string): RecurrenceParse | null {
  const trimmed = input.trim();
  if (!RULE_START.test(trimmed)) {
    return null;
  }
  const groups = RECURRENCE.exec(trimmed)?.groups;
  if (!groups) {
    return { ok: false, error: 'invalid' };
  }
  // «о 100», «о 10:5» – схоже на час, але не він: помилка, а не 10:00 з таким текстом.
  if (/^(?:о|об|at)\s+\d/iu.test(groups.rest ?? '') || /^\d{1,2}[:.]\d/u.test(groups.rest ?? '')) {
    return { ok: false, error: 'invalid' };
  }
  const hourRaw = groups.h ?? groups.h2;
  const minuteRaw = groups.m ?? groups.m2;
  const hour = hourRaw === undefined ? TIME_DEFAULTS.day.hour : Number(hourRaw);
  const minute =
    hourRaw === undefined
      ? TIME_DEFAULTS.day.minute
      : minuteRaw === undefined
        ? 0
        : Number(minuteRaw);
  if (hour > 23 || minute > 59) {
    return { ok: false, error: 'invalid' };
  }

  let rule: RecurrenceRule;
  const weekdayWord = groups.ew ?? groups.gw;
  if (weekdayWord !== undefined) {
    const weekday = weekdayOf(
      groups.ew === undefined ? WEEKDAY_GENITIVE : WEEKDAY_SHORT,
      weekdayWord,
    );
    if (weekday === null) {
      return { ok: false, error: 'invalid' };
    }
    rule = { kind: 'weekly', weekday, hour, minute };
  } else {
    const monthDay = Number(groups.emd ?? groups.md ?? groups.md2);
    if (!Number.isInteger(monthDay) || monthDay < 1 || monthDay > 31) {
      return { ok: false, error: 'invalid' };
    }
    rule = { kind: 'monthly', monthDay, hour, minute };
  }
  const who = groups.who;
  return {
    ok: true,
    recurrence: {
      rule,
      assignee: who === undefined || who.toLowerCase() === 'me' ? 'me' : who,
      text: (groups.rest ?? '').trim(),
    },
  };
}

function at(day: DateTime, rule: RecurrenceRule): DateTime {
  // Неіснуючий через перехід на літній час момент luxon зсуває на годину вперед.
  return DateTime.fromObject(
    { year: day.year, month: day.month, day: day.day, hour: rule.hour, minute: rule.minute },
    { zone: day.zone },
  );
}

/**
 * Перший момент за правилом строго після `after`, у зоні `timezone` (з урахуванням переходу на
 * літній/зимовий час). Якщо в місяці немає такого числа – останній день місяця.
 */
export function nextOccurrence(rule: RecurrenceRule, timezone: string, after: Date): Date {
  const local = DateTime.fromJSDate(after, { zone: timezone });
  if (!local.isValid) {
    throw new RangeError(`Невідома таймзона: ${timezone}`);
  }
  const limit = after.getTime();
  if (rule.kind === 'weekly') {
    for (let i = 0; i <= 7; i += 1) {
      const day = local.startOf('day').plus({ days: i });
      if (day.weekday !== rule.weekday) {
        continue;
      }
      const candidate = at(day, rule);
      if (candidate.toMillis() > limit) {
        return candidate.toJSDate();
      }
    }
    return at(local.startOf('day').plus({ days: 7 }), rule).toJSDate();
  }
  for (let i = 0; i <= 2; i += 1) {
    const month = local.startOf('month').plus({ months: i });
    const day = month.set({ day: Math.min(rule.monthDay, month.daysInMonth) });
    const candidate = at(day, rule);
    if (candidate.toMillis() > limit) {
      return candidate.toJSDate();
    }
  }
  // Недосяжно: за два місяці правило завжди спрацьовує.
  throw new Error('Не знайдено наступного входження');
}

/** «щопонеділка о 10:00», «кожного 1-го числа о 10:00». */
export function formatRule(rule: RecurrenceRule): string {
  const time = clock(rule);
  return rule.kind === 'weekly'
    ? uk.reminders.series.weekly(rule.weekday, time)
    : uk.reminders.series.monthly(rule.monthDay, time);
}

/** Рядок `reminder_series` → правило; null – зіпсований запис (CHECK у БД цього не допускає). */
export function ruleOf(series: {
  kind: 'weekly' | 'monthly';
  weekday: number | null;
  monthDay: number | null;
  hour: number;
  minute: number;
}): RecurrenceRule | null {
  const { hour, minute } = series;
  if (series.kind === 'weekly') {
    return series.weekday === null
      ? null
      : { kind: 'weekly', weekday: series.weekday, hour, minute };
  }
  return series.monthDay === null
    ? null
    : { kind: 'monthly', monthDay: series.monthDay, hour, minute };
}
