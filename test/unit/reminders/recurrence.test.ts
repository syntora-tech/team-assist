import { DateTime } from 'luxon';
import { describe, expect, it } from 'vitest';

import {
  formatRule,
  nextOccurrence,
  parseRecurrence,
  type RecurrenceRule,
} from '../../../src/reminders/recurrence';

const KYIV = 'Europe/Kyiv';
const LISBON = 'Europe/Lisbon';

function at(zone: string, iso: string): Date {
  return DateTime.fromISO(iso, { zone }).toJSDate();
}

function local(date: Date, zone: string): string {
  return DateTime.fromJSDate(date, { zone }).toFormat("yyyy-MM-dd'T'HH:mm");
}

describe('T25: розбір правил', () => {
  const weekdays: [number, string, string, string][] = [
    [1, 'щопонеділка', 'every пн', 'кожного понеділка'],
    [2, 'щовівторка', 'every вт', 'кожного вівторка'],
    [3, 'щосереди', 'every ср', 'кожної середи'],
    [4, 'щочетверга', 'every чт', 'кожного четверга'],
    [5, "щоп'ятниці", 'every пт', "кожної п'ятниці"],
    [6, 'щосуботи', 'every сб', 'кожної суботи'],
    [7, 'щонеділі', 'every нд', 'кожної неділі'],
  ];

  it.each(weekdays)('день тижня %i: «%s», «%s», «%s»', (weekday, ukr, every, each) => {
    for (const [phrase, expectedHour, expectedMinute] of [
      [`${ukr} о 17 звіт`, 17, 0],
      [`${every} 17:30 звіт`, 17, 30],
      [`${each} об 11 звіт`, 11, 0],
    ] as const) {
      expect(parseRecurrence(phrase), phrase).toEqual({
        ok: true,
        recurrence: {
          rule: { kind: 'weekly', weekday, hour: expectedHour, minute: expectedMinute },
          assignee: 'me',
          text: 'звіт',
        },
      });
    }
  });

  it('день тижня англійською і апостроф ’: «every fri», «щоп’ятниці»', () => {
    expect(parseRecurrence('every fri 09:15 стендап')).toMatchObject({
      ok: true,
      recurrence: { rule: { kind: 'weekly', weekday: 5, hour: 9, minute: 15 } },
    });
    expect(parseRecurrence('щоп’ятниці о 17 звіт')).toMatchObject({
      ok: true,
      recurrence: { rule: { kind: 'weekly', weekday: 5, hour: 17 } },
    });
  });

  it.each(Array.from({ length: 31 }, (_, i) => i + 1))('число %i', (day) => {
    for (const phrase of [
      `every ${day} 10:00 рахунки`,
      `кожного ${day}-го числа о 10 рахунки`,
      `кожного ${day} числа о 10 рахунки`,
      `щомісяця ${day}-го о 10 рахунки`,
    ]) {
      expect(parseRecurrence(phrase), phrase).toEqual({
        ok: true,
        recurrence: {
          rule: { kind: 'monthly', monthDay: day, hour: 10, minute: 0 },
          assignee: 'me',
          text: 'рахунки',
        },
      });
    }
  });

  it.each([
    ['щопонеділка звіт', { kind: 'weekly', weekday: 1, hour: 10, minute: 0 }, 'звіт'],
    ['every пт звіт', { kind: 'weekly', weekday: 5, hour: 10, minute: 0 }, 'звіт'],
    [
      'кожного 1-го числа рахунки',
      { kind: 'monthly', monthDay: 1, hour: 10, minute: 0 },
      'рахунки',
    ],
    ['every 15 рахунки', { kind: 'monthly', monthDay: 15, hour: 10, minute: 0 }, 'рахунки'],
    // Число без «о» – не година.
    ['щопонеділка 3 задачі', { kind: 'weekly', weekday: 1, hour: 10, minute: 0 }, '3 задачі'],
  ] as const)('без години – 10:00: «%s»', (phrase, rule, text) => {
    expect(parseRecurrence(phrase)).toEqual({
      ok: true,
      recurrence: { rule, assignee: 'me', text },
    });
  });

  it('виконавець: me, @username; кома після часу', () => {
    expect(parseRecurrence('@t25_marta щопонеділка о 10, звіт')).toMatchObject({
      ok: true,
      recurrence: { assignee: '@t25_marta', text: 'звіт' },
    });
    expect(parseRecurrence('me every 1 10:00 рахунки')).toMatchObject({
      ok: true,
      recurrence: { assignee: 'me', text: 'рахунки' },
    });
    expect(parseRecurrence('щопонеділка о 10')).toMatchObject({
      ok: true,
      recurrence: { text: '' },
    });
  });

  it.each([
    'щопонеділка о 25 звіт',
    'every пн 24:00 звіт',
    'every пн 10:60 звіт',
    'кожного 32-го числа о 10 рахунки',
    'кожного 0-го числа рахунки',
    'every 32 10:00 рахунки',
    'every 0 10:00 рахунки',
    'щопонеділка о 100 звіт',
    'щопонеділка 10:5 звіт',
  ])('невалідне правило: «%s»', (phrase) => {
    expect(parseRecurrence(phrase)).toEqual({ ok: false, error: 'invalid' });
  });

  it.each([
    'завтра о 10 звіт',
    '10:00 звіт',
    '+2h звіт',
    'щось кожного понеділка',
    'щопонеділковий звіт',
    'щомісяця рахунки',
    'me кожного 2 години пити воду',
  ])('не правило – звичайний /remind: «%s»', (phrase) => {
    expect(parseRecurrence(phrase)).toBeNull();
  });

  it('текст правила для підтвердження й /todo', () => {
    expect(formatRule({ kind: 'weekly', weekday: 1, hour: 10, minute: 0 })).toBe(
      'щопонеділка о 10:00',
    );
    expect(formatRule({ kind: 'weekly', weekday: 5, hour: 17, minute: 5 })).toBe(
      "щоп'ятниці о 17:05",
    );
    expect(formatRule({ kind: 'monthly', monthDay: 1, hour: 10, minute: 0 })).toBe(
      'кожного 1-го числа о 10:00',
    );
  });
});

