import { describe, expect, it } from 'vitest';

import { digestDate } from '../../../src/commands/morning-digest';

// T24: вибір моменту дайджесту за зоною людини. 02.12.2026 – середа, 05–06.12 – вихідні.
describe('digestDate', () => {
  it.each([
    ['2026-12-02T07:30:00Z', 'Europe/Kyiv', '2026-12-02'],
    ['2026-12-02T07:44:59Z', 'Europe/Kyiv', '2026-12-02'],
    ['2026-12-02T07:45:00Z', 'Europe/Kyiv', null],
    ['2026-12-02T07:29:59Z', 'Europe/Kyiv', null],
    ['2026-12-02T07:30:00Z', 'Europe/Lisbon', null],
    ['2026-12-02T09:30:00Z', 'Europe/Lisbon', '2026-12-02'],
    ['2026-12-02T09:30:00Z', 'Europe/Kyiv', null],
    ['2026-12-05T07:30:00Z', 'Europe/Kyiv', null],
    ['2026-12-06T09:30:00Z', 'Europe/Lisbon', null],
    ['2026-12-07T07:30:00Z', 'Europe/Kyiv', '2026-12-07'],
    // Локальна дата, а не UTC: у Токіо 9:30 понеділка – це ще неділя за UTC.
    ['2026-12-07T00:30:00Z', 'Asia/Tokyo', '2026-12-07'],
  ])('%s у %s → %s', (now, zone, expected) => {
    expect(digestDate(new Date(now), zone, '09:30')).toBe(expected);
  });

  it('інший DIGEST_TIME зсуває вікно', () => {
    expect(digestDate(new Date('2026-12-02T13:05:00Z'), 'Europe/Kyiv', '15:00')).toBe('2026-12-02');
    expect(digestDate(new Date('2026-12-02T07:30:00Z'), 'Europe/Kyiv', '15:00')).toBeNull();
  });
});
