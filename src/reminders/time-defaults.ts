import { DateTime } from 'luxon';

import {
  RELATIVE_START,
  RELATIVE_UNITS,
  RELATIVE_WORDS,
  type RelativeUnit,
  WEEKDAY_PREPOSITION,
  WEEKDAY_SHORT,
  WEEKDAY_WORDS,
} from './time-markers';

interface ClockTime {
  hour: number;
  minute: number;
}

/**
 * Дефолти для розмитого часу (T19) – у зоні автора. Їх же отримує LLM у `parse_reminder`.
 */
export const TIME_DEFAULTS = {
  /** «вранці», «зранку», «утром». */
  morning: { hour: 10, minute: 0 },
  /** «в обід», «до обіду», «в обед». */
  lunch: { hour: 13, minute: 0 },
  /** «ввечері», «до вечора», «до кінця дня», «вечером». */
  evening: { hour: 18, minute: 0 },
  /** «завтра», день тижня чи дата без години. */
  day: { hour: 10, minute: 0 },
  /** «на тижні», «до кінця тижня» – п'ятниця (luxon: 1 – пн, 7 – нд). */
  week: { weekday: 5, hour: 10, minute: 0 },
  /** «наступного тижня», «на следующей неделе» – понеділок наступного тижня (T19.1). */
  nextWeek: { weekday: 1, hour: 10, minute: 0 },
  /** «на вихідних» – субота (T19.1). */
  weekend: { weekday: 6, hour: 10, minute: 0 },
} as const;

/** `HH:mm` для промпту. */
export function clock(time: ClockTime): string {
  return `${String(time.hour).padStart(2, '0')}:${String(time.minute).padStart(2, '0')}`;
}

type Day =
  | { kind: 'offset'; days: number }
  | { kind: 'weekday'; weekday: number }
  | { kind: 'week' }
  | { kind: 'nextWeek' }
  | { kind: 'weekend' }
  | { kind: 'date'; day: number; month: number; year: number | null };

type Time = { kind: 'exact'; hour: number; minute: number } | { kind: 'part'; time: ClockTime };

const WEEKDAYS: readonly (readonly [number, RegExp])[] = [...WEEKDAY_WORDS, ...WEEKDAY_SHORT].map(
  ([weekday, word]) =>
    [weekday, new RegExp(`^(?:${WEEKDAY_PREPOSITION}\\s+)?${word}$`, 'iu')] as const,
);

function parseDay(part: string): Day | null {
  switch (part) {
    case 'сьогодні':
    case 'сегодня':
      return { kind: 'offset', days: 0 };
    case 'завтра':
      return { kind: 'offset', days: 1 };
    case 'післязавтра':
    case 'послезавтра':
      return { kind: 'offset', days: 2 };
    case 'на вихідних':
      return { kind: 'weekend' };
  }
  if (/^(?:(?:на|цього)\s+тижні|до\s+кінця\s+тижня|на\s+неделе|до\s+конца\s+недели)$/u.test(part)) {
    return { kind: 'week' };
  }
  if (/^(?:наступного\s+тижня|на\s+наступному\s+тижні|на\s+следующей\s+неделе)$/u.test(part)) {
    return { kind: 'nextWeek' };
  }
  const date = /^(\d{1,2})\.(\d{1,2})(?:\.(\d{4}))?$/u.exec(part);
  if (date) {
    return {
      kind: 'date',
      day: Number(date[1]),
      month: Number(date[2]),
      year: date[3] === undefined ? null : Number(date[3]),
    };
  }
  for (const [weekday, pattern] of WEEKDAYS) {
    if (pattern.test(part)) {
      return { kind: 'weekday', weekday };
    }
  }
  return null;
}

