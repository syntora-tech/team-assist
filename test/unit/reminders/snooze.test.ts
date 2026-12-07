import { DateTime } from 'luxon';
import { describe, expect, it } from 'vitest';

import { deliveryKeyboard, snoozeCallback, snoozeRows } from '../../../src/reminders/keyboards';
import {
  availableSnoozeVariants,
  rescheduleWhenText,
  SNOOZE_VARIANTS,
  snoozeDueAt,
  type SnoozeVariant,
} from '../../../src/reminders/snooze';

const KYIV = 'Europe/Kyiv';
const LISBON = 'Europe/Lisbon';

/** Локальний час у зоні → Date. */
function at(zone: string, iso: string): Date {
  return DateTime.fromISO(iso, { zone }).toJSDate();
}

function local(date: Date | null, zone: string): string | null {
  return date === null ? null : DateTime.fromJSDate(date, { zone }).toFormat("yyyy-MM-dd'T'HH:mm");
}

describe('snoozeDueAt', () => {
  // Середа, 2 грудня 2026, 12:00 за місцевим часом.
  const cases: [string, SnoozeVariant, string][] = [
    ['+15 хв', '15m', '2026-12-02T12:15'],
    ['+1 год', '1h', '2026-12-02T13:00'],
    ['сьогодні 18:00', 'today', '2026-12-02T18:00'],
    ['завтра 10:00', 'tmrw', '2026-12-03T10:00'],
    ['пн 10:00', 'mon', '2026-12-07T10:00'],
  ];
  for (const zone of [KYIV, LISBON]) {
    it.each(cases)(`${zone}: %s`, (_name, variant, expected) => {
      const now = at(zone, '2026-12-02T12:00');
      expect(local(snoozeDueAt(variant, now, zone), zone)).toBe(expected);
    });
  }

  it('один момент – різний результат у Києві й Лісабоні', () => {
    const now = new Date('2026-12-02T17:30:00Z'); // Київ 19:30, Лісабон 17:30
    expect(snoozeDueAt('today', now, KYIV)).toBeNull();
    expect(local(snoozeDueAt('today', now, LISBON), LISBON)).toBe('2026-12-02T18:00');
    expect(snoozeDueAt('15m', now, KYIV)).toEqual(snoozeDueAt('15m', now, LISBON));
  });

  it.each([KYIV, LISBON])('%s: [Сьогодні 18:00] о 17:59 – сьогодні, о 18:00 – немає', (zone) => {
    expect(local(snoozeDueAt('today', at(zone, '2026-12-02T17:59'), zone), zone)).toBe(
      '2026-12-02T18:00',
    );
    expect(snoozeDueAt('today', at(zone, '2026-12-02T18:00'), zone)).toBeNull();
    expect(snoozeDueAt('today', at(zone, '2026-12-02T23:10'), zone)).toBeNull();
  });

  it.each([
    ['неділя', '2026-12-06T20:00', '2026-12-07T10:00'],
    ['понеділок 09:00', '2026-12-07T09:00', '2026-12-14T10:00'],
    ['понеділок 11:00', '2026-12-07T11:00', '2026-12-14T10:00'],
    ['субота', '2026-12-05T12:00', '2026-12-07T10:00'],
  ])('[Пн 10:00]: %s', (_name, nowLocal, expected) => {
    expect(local(snoozeDueAt('mon', at(KYIV, nowLocal), KYIV), KYIV)).toBe(expected);
  });

  describe('перехід на літній час (28.03.2027) і зимовий (31.10.2027)', () => {
    it('Київ: [Завтра 10:00] із суботи – 10:00 за літнім часом (UTC+3)', () => {
      const due = snoozeDueAt('tmrw', at(KYIV, '2027-03-27T12:00'), KYIV);
      expect(due?.toISOString()).toBe('2027-03-28T07:00:00.000Z');
    });

    it('Київ: [Пн 10:00] з неділі переходу – понеділок 10:00 UTC+3', () => {
      const due = snoozeDueAt('mon', at(KYIV, '2027-03-28T09:00'), KYIV);
      expect(due?.toISOString()).toBe('2027-03-29T07:00:00.000Z');
    });

    it('Київ: [+1 год] через перехід – рівно година, на годиннику +2', () => {
      const now = new Date('2027-03-28T00:30:00Z'); // 02:30 UTC+2
      const due = snoozeDueAt('1h', now, KYIV);
      expect(due?.toISOString()).toBe('2027-03-28T01:30:00.000Z');
      expect(local(due, KYIV)).toBe('2027-03-28T04:30');
    });

    it('Лісабон: [Сьогодні 18:00] у день переходу на зимовий – 18:00 UTC+0', () => {
      const due = snoozeDueAt('today', at(LISBON, '2027-10-31T09:00'), LISBON);
      expect(due?.toISOString()).toBe('2027-10-31T18:00:00.000Z');
    });

    it('Лісабон: [Завтра 10:00] напередодні переходу на зимовий – 10:00 UTC+0', () => {
      const due = snoozeDueAt('tmrw', at(LISBON, '2027-10-30T21:00'), LISBON);
      expect(due?.toISOString()).toBe('2027-10-31T10:00:00.000Z');
    });
  });
});

