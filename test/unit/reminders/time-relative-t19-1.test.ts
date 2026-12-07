import { DateTime } from 'luxon';
import { describe, expect, it, vi } from 'vitest';

import type { LlmService } from '../../../src/llm/llm.service';
import type { ChatUsersRepository } from '../../../src/reminders/chat-users.repository';
import { parseDeterministic, ReminderParser } from '../../../src/reminders/parser';
import { parseFuzzyWhen, TIME_DEFAULTS } from '../../../src/reminders/time-defaults';

const KYIV = 'Europe/Kyiv';
const at = (local: string, zone = KYIV) => DateTime.fromISO(local, { zone }).toJSDate();
const local = (date: Date | null | undefined, zone = KYIV) =>
  date ? DateTime.fromJSDate(date, { zone }).toFormat("yyyy-MM-dd'T'HH:mm:ss") : null;
// Середа, 02.12.2026, 09:17:42 у Києві – секунди лишаються, як у «+5m».
const NOW = at('2026-12-02T09:17:42');

describe('відносний час без LLM (T19.1)', () => {
  it.each([
    ['через 5 хв', '+5m'],
    ['через 5хв', '+5m'],
    ['через 10 хвилин', '+10m'],
    ['через 1 хвилину', '+1m'],
    ['через 3 хвилини', '+3m'],
    ['через хвилину', '+1m'],
    ['через хвилинку', '+1m'],
    ['через півгодини', '+30m'],
    ['за 5 хв', '+5m'],
    ['за 10 хвилин', '+10m'],
    ['за півгодини', '+30m'],
    ['через 2 год', '+2h'],
    ['через 5 годин', '+5h'],
    ['через 1 годину', '+1h'],
    ['через 2 години', '+2h'],
    ['через годину', '+1h'],
    ['через пару годин', '+2h'],
    ['за годину', '+1h'],
    ['за 2 години', '+2h'],
    ['Через 5 хв.', '+5m'],
    ['через 5 мин', '+5m'],
    ['через 10 минут', '+10m'],
    ['через 2 минуты', '+2m'],
    ['через 1 час', '+1h'],
    ['через 2 часа', '+2h'],
    ['через 5 часов', '+5h'],
    ['через час', '+1h'],
    ['через полчаса', '+30m'],
  ])('«%s» – те саме, що «%s»', (text, plus) => {
    const relative = parseDeterministic(text, NOW, KYIV);
    const expected = parseDeterministic(plus, NOW, KYIV);
    expect(expected).not.toBeNull();
    expect(relative).toEqual(expected);
  });

  it.each([
    ['через 1 день', '2026-12-03T09:17:42'],
    ['через 2 дні', '2026-12-04T09:17:42'],
    ['через 5 днів', '2026-12-07T09:17:42'],
    ['через 2 дня', '2026-12-04T09:17:42'],
    ['через 5 дней', '2026-12-07T09:17:42'],
    ['через тиждень', '2026-12-09T09:17:42'],
    ['через 1 тиждень', '2026-12-09T09:17:42'],
    ['через 2 тижні', '2026-12-16T09:17:42'],
  ])('«%s» → now + інтервал: %s', (text, expected) => {
    expect(local(parseDeterministic(text, NOW, KYIV)?.dueAt)).toBe(expected);
  });

  it('дні рахуються в зоні автора: перехід на літній час не зсуває годину', () => {
    const now = at('2026-03-28T09:00:00');
    expect(local(parseDeterministic('через 1 день', now, KYIV)?.dueAt)).toBe('2026-03-29T09:00:00');
  });

  it.each(['через тиждень', 'через неделю', 'через 1 тиждень', 'через 7 днів'])(
    'тиждень через перехід на літній час – та сама година: «%s»',
    (text) => {
      const now = at('2026-03-25T09:00:00');
      expect(local(parseDeterministic(text, now, KYIV)?.dueAt)).toBe('2026-04-01T09:00:00');
    },
  );

  it.each([
    ['через минуту', '+1m'],
    ['через пару хвилин', '+2m'],
    ['через пару минут', '+2m'],
  ])('«%s» – те саме, що «%s» (додатково)', (text, plus) => {
    expect(parseDeterministic(text, NOW, KYIV)).toEqual(parseDeterministic(plus, NOW, KYIV));
  });

  it.each([
    ['через 2 недели', '2026-12-16T09:17:42'],
    ['через пару днів', '2026-12-04T09:17:42'],
  ])('«%s» → %s', (text, expected) => {
    expect(local(parseDeterministic(text, NOW, KYIV)?.dueAt)).toBe(expected);
  });

  it('виконавець і текст після відносного часу – як для «+5m»', () => {
    expect(parseDeterministic('@t19_marta через 5 хв подзвонити', NOW, KYIV)).toEqual(
      parseDeterministic('@t19_marta +5m подзвонити', NOW, KYIV),
    );
    expect(parseDeterministic('me через годину звіт', NOW, KYIV)?.text).toBe('звіт');
  });

  it.each([
    'за годину роботи',
    'за 2 години роботи',
    'за годину до дзвінка',
    'за Берліном',
    'через 2 дні о 10 звіт',
    'через 5 хв завтра',
    'через пару',
    'через кілька годин',
  ])('не розбирається детерміновано: «%s»', (text) => {
    expect(parseDeterministic(text, NOW, KYIV)).toBeNull();
  });

  it('ReminderParser: «через 5 хв» – без LLM, у зоні автора', async () => {
    const call = vi.fn();
    const users: ChatUsersRepository = {
      findByUsername: vi.fn(() => Promise.resolve(null)),
      findByFirstName: vi.fn(() => Promise.resolve([])),
      isMember: vi.fn(() => Promise.resolve(false)),
    };
    const parser = new ReminderParser({ call } as unknown as LlmService, users);

    const result = await parser.parse({
      text: 'через 5 хв',
      now: NOW,
      timezone: KYIV,
      chatId: -1n,
      llmExcluded: true,
    });

    expect(call).not.toHaveBeenCalled();
    expect(result).toEqual({
      ok: true,
      reminder: {
        dueAt: new Date(NOW.getTime() + 5 * 60 * 1_000),
        assignee: { kind: 'me' },
        text: '',
        source: 'deterministic',
        confidence: 1,
      },
    });
  });
});