function parseTime(part: string): Time | null {
  if (/^(?:вранці|зранку|уранці|утром)$/u.test(part)) {
    return { kind: 'part', time: TIME_DEFAULTS.morning };
  }
  if (/^(?:(?:(?:в|у|на)\s+)?обід|до\s+обіду|(?:в|на)\s+обед)$/u.test(part)) {
    return { kind: 'part', time: TIME_DEFAULTS.lunch };
  }
  if (/^(?:ввечері|увечері|вечером|до\s+вечора|до\s+кінця\s+дня)$/u.test(part)) {
    return { kind: 'part', time: TIME_DEFAULTS.evening };
  }
  const exact = /^(?:об?\s+)?(\d{1,2})(?:[:.](\d{2}))?$/u.exec(part);
  // Голе число без «о» – не час («2 звіти»); «о 15» – так.
  if (exact && (exact[2] !== undefined || /^об?\s/u.test(part))) {
    const hour = Number(exact[1]);
    const minute = exact[2] === undefined ? 0 : Number(exact[2]);
    return hour <= 23 && minute <= 59 ? { kind: 'exact', hour, minute } : null;
  }
  return null;
}

const DAY_PART =
  '(?:наступного\\s+тижня|на\\s+наступному\\s+тижні|на\\s+следующей\\s+неделе|до\\s+конца\\s+недели|' +
  "сьогодні|завтра|післязавтра|(?:на|цього)\\s+тижні|до\\s+кінця\\s+тижня|\\d{1,2}\\.\\d{1,2}(?:\\.\\d{4})?|(?:(?:в|во|у|до|на)\\s+)?[\\p{L}'’ʼ`]+)";
const TIME_PART =
  '(?:до\\s+кінця\\s+дня|до\\s+(?:вечора|обіду)|утром|вечером|(?:в|на)\\s+обед|вранці|зранку|уранці|ввечері|увечері|(?:(?:в|у|на)\\s+)?обід|(?:об?\\s+)?\\d{1,2}(?:[:.]\\d{2})?)';
const DAY_TIME = new RegExp(`^(?<day>${DAY_PART})(?:\\s+(?<time>${TIME_PART}))?$`, 'iu');
const TIME_DAY = new RegExp(`^(?<time>${TIME_PART})(?:\\s+(?<day>${DAY_PART}))?$`, 'iu');

