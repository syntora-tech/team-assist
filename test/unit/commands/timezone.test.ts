import { describe, expect, it } from 'vitest';

import { DEFAULT_TIMEZONE, isValidTimezone } from '../../../src/config/timezone';

describe('валідація таймзони для /tz', () => {
  it.each([
    'Europe/Kyiv',
    'Europe/Lisbon',
    'Europe/Berlin',
    'America/New_York',
    'UTC',
    'Etc/GMT+3',
  ])('%s – валідна', (zone) => {
    expect(isValidTimezone(zone)).toBe(true);
  });

  it.each([
    'Mars/Base',
    'Europe/Kyyiv',
    '+03:00',
    'UTC+3',
    'GMT +2',
    'Europe/Kyiv; DROP',
    '',
    'Kyiv',
    `Europe/${'a'.repeat(80)}`,
  ])('%s – невалідна', (zone) => {
    expect(isValidTimezone(zone)).toBe(false);
  });

  it('дефолтна зона – Europe/Kyiv і вона валідна', () => {
    expect(DEFAULT_TIMEZONE).toBe('Europe/Kyiv');
    expect(isValidTimezone(DEFAULT_TIMEZONE)).toBe(true);
  });
});