describe('T25: наступне входження', () => {
  const monday10: RecurrenceRule = { kind: 'weekly', weekday: 1, hour: 10, minute: 0 };
  const cases: [string, RecurrenceRule, string, string, string][] = [
    ['пн 10:00, з неділі', monday10, KYIV, '2026-12-06T12:00', '2026-12-07T10:00'],
    [
      'пн 10:00, з пн 09:00 – той самий день',
      monday10,
      KYIV,
      '2026-12-07T09:00',
      '2026-12-07T10:00',
    ],
    [
      'пн 10:00, рівно в момент входження – наступний тиждень',
      monday10,
      KYIV,
      '2026-12-07T10:00',
      '2026-12-14T10:00',
    ],
    ['пн 10:00, через кінець року', monday10, KYIV, '2026-12-29T10:00', '2027-01-04T10:00'],
    [
      'нд 10:00 через перехід на літній час (Київ)',
      { kind: 'weekly', weekday: 7, hour: 10, minute: 0 },
      KYIV,
      '2027-03-21T10:00',
      '2027-03-28T10:00',
    ],
    [
      'нд 03:30 – неіснуючий час у Києві, на годину вперед',
      { kind: 'weekly', weekday: 7, hour: 3, minute: 30 },
      KYIV,
      '2027-03-27T12:00',
      '2027-03-28T04:30',
    ],
    [
      'нд 01:30 – неіснуючий час у Лісабоні, на годину вперед',
      { kind: 'weekly', weekday: 7, hour: 1, minute: 30 },
      LISBON,
      '2027-03-27T12:00',
      '2027-03-28T02:30',
    ],
    [
      'нд 10:00 через перехід на зимовий час (Лісабон)',
      { kind: 'weekly', weekday: 7, hour: 10, minute: 0 },
      LISBON,
      '2027-10-24T10:00',
      '2027-10-31T10:00',
    ],
    [
      '1-ше число, через кінець місяця',
      { kind: 'monthly', monthDay: 1, hour: 10, minute: 0 },
      KYIV,
      '2026-12-15T10:00',
      '2027-01-01T10:00',
    ],
    [
      '31-ше в лютому – останній день місяця',
      { kind: 'monthly', monthDay: 31, hour: 10, minute: 0 },
      KYIV,
      '2027-01-31T10:00',
      '2027-02-28T10:00',
    ],
    [
      '31-ше в лютому високосного року',
      { kind: 'monthly', monthDay: 31, hour: 10, minute: 0 },
      KYIV,
      '2028-01-31T10:00',
      '2028-02-29T10:00',
    ],
    [
      '31-ше після лютого – знову 31-ше',
      { kind: 'monthly', monthDay: 31, hour: 10, minute: 0 },
      KYIV,
      '2027-02-28T10:00',
      '2027-03-31T10:00',
    ],
    [
      '30-те в квітні, з 30 квітня після часу',
      { kind: 'monthly', monthDay: 30, hour: 9, minute: 0 },
      LISBON,
      '2027-04-30T11:00',
      '2027-05-30T09:00',
    ],
    [
      '31-ше через перехід на літній час (Київ, березень)',
      { kind: 'monthly', monthDay: 31, hour: 10, minute: 0 },
      KYIV,
      '2027-02-28T10:00',
      '2027-03-31T10:00',
    ],
  ];

  it.each(cases)('%s', (_name, rule, zone, after, expected) => {
    expect(local(nextOccurrence(rule, zone, at(zone, after)), zone)).toBe(expected);
  });

  it('зсув UTC на перехід часу: 10:00 у Києві – 08:00 UTC узимку, 07:00 UTC улітку', () => {
    const first = nextOccurrence(monday10, KYIV, at(KYIV, '2027-03-21T12:00'));
    const second = nextOccurrence(monday10, KYIV, first);
    expect(first.toISOString()).toBe('2027-03-22T08:00:00.000Z');
    expect(second.toISOString()).toBe('2027-03-29T07:00:00.000Z');
    const autumn = nextOccurrence(monday10, LISBON, at(LISBON, '2027-10-26T12:00'));
    // Лісабон: 10:00 WET (UTC+0) після 31.10.
    expect(autumn.toISOString()).toBe('2027-11-01T10:00:00.000Z');
  });

  it('нд 03:30 у день переходу на зимовий час у Києві – 03:30 за місцевим часом', () => {
    const rule: RecurrenceRule = { kind: 'weekly', weekday: 7, hour: 3, minute: 30 };
    const next = nextOccurrence(rule, KYIV, at(KYIV, '2027-10-30T12:00'));
    expect(local(next, KYIV)).toBe('2027-10-31T03:30');
    // Наступне – тиждень потому, без подвійного входження в ту саму ніч.
    expect(local(nextOccurrence(rule, KYIV, next), KYIV)).toBe('2027-11-07T03:30');
  });
});
