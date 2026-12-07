import { describe, expect, it } from 'vitest';

import {
  CONSENT_REACTIONS,
  classifyConsentReply,
  isConsent,
  isProposal,
  isRefusal,
} from '../../../src/reminders/consent-words';

describe('словники T19.2', () => {
  it.each([
    'давай сінканемося через 5 хв',
    '@x созвонимося завтра о 10?',
    'Давайте завтра о 15 обговоримо',
    'може в обід зідзвонимося',
    'можеш завтра о 10?',
    'зможеш сьогодні ввечері глянути',
    'пропоную синк о 16',
    'як щодо завтра о 12',
    'го в обід',
    'может созвонимся завтра',
    'сможешь сегодня вечером',
    'предлагаю созвониться в 15',
    'как насчёт завтра в 10',
  ])('пропозиція: %s', (text) => {
    expect(isProposal(text)).toBe(true);
  });

  it.each([
    'завтра о 15 сінканемося',
    'в обід созвонимося з @marta',
    '@marta завтра о 13:00 надішле рахунок',
    'гоу на обід', // «го» лише цілим словом
    'Подивлюсь завтра',
  ])('не пропозиція: %s', (text) => {
    expect(isProposal(text)).toBe(false);
  });

  it.each([
    'ок',
    'Окей!',
    'ok',
    'так',
    'давай',
    'го',
    'добре',
    'згода',
    'домовились',
    '+',
    '+ буду',
    'да',
    'хорошо',
    'договорились',
    'норм',
    'ну ок, домовились',
    'Так, буду',
  ])('згода: %s', (text) => {
    expect(isConsent(text)).toBe(true);
    expect(classifyConsentReply(text)).toBe('consent');
  });

  it.each(['дякую', 'зараз гляну календар', 'а що по бюджету, ок?', 'хм'])(
    'не згода: %s',
    (text) => {
      expect(classifyConsentReply(text)).toBeNull();
    },
  );

  it.each(['ні', 'Ні, сорі', 'нет', 'не можу', 'не могу', 'ні, не можу завтра', 'не зможу'])(
    'відмова: %s',
    (text) => {
      expect(isRefusal(text)).toBe(true);
      expect(classifyConsentReply(text)).toBe('refusal');
    },
  );

  it.each([
    'давай краще о 15',
    'ні, давай краще о 15',
    'може завтра о 10?',
    'лучше завтра',
    'о 16 підходить',
    'через годину',
  ])('контрпропозиція: %s', (text) => {
    expect(classifyConsentReply(text)).toBe('counter');
  });

  it('реакції-згода: 👍 👌 ✅ 🔥 ❤ 🤝; 👎 – ні', () => {
    for (const emoji of ['👍', '👌', '✅', '🔥', '❤', '❤️', '🤝']) {
      expect(CONSENT_REACTIONS.has(emoji)).toBe(true);
    }
    expect(CONSENT_REACTIONS.has('👎')).toBe(false);
  });
});
