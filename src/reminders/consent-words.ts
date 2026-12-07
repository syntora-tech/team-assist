/**
 * Детерміновані словники T19.2, без LLM: чи повідомлення – пропозиція іншій людині,
 * і чи відповідь на неї – згода, відмова або контрпропозиція.
 */

import { detectTimeMarkers } from './time-markers';

// Межі слова для кирилиці: `\b` у JS бачить лише латиницю.
const L = '(?<![\\p{L}\\p{N}])';
const R = '(?![\\p{L}\\p{N}])';

function words(list: readonly string[]): RegExp {
  return new RegExp(`${L}(?:${list.join('|')})${R}`, 'iu');
}

/** Ознака пропозиції чи питання (разом зі знаком «?»). */
export const PROPOSAL_WORDS = [
  'давай',
  'давайте',
  'го',
  'може',
  'можемо',
  'можеш',
  'зможеш',
  'пропоную',
  'як щодо',
  // Російська.
  'может',
  'можем',
  'можешь',
  'сможешь',
  'предлагаю',
  'как насч[её]т',
] as const;
const PROPOSAL = words(PROPOSAL_WORDS);

/** Слова згоди: рахуються серед перших трьох слів відповіді. */
export const CONSENT_WORDS = [
  'ок',
  'окей',
  'ok',
  'okay',
  'так',
  'давай',
  'го',
  'добре',
  'згода',
  'домовились',
  'да',
  'хорошо',
  'договорились',
  'норм',
] as const;
const CONSENT_SET: ReadonlySet<string> = new Set(CONSENT_WORDS);
const CONSENT_WINDOW_WORDS = 3;

/** Відмова – будь-де у відповіді. */
export const REFUSAL_WORDS = ['ні', 'нет', 'не можу', 'не могу', 'не зможу', 'не смогу'] as const;
const REFUSAL = words(REFUSAL_WORDS.map((word) => word.replace(' ', '\\s+')));

/** З цими словами маркер часу поруч із відмовою – це контрпропозиція («ні, давай краще о 15»). */
const COUNTER_CUE = words(['краще', 'давай', 'давайте', 'може', 'лучше', 'может']);

/** Реакції, що означають згоду. ❤ Telegram надсилає без VS16, але приймаємо обидва варіанти. */
export const CONSENT_REACTIONS: ReadonlySet<string> = new Set([
  '👍',
  '👌',
  '✅',
  '🔥',
  '❤',
  '❤️',
  '🤝',
]);

/** Пропозиція чи питання до іншої людини: «?» або слово-пропозиція. Маркер часу перевіряє викликач. */
export function isProposal(text: string): boolean {
  return text.includes('?') || PROPOSAL.test(text);
}

export function isRefusal(text: string): boolean {
  return REFUSAL.test(text);
}

/** Слово згоди серед перших трьох слів або «+» на початку. */
export function isConsent(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.startsWith('+')) {
    return true;
  }
  const tokens = trimmed.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return tokens.slice(0, CONSENT_WINDOW_WORDS).some((token) => CONSENT_SET.has(token));
}

export type ConsentReply = 'counter' | 'refusal' | 'consent' | null;

/**
 * Що означає відповідь адресата: контрпропозиція (маркер часу, і без відмови або з «краще»,
 * «давай», «може»), відмова, згода або нічого (null).
 */
export function classifyConsentReply(text: string): ConsentReply {
  const refusal = isRefusal(text);
  if (detectTimeMarkers(text).time && (!refusal || COUNTER_CUE.test(text))) {
    return 'counter';
  }
  if (refusal) {
    return 'refusal';
  }
  return isConsent(text) ? 'consent' : null;
}