describe('availableSnoozeVariants і кнопки', () => {
  const id = '0f8fad5b-d9cb-469f-a165-70867728950e';

  it('до 18:00 – усі варіанти, з 18:00 – без [Сьогодні 18:00]', () => {
    expect(availableSnoozeVariants(at(KYIV, '2026-12-02T17:59'), KYIV)).toEqual([
      ...SNOOZE_VARIANTS,
    ]);
    expect(availableSnoozeVariants(at(KYIV, '2026-12-02T18:00'), KYIV)).not.toContain('today');
  });

  it('callback кожного варіанта ≤ 64 байт', () => {
    for (const variant of SNOOZE_VARIANTS) {
      expect(Buffer.byteLength(snoozeCallback(variant, id))).toBeLessThanOrEqual(64);
    }
  });

  it('клавіатура доставки: [Готово], [+15 хв][+1 год], [Сьогодні][Завтра][Пн]', () => {
    const rows = deliveryKeyboard(id, at(KYIV, '2026-12-02T12:00'), KYIV).inline_keyboard;
    expect(
      rows.map((row) => row.map((b) => ('callback_data' in b ? b.callback_data : ''))),
    ).toEqual([
      [`rm:done:${id}`],
      [`rm:sn:15m:${id}`, `rm:sn:1h:${id}`],
      [`rm:sn:today:${id}`, `rm:sn:tmrw:${id}`, `rm:sn:mon:${id}`],
    ]);
  });

  it('snoozeRows бере callback ззовні (для /todo у T22)', () => {
    const rows = snoozeRows(at(KYIV, '2026-12-02T19:00'), KYIV, (v) => `td:${v}`);
    expect(rows.flat().map((b) => b.callback_data)).toEqual([
      'td:15m',
      'td:1h',
      'td:tmrw',
      'td:mon',
    ]);
  });
});

describe('rescheduleWhenText', () => {
  it.each([
    ['перенеси на 15:00', '15:00'],
    ['Перенеси на 15:00.', '15:00'],
    ['відклади на завтра', 'завтра'],
    ['відкладіть на завтра', 'завтра'],
    ['перенесіть на 15:00', '15:00'],
    ['відкладемо на завтра о 10', 'завтра о 10'],
    ['через годину', 'через годину'],
    ['15:00', '15:00'],
    ['завтра о 10', 'завтра о 10'],
    ['на 15:00', '15:00'],
    ['перенеси на вихідні', 'на вихідні'],
    ['давай через 5 хв', 'через 5 хв'],
    ['отложи на завтра', 'завтра'],
    ['будь ласка, перенеси його на 16:30', '16:30'],
  ])('«%s» → «%s»', (input, expected) => {
    expect(rescheduleWhenText(input)).toBe(expected);
  });
});
