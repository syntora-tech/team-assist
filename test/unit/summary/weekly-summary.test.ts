import { describe, expect, it } from 'vitest';

import { uk } from '../../../src/i18n/uk';
import {
  renderSummary,
  SUMMARY_BLOCK_LIMIT,
  SUMMARY_MAX_LENGTH,
  type SummaryReminder,
  summaryWindow,
} from '../../../src/summary/weekly-summary';

const KYIV = 'Europe/Kyiv';
const CHAT = -1009876543210n;

function reminder(over: Partial<SummaryReminder> = {}): SummaryReminder {
  return {
    chatId: CHAT,
    threadId: 2n,
    sourceMessageId: 10n,
    text: 'надіслати КП',
    status: 'scheduled',
    who: { tgId: 1n, username: 'olena', displayName: 'Олена' },
    ...over,
  };
}

describe('summaryWindow (T26)', () => {
  it('тиждень починається з понеділка 00:00 у зоні чату, а не UTC', () => {
    // Пт 04.12.2026 17:00 у Києві (UTC+2) = 15:00 UTC.
    const window = summaryWindow(new Date('2026-12-04T15:00:00Z'), KYIV);
    expect(window.weekStart).toEqual(new Date('2026-11-29T22:00:00Z'));
    expect(window.dueAt).toEqual(new Date('2026-12-04T15:00:00Z'));
    expect(window.due).toBe(true);
  });

  it('межа понеділка: неділя 23:59 у зоні – ще попередній тиждень', () => {
    const sunday = summaryWindow(new Date('2026-11-29T21:59:00Z'), KYIV);
    expect(sunday.weekStart).toEqual(new Date('2026-11-22T22:00:00Z'));
    const monday = summaryWindow(new Date('2026-11-29T22:00:00Z'), KYIV);
    expect(monday.weekStart).toEqual(new Date('2026-11-29T22:00:00Z'));
  });

  it('пора лише в п’ятницю від 17:00 до кінця доби в зоні чату', () => {
    expect(summaryWindow(new Date('2026-12-04T14:59:00Z'), KYIV).due).toBe(false);
    expect(summaryWindow(new Date('2026-12-04T21:59:00Z'), KYIV).due).toBe(true);
    expect(summaryWindow(new Date('2026-12-04T22:00:00Z'), KYIV).due).toBe(false);
    expect(summaryWindow(new Date('2026-12-03T15:00:00Z'), KYIV).due).toBe(false);
  });

  it('інша зона чату – своя п’ятниця 17:00', () => {
    // Пт 17:00 у Лісабоні (UTC+0 взимку) – у Києві вже 19:00.
    expect(summaryWindow(new Date('2026-12-04T16:59:00Z'), 'Europe/Lisbon').due).toBe(false);
    expect(summaryWindow(new Date('2026-12-04T17:00:00Z'), 'Europe/Lisbon').due).toBe(true);
  });

  it('літній час: п’ятниця 17:00 за київським літнім часом', () => {
    // 05.06.2026 – UTC+3.
    expect(summaryWindow(new Date('2026-06-05T14:00:00Z'), KYIV).due).toBe(true);
    expect(summaryWindow(new Date('2026-06-05T13:59:00Z'), KYIV).due).toBe(false);
  });
});

describe('renderSummary (T26)', () => {
  const window = summaryWindow(new Date('2026-12-04T15:00:00Z'), KYIV);

  it('порожній тиждень – null', () => {
    expect(renderSummary([], window, KYIV)).toBeNull();
  });

  it('групує «Виконано» і «Відкрито»: виконавець, текст, посилання', () => {
    const text = renderSummary(
      [
        reminder({ status: 'done', text: 'скинути договір', sourceMessageId: 11n }),
        reminder({ status: 'scheduled' }),
        reminder({
          status: 'sent',
          text: 'синк',
          threadId: null,
          sourceMessageId: 12n,
          who: { tgId: 2n, username: null, displayName: 'Іван' },
        }),
      ],
      window,
      KYIV,
    );
    expect(text).toBe(
      [
        uk.summary.header('30.11', '04.12'),
        '',
        uk.summary.done(1),
        '• @olena – скинути договір – https://t.me/c/9876543210/2/11',
        '',
        uk.summary.open(2),
        '• @olena – надіслати КП – https://t.me/c/9876543210/2/10',
        '• Іван – синк – https://t.me/c/9876543210/12',
      ].join('\n'),
    );
  });

  it('лише відкриті – блоку «Виконано» немає', () => {
    const text = renderSummary([reminder()], window, KYIV) ?? '';
    expect(text).not.toContain(uk.summary.done(0));
    expect(text).toContain(uk.summary.open(1));
  });

  it('до 20 рядків на блок, далі «і ще N»', () => {
    const done = Array.from({ length: 23 }, (_, i) =>
      reminder({ status: 'done', text: `готово ${i + 1}` }),
    );
    const open = Array.from({ length: 21 }, (_, i) => reminder({ text: `відкрито ${i + 1}` }));
    const lines = (renderSummary([...done, ...open], window, KYIV) ?? '').split('\n');
    expect(lines.filter((l) => l.includes('готово '))).toHaveLength(SUMMARY_BLOCK_LIMIT);
    expect(lines.filter((l) => l.includes('відкрито '))).toHaveLength(SUMMARY_BLOCK_LIMIT);
    expect(lines).toContain(uk.summary.more(3));
    expect(lines).toContain(uk.summary.more(1));
    expect(lines).toContain(uk.summary.done(23));
    expect(lines).toContain(uk.summary.open(21));
    expect(lines.indexOf(uk.summary.more(3))).toBeLessThan(lines.indexOf(uk.summary.open(21)));
  });

  it('довгі тексти скорочуються так, щоб повідомлення влізло в ліміт Telegram', () => {
    const long = 'дуже довге завдання '.repeat(30);
    const many = Array.from({ length: 40 }, (_, i) =>
      reminder({ status: i % 2 === 0 ? 'done' : 'scheduled', text: long }),
    );
    const text = renderSummary(many, window, KYIV) ?? '';
    expect(text.length).toBeLessThanOrEqual(SUMMARY_MAX_LENGTH);
    expect(text).toContain('…');
  });
});

describe('renderSummary: довгі імена (T26)', () => {
  it('40 рядків з довгими іменами без username теж влазять у ліміт', () => {
    const window = summaryWindow(new Date('2026-12-04T15:00:00Z'), KYIV);
    const many = Array.from({ length: 40 }, (_, i) =>
      reminder({
        status: i % 2 === 0 ? 'done' : 'sent',
        text: 'задача '.repeat(40),
        who: { tgId: BigInt(i), username: null, displayName: 'Ім’я'.repeat(32) },
      }),
    );
    expect((renderSummary(many, window, KYIV) ?? '').length).toBeLessThanOrEqual(
      SUMMARY_MAX_LENGTH,
    );
  });
});
