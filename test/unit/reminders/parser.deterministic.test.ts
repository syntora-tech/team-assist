import { describe, expect, it } from 'vitest';

import { parseDeterministic } from '../../../src/reminders/parser';

const KYIV = 'Europe/Kyiv';
const LISBON = 'Europe/Lisbon';

interface Case {
  name: string;
  text: string;
  /** Поточний момент, UTC. */
  now: string;
  zone: string;
  /** Очікуваний `dueAt` в UTC; null – детермінований парсер не впорався. */
  dueAt: string | null;
  assignee?: string;
  rest?: string;
}

const cases: Case[] = [
  {
    name: 'дата й час без року, рік поточний',
    text: '05.12 10:00 зустріч з NOVAX',
    now: '2026-12-01T15:00:00Z',
    zone: KYIV,
    dueAt: '2026-12-05T08:00:00.000Z',
    rest: 'зустріч з NOVAX',
  },
  {
    name: 'дата з роком',
    text: '05.12.2026 10:00 зустріч',
    now: '2026-12-01T15:00:00Z',
    zone: LISBON,
    dueAt: '2026-12-05T10:00:00.000Z',
    rest: 'зустріч',
  },
  {
    name: 'дата без року, що вже минула, – наступний рік',
    text: '05.01 09:30 звіт',
    now: '2026-12-01T15:00:00Z',
    zone: KYIV,
    dueAt: '2027-01-05T07:30:00.000Z',
  },
  {
    name: 'одноцифрові день, місяць і година',
    text: '5.1.2027 9:05',
    now: '2026-12-01T15:00:00Z',
    zone: LISBON,
    dueAt: '2027-01-05T09:05:00.000Z',
    rest: '',
  },
  {
    name: 'лише час, ще не минув – сьогодні',
    text: '18:00 подзвонити',
    now: '2026-12-01T15:00:00Z',
    zone: KYIV,
    dueAt: '2026-12-01T16:00:00.000Z',
    rest: 'подзвонити',
  },
  {
    name: 'лише час, уже минув – завтра',
    text: '10:00 подзвонити',
    now: '2026-12-01T15:00:00Z',
    zone: KYIV,
    dueAt: '2026-12-02T08:00:00.000Z',
  },
  {
    name: 'лише час, рівно зараз – завтра',
    text: '17:00',
    now: '2026-12-01T15:00:20Z',
    zone: KYIV,
    dueAt: '2026-12-02T15:00:00.000Z',
  },
  {
    name: 'північ: 23:30 у Києві, «00:15» – наступна доба',
    text: '00:15 бекап',
    now: '2026-12-01T21:30:00Z',
    zone: KYIV,
    dueAt: '2026-12-01T22:15:00.000Z',
  },
  {
    name: 'північ: у Лісабоні ще 1 грудня, у UTC теж, «00:30» – 2 грудня',
    text: '00:30',
    now: '2026-12-01T23:50:00Z',
    zone: LISBON,
    dueAt: '2026-12-02T00:30:00.000Z',
  },
  {
    name: 'північ: +45m о 23:30 переходить у наступну дату',
    text: '+45m',
    now: '2026-12-31T23:30:00Z',
    zone: LISBON,
    dueAt: '2027-01-01T00:15:00.000Z',
  },
  {
    name: 'відносний час у годинах',
    text: '+2h перевірити деплой',
    now: '2026-12-01T15:00:00Z',
    zone: KYIV,
    dueAt: '2026-12-01T17:00:00.000Z',
    rest: 'перевірити деплой',
  },
  {
    name: 'відносний час у хвилинах, великі літери',
    text: '+30M',
    now: '2026-12-01T15:00:00Z',
    zone: KYIV,
    dueAt: '2026-12-01T15:30:00.000Z',
  },
  {
    name: 'літній час, Лісабон: «10:00» через ніч переходу – 09:00 UTC',
    text: '10:00',
    now: '2026-03-28T12:00:00Z',
    zone: LISBON,
    dueAt: '2026-03-29T09:00:00.000Z',
  },
  {
    name: 'літній час, Лісабон: +2h через перехід – рівно 2 години',
    text: '+2h',
    now: '2026-03-29T00:30:00Z',
    zone: LISBON,
    dueAt: '2026-03-29T02:30:00.000Z',
  },
  {
    name: 'літній час, Лісабон: неіснуючий 01:30 зсувається на годину вперед',
    text: '29.03 01:30',
    now: '2026-03-28T12:00:00Z',
    zone: LISBON,
    dueAt: '2026-03-29T01:30:00.000Z',
  },
  {
    name: 'зимовий час, Лісабон: 10:00 після переходу – 10:00 UTC',
    text: '25.10 10:00',
    now: '2026-10-24T12:00:00Z',
    zone: LISBON,
    dueAt: '2026-10-25T10:00:00.000Z',
  },
  {
    name: 'літній час, Київ: «10:00» через ніч переходу – 07:00 UTC',
    text: '10:00',
    now: '2026-03-28T12:00:00Z',
    zone: KYIV,
    dueAt: '2026-03-29T07:00:00.000Z',
  },
  {
    name: 'літній час, Київ: неіснуючий 03:30 зсувається на годину вперед',
    text: '29.03.2026 03:30',
    now: '2026-03-28T12:00:00Z',
    zone: KYIV,
    dueAt: '2026-03-29T01:30:00.000Z',
  },
  {
    name: 'зимовий час, Київ: 10:00 після переходу – 08:00 UTC',
    text: '26.10 10:00',
    now: '2026-10-24T12:00:00Z',
    zone: KYIV,
    dueAt: '2026-10-26T08:00:00.000Z',
  },
  {
    name: 'зимовий час, Київ: +3h через перехід – рівно 3 години',
    text: '+3h',
    now: '2026-10-25T00:00:00Z',
    zone: KYIV,
    dueAt: '2026-10-25T03:00:00.000Z',
  },
  {
    name: 'виконавець @username перед часом',
    text: '@marta_lis 05.12 10:00 надіслати договір',
    now: '2026-12-01T15:00:00Z',
    zone: LISBON,
    dueAt: '2026-12-05T10:00:00.000Z',
    assignee: '@marta_lis',
    rest: 'надіслати договір',
  },
  {
    name: 'виконавець me',
    text: 'me +30m кава',
    now: '2026-12-01T15:00:00Z',
    zone: KYIV,
    dueAt: '2026-12-01T15:30:00.000Z',
    assignee: 'me',
    rest: 'кава',
  },
  {
    name: 'час і «завтра» – віддає LLM',
    text: '10:00 завтра звіт',
    now: '2026-12-01T15:00:00Z',
    zone: KYIV,
    dueAt: null,
  },
  {
    name: 'час і «в пт» – віддає LLM',
    text: '@marta_lis 10:00 в пт договір',
    now: '2026-12-01T15:00:00Z',
    zone: KYIV,
    dueAt: null,
  },
  {
    name: 'час і «tomorrow» – віддає LLM',
    text: '+2h tomorrow',
    now: '2026-12-01T15:00:00Z',
    zone: KYIV,
    dueAt: null,
  },
  {
    name: 'текст, що лише починається як день, – розбирає',
    text: '10:00 вторинний ринок',
    now: '2026-12-01T15:00:00Z',
    zone: KYIV,
    dueAt: '2026-12-02T08:00:00.000Z',
    rest: 'вторинний ринок',
  },
  {
    name: 'природна мова – не розбирає',
    text: 'завтра вранці',
    now: '2026-12-01T15:00:00Z',
    zone: KYIV,
    dueAt: null,
  },
  {
    name: 'година 25 – не розбирає',
    text: '25:00',
    now: '2026-12-01T15:00:00Z',
    zone: KYIV,
    dueAt: null,
  },
  {
    name: '31.02 – не розбирає',
    text: '31.02 10:00',
    now: '2026-12-01T15:00:00Z',
    zone: KYIV,
    dueAt: null,
  },
  {
    name: 'час, злитий із текстом, – не розбирає',
    text: '10:00зробити',
    now: '2026-12-01T15:00:00Z',
    zone: KYIV,
    dueAt: null,
  },
  {
    name: 'невідома одиниця – не розбирає',
    text: '+2d',
    now: '2026-12-01T15:00:00Z',
    zone: KYIV,
    dueAt: null,
  },
];

describe('parseDeterministic', () => {
  it('має щонайменше 15 кейсів', () => {
    expect(cases.length).toBeGreaterThanOrEqual(15);
  });

  it.each(cases)('$name', ({ text, now, zone, dueAt, assignee, rest }) => {
    const parsed = parseDeterministic(text, new Date(now), zone);
    if (dueAt === null) {
      expect(parsed).toBeNull();
      return;
    }
    expect(parsed).not.toBeNull();
    expect(parsed?.dueAt.toISOString()).toBe(dueAt);
    expect(parsed?.assignee).toBe(assignee ?? 'me');
    if (rest !== undefined) {
      expect(parsed?.text).toBe(rest);
    }
  });
});
