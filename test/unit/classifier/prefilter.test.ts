import { describe, expect, it } from 'vitest';

import {
  MIN_TEXT_LENGTH,
  type PrefilterContext,
  prefilterCommon,
  prefilterMessage,
  shouldClassify,
} from '../../../src/classifier/prefilter';
import { message } from './fixtures';

const NOW = new Date('2026-12-01T12:00:00Z');
const COOLDOWN_MS = 10 * 60 * 1_000;

function ctx(overrides: Partial<PrefilterContext> = {}): PrefilterContext {
  return {
    llmExcluded: false,
    paused: false,
    saveOnly: false,
    lastSuggestionAt: null,
    cooldownMs: COOLDOWN_MS,
    now: NOW,
    ...overrides,
  };
}

describe('shouldClassify', () => {
  it('звичайне довге повідомлення людини проходить', () => {
    expect(shouldClassify(message(), ctx())).toEqual({ ok: true });
  });

  it.each([
    ['автор – бот', { authorIsBot: true }, 'bot'],
    ['без автора (від імені каналу)', { authorId: null }, 'bot'],
    ['сервісне повідомлення', { isService: true, text: null }, 'service'],
    [
      'команда',
      { isCommand: true, text: '/remind завтра о 10 надіслати договір клієнту' },
      'command',
    ],
    ['редагування', { isEdit: true }, 'edited'],
    ['відповідь на інше повідомлення', { isReply: true }, 'reply'],
    ['медіа без підпису', { text: null, hasMedia: true }, 'no_text'],
    ['лише пробіли', { text: '   ' }, 'no_text'],
    ['коротке без медіа', { text: 'ок, дякую' }, 'short'],
  ] as const)('%s → skip %s', (_name, overrides, reason) => {
    expect(shouldClassify(message(overrides), ctx())).toEqual({ ok: false, skip: reason });
  });

  it('межа довжини: рівно MIN_TEXT_LENGTH символів проходить, на один менше – ні', () => {
    expect(shouldClassify(message({ text: 'а'.repeat(MIN_TEXT_LENGTH) }), ctx())).toEqual({
      ok: true,
    });
    expect(shouldClassify(message({ text: 'а'.repeat(MIN_TEXT_LENGTH - 1) }), ctx())).toEqual({
      ok: false,
      skip: 'short',
    });
  });

  it('короткий підпис медіа проходить: правило 40 символів лише для тексту без медіа', () => {
    expect(shouldClassify(message({ text: 'КП для Northbound', hasMedia: true }), ctx())).toEqual({
      ok: true,
    });
  });

  it.each([
    ['топік llm_excluded', { llmExcluded: true }, 'llm_excluded'],
    ['бот на паузі', { paused: true }, 'paused'],
    ['чат у режимі save-only', { saveOnly: true }, 'save_only'],
  ] as const)('%s → skip %s', (_name, overrides, reason) => {
    expect(shouldClassify(message(), ctx(overrides))).toEqual({ ok: false, skip: reason });
  });

  it('cooldown: пропозиція менше ніж 10 хв тому → skip, рівно 10 хв – уже можна', () => {
    const recent = new Date(NOW.getTime() - COOLDOWN_MS + 1_000);
    const old = new Date(NOW.getTime() - COOLDOWN_MS);
    expect(shouldClassify(message(), ctx({ lastSuggestionAt: recent }))).toEqual({
      ok: false,
      skip: 'cooldown',
    });
    expect(shouldClassify(message(), ctx({ lastSuggestionAt: old }))).toEqual({ ok: true });
  });

  it('SUGGESTION_COOLDOWN_MIN=1: через 59 с – skip cooldown, через 61 с – класифікуємо (T19)', () => {
    const cooldownMs = 60_000;
    const at = (seconds: number) => new Date(NOW.getTime() - seconds * 1_000);
    expect(shouldClassify(message(), ctx({ cooldownMs, lastSuggestionAt: at(59) }))).toEqual({
      ok: false,
      skip: 'cooldown',
    });
    expect(shouldClassify(message(), ctx({ cooldownMs, lastSuggestionAt: at(61) }))).toEqual({
      ok: true,
    });
  });

  it('SUGGESTION_COOLDOWN_MIN=0 – без паузи', () => {
    expect(
      shouldClassify(message(), ctx({ cooldownMs: 0, lastSuggestionAt: new Date(NOW) })),
    ).toEqual({ ok: true });
  });

  it('prefilterMessage не залежить від контексту БД', () => {
    expect(prefilterMessage(message())).toEqual({ ok: true });
    expect(prefilterMessage(message({ isReply: true }))).toEqual({ ok: false, skip: 'reply' });
  });

  it('prefilterCommon (T19): реплай і короткий текст проходять, бот і команда – ні', () => {
    expect(prefilterCommon(message({ isReply: true }))).toEqual({ ok: true });
    expect(prefilterCommon(message({ text: 'завтра о 10' }))).toEqual({ ok: true });
    expect(prefilterCommon(message({ authorIsBot: true }))).toEqual({ ok: false, skip: 'bot' });
    expect(prefilterCommon(message({ isCommand: true }))).toEqual({
      ok: false,
      skip: 'command',
    });
    expect(prefilterCommon(message({ isEdit: true }))).toEqual({ ok: false, skip: 'edited' });
    expect(prefilterCommon(message({ text: ' ' }))).toEqual({ ok: false, skip: 'no_text' });
  });
});