function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[’ʼ`]/gu, "'")
    .replace(/[,.!?;]+$/u, '')
    .replace(/\s*,\s*/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

/**
 * Без LLM розбирає вираз часу, що складається лише з дня й/або години: «завтра», «завтра о 13:00»,
 * «в п'ятницю вранці», «ввечері», «о 15», «на тижні», «до п'ятниці», «05.12 в обід».
 * Розмиті частини – дефолти з `TIME_DEFAULTS`. Без явного дня («ввечері», «о 15», день тижня,
 * «на тижні») час, що вже минув, переходить на наступний відповідний день; «сьогодні» й дата
 * лишаються як є, тож минулий момент далі відкидається як минуле.
 * null – вираз не повністю впізнано.
 */
export function parseFuzzyWhen(text: string, now: Date, timezone: string): Date | null {
  const input = normalize(text);
  for (const pattern of [DAY_TIME, TIME_DAY]) {
    const parts = splitParts(pattern.exec(input)?.groups);
    if (parts) {
      return resolveWhen(parts.day, parts.time, now, timezone);
    }
  }
  return null;
}

function splitParts(
  groups: Record<string, string | undefined> | undefined,
): { day: Day | null; time: Time | null } | null {
  if (!groups) {
    return null;
  }
  const day = groups.day === undefined ? null : parseDay(groups.day);
  const time = groups.time === undefined ? null : parseTime(groups.time);
  if ((groups.day !== undefined && !day) || (groups.time !== undefined && !time)) {
    return null;
  }
  return day || time ? { day, time } : null;
}

function resolveWhen(day: Day | null, time: Time | null, now: Date, timezone: string): Date | null {
  const nowLocal = DateTime.fromJSDate(now, { zone: timezone });
  if (!nowLocal.isValid) {
    throw new RangeError(`Невідома таймзона: ${timezone}`);
  }
  const at: ClockTime = time
    ? time.kind === 'exact'
      ? time
      : time.time
    : day?.kind === 'week'
      ? TIME_DEFAULTS.week
      : day?.kind === 'nextWeek'
        ? TIME_DEFAULTS.nextWeek
        : day?.kind === 'weekend'
          ? TIME_DEFAULTS.weekend
          : TIME_DEFAULTS.day;
  const on = (base: DateTime) =>
    base.set({ hour: at.hour, minute: at.minute, second: 0, millisecond: 0 });

  if (!day) {
    const today = on(nowLocal);
    return (today > nowLocal ? today : on(nowLocal.plus({ days: 1 }))).toJSDate();
  }
  switch (day.kind) {
    case 'offset':
      return on(nowLocal.plus({ days: day.days })).toJSDate();
    case 'weekday':
    case 'week':
    case 'weekend': {
      const weekday = day.kind === 'weekday' ? day.weekday : TIME_DEFAULTS[day.kind].weekday;
      let candidate = on(nowLocal.plus({ days: (weekday - nowLocal.weekday + 7) % 7 }));
      if (candidate <= nowLocal) {
        candidate = on(candidate.plus({ days: 7 }));
      }
      return candidate.toJSDate();
    }
    case 'nextWeek': {
      // Понеділок (чи інший день з дефолту) тижня, що йде за поточним.
      const nextWeek = nowLocal.startOf('week').plus({ weeks: 1 });
      return on(nextWeek.set({ weekday: TIME_DEFAULTS.nextWeek.weekday })).toJSDate();
    }
    case 'date': {
      const build = (year: number) =>
        DateTime.fromObject(
          { year, month: day.month, day: day.day, hour: at.hour, minute: at.minute },
          { zone: timezone },
        );
      let candidate = build(day.year ?? nowLocal.year);
      if (!candidate.isValid) {
        return null;
      }
      if (day.year === null && candidate.startOf('day') < nowLocal.startOf('day')) {
        candidate = build(nowLocal.year + 1);
      }
      return candidate.isValid ? candidate.toJSDate() : null;
    }
  }
}

export interface RelativeShift {
  /** Інтервал від `now` для luxon `plus`. */
  shift: Partial<Record<RelativeUnit, number>>;
  /** Текст після виразу часу. */
  rest: string;
}

/**
 * Відносний час на початку тексту (T19.1): «через 5 хв» → 5 хвилин, «через пару годин» → 2 години,
 * «через півгодини» → 30 хвилин, «за годину» → 1 година, «через тиждень» → 1 тиждень. «хвилину» чи «хвилинку» без числа – 1 хв.
 * null – тексту не починає відносний час.
 */
export function parseRelative(text: string): RelativeShift | null {
  const match = RELATIVE_START.exec(text);
  if (!match) {
    return null;
  }
  // «через 5 хв, подзвонити» → «подзвонити»; «через 5 хв.» → «».
  const rest = text
    .slice(match[0].length)
    .replace(/^[\s,.;:!?–-]+/u, '')
    .trim();
  const body = match[0]
    .toLowerCase()
    .replace(/^(?:через|за)\s+/u, '')
    .replace(/\s+/gu, ' ');
  for (const [word, shift] of RELATIVE_WORDS) {
    if (word.test(body)) {
      return { shift, rest };
    }
  }
  const parts = /^(\d{1,4}|пару)\s*(\p{L}+)$/u.exec(body);
  if (!parts) {
    return null;
  }
  const amount = parts[1] === 'пару' ? 2 : Number(parts[1]);
  const unit = RELATIVE_UNITS.find(([pattern]) => pattern.test(parts[2] ?? ''))?.[1];
  return unit ? { shift: { [unit]: amount }, rest } : null;
}
