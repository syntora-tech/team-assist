import { describe, expect, it } from 'vitest';

import { acceptParse, REMIND_MIN_CONFIDENCE } from '../../../src/commands/remind.cmd';
import { formatWhen, messageLink } from '../../../src/reminders/format';
import type { ParsedReminder } from '../../../src/reminders/parser';

describe('формат нагадувань', () => {
  it('дата українською в зоні виконавця', () => {
    expect(formatWhen(new Date('2026-12-05T10:00:00Z'), 'Europe/Lisbon')).toBe(
      'сб, 5 груд., 10:00',
    );
    expect(formatWhen(new Date('2026-12-05T10:00:00Z'), 'Europe/Kyiv')).toBe('сб, 5 груд., 12:00');
  });

  it('посилання на повідомлення топіка і General', () => {
    expect(messageLink(-1001122334455n, 10n, 77n)).toBe('https://t.me/c/1122334455/10/77');
    expect(messageLink(-1001122334455n, null, 77n)).toBe('https://t.me/c/1122334455/77');
  });
});

describe('поріг confidence LLM', () => {
  const reminder = (source: ParsedReminder['source'], confidence: number): ParsedReminder => ({
    dueAt: new Date(),
    assignee: { kind: 'me' },
    text: 'звіт',
    source,
    confidence,
  });

  it('LLM нижче порогу – unparsed, на порозі й вище – приймає', () => {
    expect(
      acceptParse({ ok: true, reminder: reminder('llm', REMIND_MIN_CONFIDENCE - 0.01) }),
    ).toEqual({
      ok: false,
      error: { code: 'unparsed' },
    });
    expect(acceptParse({ ok: true, reminder: reminder('llm', REMIND_MIN_CONFIDENCE) }).ok).toBe(
      true,
    );
    expect(acceptParse({ ok: true, reminder: reminder('deterministic', 1) }).ok).toBe(true);
  });
});
