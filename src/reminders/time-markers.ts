/**
 * Детерміновані маркери в тексті повідомлення (T19), без LLM:
 * чи є в ньому час (тоді шукаємо обіцянку), явна таймзона, синк і явне «нагадай …».
 */

// Межі слова для кирилиці: `\b` у JS бачить лише латиницю.
const L = '(?<![\\p{L}\\p{N}])';
const R = '(?![\\p{L}\\p{N}])';
const APOS = "['’ʼ`]";

/** Дні тижня в називному, знахідному й родовому відмінках. */
export const WEEKDAY_WORDS: readonly (readonly [number, string])[] = [
  [1, 'понеділ(?:ок|ка)'],
  [2, 'вівтор(?:ок|ка)'],
  [3, 'серед[аиу]'],
  [4, 'четвер(?:га)?'],
  [5, `п${APOS}ятниц[яію]`],
  [6, 'субот[аиу]'],
  [7, 'неділ[яію]'],
  // Російська (T19.1).
  [1, 'понедельник(?:а)?'],
  [2, 'вторник(?:а)?'],
  [3, 'сред[аыу]'],
  [4, 'четверг(?:а)?'],
  [5, 'пятниц[аыу]'],
  [6, 'суббот[аыу]'],
  [7, 'воскресень[ея]'],
];
/** Скорочення днів тижня: лише після прийменника («в пт», «до ср», «в вс»). */
export const WEEKDAY_SHORT: readonly (readonly [number, string])[] = [
  [1, 'пн'],
  [2, 'вт'],
  [3, 'ср'],
  [4, 'чт'],
  [5, 'пт'],
  [6, 'сб'],
  [7, 'нд'],
  [7, 'вс'],
];
/** Прийменники перед днем тижня: «в», «у», «до», «на» і російське «во» («во вторник»). */
export const WEEKDAY_PREPOSITION = '(?:в|во|у|до|на)';
const MONTHS =
  'січня|лютого|березня|квітня|травня|червня|липня|серпня|вересня|жовтня|листопада|грудня';

/** Одиниці відносного часу (T19.1). «час» – російська година; українське «часу» сюди не входить. */
export const RELATIVE_UNITS: readonly (readonly [RegExp, RelativeUnit])[] = [
  [/^(?:хв|хвилин[уи]?|хвилинк[уи]|мин|минут[уы]?|минутк[уи])$/u, 'minutes'],
  [/^(?:год|годин[уи]?|час(?:а|ов)?)$/u, 'hours'],
  [/^(?:день|дн(?:і|ів|я|ей))$/u, 'days'],
  [/^(?:тиждень|тижн(?:і|ів)|недел[юиь])$/u, 'weeks'],
];
export type RelativeUnit = 'minutes' | 'hours' | 'days' | 'weeks';
const RELATIVE_UNIT = `(?:${RELATIVE_UNITS.map(([unit]) => unit.source.slice(1, -1)).join('|')})`;

/** Без числа: «через годину», «через півгодини», «через полчаса», «через хвилинку». */
export const RELATIVE_WORDS: readonly (readonly [RegExp, Partial<Record<RelativeUnit, number>>])[] =
  [
    [/^(?:півгодини|пів\s+години|полчаса)$/u, { minutes: 30 }],
    [/^(?:годину|час)$/u, { hours: 1 }],
    [/^(?:хвилину|хвилинку|минуту|минутку)$/u, { minutes: 1 }],
    [/^(?:тиждень|неделю)$/u, { weeks: 1 }],
  ];
const RELATIVE_WORD = `(?:${RELATIVE_WORDS.map(([word]) => word.source.slice(1, -1)).join('|')})`;

// Після «за …» – тривалість, а не момент: «за годину роботи», «за годину до дзвінка».
const DURATION_TAIL = `(?!\\s+(?:роботи|праці|часу|дороги|їзди|ходьби|работы|до)${R})`;
// «через 5 хв», «через пару годин», «через годину». «пару» – 2.
const THROUGH = `через\\s+(?:(?:\\d{1,4}|пару)\\s*${RELATIVE_UNIT}|${RELATIVE_WORD})${R}`;
// «за 10 хв», «за годину», «за півгодини»: без числа – лише ці два, щоб не плутати із «за Берліном».
const WITHIN = `за\\s+(?:\\d{1,4}\\s*${RELATIVE_UNIT}|годину|півгодини|пів\\s+години)${R}${DURATION_TAIL}`;
const RELATIVE_SOURCE = `(?:${THROUGH}|${WITHIN})`;
/** Відносний час на початку рядка; розбір – `parseRelative` у `time-defaults.ts`. */
export const RELATIVE_START = new RegExp(`^${RELATIVE_SOURCE}`, 'iu');