describe('нові розмиті маркери (T19.1)', () => {
  it('дефолти: наступний тиждень – пн 10:00, вихідні – сб 10:00', () => {
    expect(TIME_DEFAULTS.nextWeek).toEqual({ weekday: 1, hour: 10, minute: 0 });
    expect(TIME_DEFAULTS.weekend).toEqual({ weekday: 6, hour: 10, minute: 0 });
  });

  it.each([
    // [зараз (Київ), вираз, очікуваний момент (Київ)]; 02.12.2026 – середа.
    ['2026-12-02T09:00', 'наступного тижня', '2026-12-07T10:00'],
    ['2026-12-02T09:00', 'на наступному тижні', '2026-12-07T10:00'],
    ['2026-12-07T09:00', 'наступного тижня', '2026-12-14T10:00'],
    ['2026-12-06T20:00', 'наступного тижня', '2026-12-07T10:00'],
    ['2026-12-02T09:00', 'наступного тижня ввечері', '2026-12-07T18:00'],
    ['2026-12-02T09:00', 'до вечора', '2026-12-02T18:00'],
    ['2026-12-02T19:00', 'до вечора', '2026-12-03T18:00'],
    ['2026-12-02T09:00', 'до кінця дня', '2026-12-02T18:00'],
    ['2026-12-02T09:00', 'завтра до кінця дня', '2026-12-03T18:00'],
    ['2026-12-02T09:00', 'до обіду', '2026-12-02T13:00'],
    ['2026-12-02T14:00', 'до обіду', '2026-12-03T13:00'],
    ['2026-12-02T09:00', 'завтра до обіду', '2026-12-03T13:00'],
    ['2026-12-02T09:00', 'на вихідних', '2026-12-05T10:00'],
    ['2026-12-05T11:00', 'на вихідних', '2026-12-12T10:00'],
    // Російська.
    ['2026-12-02T09:00', 'сегодня вечером', '2026-12-02T18:00'],
    ['2026-12-02T09:00', 'завтра утром', '2026-12-03T10:00'],
    ['2026-12-02T09:00', 'послезавтра в обед', '2026-12-04T13:00'],
    ['2026-12-02T09:00', 'утром', '2026-12-02T10:00'],
    ['2026-12-02T11:00', 'утром', '2026-12-03T10:00'],
    ['2026-12-02T09:00', 'вечером', '2026-12-02T18:00'],
    ['2026-12-02T09:00', 'в обед', '2026-12-02T13:00'],
    ['2026-12-02T09:00', 'на неделе', '2026-12-04T10:00'],
    ['2026-12-02T09:00', 'до конца недели', '2026-12-04T10:00'],
    ['2026-12-02T09:00', 'на следующей неделе', '2026-12-07T10:00'],
    ['2026-12-02T09:00', 'в понедельник', '2026-12-07T10:00'],
    ['2026-12-02T09:00', 'во вторник', '2026-12-08T10:00'],
    ['2026-12-02T09:00', 'в среду', '2026-12-02T10:00'],
    ['2026-12-02T09:00', 'до среды', '2026-12-02T10:00'],
    ['2026-12-02T09:00', 'в четверг', '2026-12-03T10:00'],
    ['2026-12-02T09:00', 'до пятницы', '2026-12-04T10:00'],
    ['2026-12-02T09:00', 'в пятницу вечером', '2026-12-04T18:00'],
    ['2026-12-02T09:00', 'в субботу', '2026-12-05T10:00'],
    ['2026-12-02T09:00', 'в воскресенье', '2026-12-06T10:00'],
    ['2026-12-02T09:00', 'в пн', '2026-12-07T10:00'],
    ['2026-12-02T09:00', 'до пт', '2026-12-04T10:00'],
    ['2026-12-02T09:00', 'во вт', '2026-12-08T10:00'],
    ['2026-12-02T09:00', 'в вс', '2026-12-06T10:00'],
  ])('%s: «%s» → %s', (now, expression, expected) => {
    const date = parseFuzzyWhen(expression, at(now), KYIV);
    expect(
      date ? DateTime.fromJSDate(date, { zone: KYIV }).toFormat("yyyy-MM-dd'T'HH:mm") : null,
    ).toBe(expected);
  });
});