const TIME_MARKERS = [
  'завтра',
  'сьогодні',
  'післязавтра',
  '(?:вранці|зранку|уранці)',
  '(?:ввечері|увечері)',
  '(?:в|у|на|після)\\s+обід(?:у)?',
  '(?:на|цього|наступного)\\s+тижні',
  'до\\s+кінця\\s+тижня',
  // T19.1.
  'наступного\\s+тижня',
  'на\\s+наступному\\s+тижні',
  'до\\s+(?:вечора|обіду|кінця\\s+дня)',
  'на\\s+вихідних',
  'сегодня',
  'послезавтра',
  'утром',
  'вечером',
  '(?:в|на|после)\\s+обед(?:а)?',
  'на\\s+(?:следующей\\s+)?неделе',
  'до\\s+конца\\s+недели',
  RELATIVE_SOURCE,
  `(?:${WEEKDAY_WORDS.map(([, word]) => word).join('|')})`,
  `${WEEKDAY_PREPOSITION}\\s+(?:${WEEKDAY_SHORT.map(([, word]) => word).join('|')})`,
  'об?\\s+\\d{1,2}(?:[:.]\\d{2})?',
  '\\d{1,2}:\\d{2}',
  '\\d{1,2}\\.\\d{1,2}(?:\\.\\d{2,4})?',
  `\\d{1,2}\\s+(?:${MONTHS})`,
];
const TIME_MARKER = new RegExp(`${L}(?:${TIME_MARKERS.join('|')})${R}`, 'iu');

// «за Берліном», «по Лісабону», «за київським часом»; «з Берліна» – не зона.
const ZONE_CITY = new RegExp(
  `${L}(?:за|по)\\s+(?:\\p{Lu}[\\p{L}-]*(?:ом|ем|єм|ою|ею|у|ю)|\\p{L}+ським\\s+час(?:ом|у))${R}`,
  'u',
);
// Абревіатури – лише великими літерами, щоб не плутати з українськими словами.
const ZONE_ABBR =
  /(?<![\p{L}\p{N}])(?:UTC|GMT|CET|CEST|EET|EEST|WET|WEST|BST|EST|EDT|PST|PDT)(?:\s?[+-]\d{1,2})?(?![\p{L}\p{N}])/u;

const SYNC = new RegExp(
  `${L}(?:с[иі]нкан[еу]мо(?:ся|сь)|созвонимо(?:ся|сь)|зідзвонимо(?:ся|сь)|обговоримо|` +
    // Російська (T19.1).
    `синк(?:ан|н)емся|созвонимся|обсудим)${R}`,
  'iu',
);

export interface TimeMarkers {
  /** Є маркер часу: обіцянку можна шукати (і кликати LLM). */
  time: boolean;
  /** Явна зона у фразі: детермінований розбір часу її не врахує. */
  zone: boolean;
}

export function detectTimeMarkers(text: string): TimeMarkers {
  return {
    time: TIME_MARKER.test(text),
    zone: ZONE_CITY.test(text) || ZONE_ABBR.test(text),
  };
}

/** «сінканемося», «созвонимося», «зідзвонимося», «обговоримо»; російською – «синканемся», «синкнемся», «созвонимся», «обсудим». */
export function isSync(text: string): boolean {
  return SYNC.test(text);
}

/** Початок явного «нагадай …»: за ним `hears` у RemindCommand, класифікатор його пропускає. */
export const EXPLICIT_REMIND_START = /^\s*нагадай(?:те)?(?![\p{L}\p{N}])/iu;
const EXPLICIT_REMIND = new RegExp(`${EXPLICIT_REMIND_START.source}[\\s,:]*([\\s\\S]*)$`, 'iu');
const SELF_WORD = /^(?:мені|мене)(?![\p{L}\p{N}])[\s,:]*/iu;

/**
 * «Нагадай мені …» / «нагадай @user …» на початку повідомлення – аргументи для `/remind`
 * («мені» → `me`). null – це не явне «нагадай».
 */
export function explicitRemindArgs(text: string): string | null {
  const match = EXPLICIT_REMIND.exec(text);
  if (!match) {
    return null;
  }
  return (match[1] ?? '').trim().replace(SELF_WORD, 'me ').trim();
}
