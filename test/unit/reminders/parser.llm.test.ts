import { describe, expect, it, vi } from 'vitest';

import type { LlmService } from '../../../src/llm/llm.service';
import type { LlmToolCall } from '../../../src/llm/llm.types';
import { uk } from '../../../src/i18n/uk';
import type { ChatUsersRepository } from '../../../src/reminders/chat-users.repository';
import {
  type ParseReminderToolInput,
  parseReminderPrompt,
  parseReminderTool,
  ReminderParser,
  type ReminderParseInput,
} from '../../../src/reminders/parser';

const CHAT_ID = -1009876543210n;
const MARTA = { tgId: 222n, username: 'marta_lis' };

function setup(llmAnswer: unknown) {
  const call = vi.fn<(params: LlmToolCall<ParseReminderToolInput>) => Promise<unknown>>(() =>
    Promise.resolve(llmAnswer),
  );
  const llm = { call } as unknown as LlmService;
  const findByUsername = vi.fn<ChatUsersRepository['findByUsername']>((_chatId, username) =>
    Promise.resolve(username.toLowerCase() === MARTA.username ? MARTA : null),
  );
  const users: ChatUsersRepository = {
    findByUsername,
    findByFirstName: vi.fn(() => Promise.resolve([])),
    isMember: vi.fn(() => Promise.resolve(false)),
  };
  return { parser: new ReminderParser(llm, users), call, findByUsername };
}

function input(overrides: Partial<ReminderParseInput> = {}): ReminderParseInput {
  return {
    text: 'нагадай Марті в пт о 10 надіслати договір',
    now: new Date('2026-12-01T15:00:00Z'),
    timezone: 'Europe/Kyiv',
    chatId: CHAT_ID,
    llmExcluded: false,
    ...overrides,
  };
}

describe('ReminderParser – LLM-гілка', () => {
  it('валідна відповідь: due_at_local переводиться в UTC у зоні автора', async () => {
    const { parser, call } = setup({
      due_at_local: '2026-12-04T10:00',
      assignee: '@marta_lis',
      text: 'надіслати договір',
      confidence: 0.92,
    });

    const result = await parser.parse(input());

    expect(result).toEqual({
      ok: true,
      reminder: {
        dueAt: new Date('2026-12-04T08:00:00.000Z'),
        assignee: { kind: 'user', tgId: MARTA.tgId, username: MARTA.username },
        text: 'надіслати договір',
        source: 'llm',
        confidence: 0.92,
      },
    });
    expect(call).toHaveBeenCalledTimes(1);
    const [params] = call.mock.calls[0] ?? [];
    expect(params?.purpose).toBe('parse_reminder');
    expect(params?.tool.name).toBe('parse_reminder');
    const content = JSON.stringify(params?.messages);
    expect(content).toContain('2026-12-01T15:00:00.000Z');
    expect(content).toContain('Europe/Kyiv');
    expect(content).toContain('надіслати договір');
  });

  it('assignee me – нагадування автору без пошуку в users', async () => {
    const { parser, findByUsername } = setup({
      due_at_local: '2026-12-02T09:00',
      assignee: 'me',
      text: 'звіт',
      confidence: 0.8,
    });

    const result = await parser.parse(input({ text: 'завтра о 9 звіт' }));

    expect(result.ok && result.reminder.assignee).toEqual({ kind: 'me' });
    expect(result.ok && result.reminder.dueAt.toISOString()).toBe('2026-12-02T07:00:00.000Z');
    expect(findByUsername).not.toHaveBeenCalled();
  });

  it('невалідна відповідь (LlmService повернув null) – unparsed', async () => {
    const { parser } = setup(null);
    expect(await parser.parse(input())).toEqual({ ok: false, error: { code: 'unparsed' } });
  });

  it('неіснуюча локальна дата від LLM – unparsed', async () => {
    const { parser } = setup({
      due_at_local: '2026-02-31T10:00',
      assignee: 'me',
      text: 'x',
      confidence: 0.9,
    });
    expect(await parser.parse(input())).toEqual({ ok: false, error: { code: 'unparsed' } });
  });

  it('схема tool відкидає невалідний формат due_at_local, assignee і confidence', () => {
    const valid = {
      due_at_local: '2026-12-04T10:00',
      assignee: '@marta_lis',
      text: 'x',
      confidence: 1,
    };
    const schema = parseReminderTool.schema;
    expect(schema.safeParse(valid).success).toBe(true);
    expect(schema.safeParse({ ...valid, due_at_local: '2026-12-04 10:00' }).success).toBe(false);
    expect(schema.safeParse({ ...valid, assignee: 'marta' }).success).toBe(false);
    expect(schema.safeParse({ ...valid, confidence: 1.5 }).success).toBe(false);
  });

  it('час у минулому – past', async () => {
    const { parser } = setup({
      due_at_local: '2026-12-01T09:00',
      assignee: 'me',
      text: 'стендап',
      confidence: 0.9,
    });
    expect(await parser.parse(input())).toEqual({ ok: false, error: { code: 'past' } });
  });

  it('далі ніж 365 днів – too_far', async () => {
    const { parser } = setup({
      due_at_local: '2028-01-10T10:00',
      assignee: 'me',
      text: 'продовжити домен',
      confidence: 0.9,
    });
    expect(await parser.parse(input())).toEqual({ ok: false, error: { code: 'too_far' } });
  });

  it('невідомий username – unknown_user з текстом «не знаю @… у цій групі»', async () => {
    const { parser, findByUsername } = setup({
      due_at_local: '2026-12-04T10:00',
      assignee: '@bohdan',
      text: 'рахунок',
      confidence: 0.9,
    });

    const result = await parser.parse(input());

    expect(result).toEqual({ ok: false, error: { code: 'unknown_user', username: 'bohdan' } });
    expect(findByUsername).toHaveBeenCalledWith(CHAT_ID, 'bohdan');
    expect(uk.reminders.unknownUser('bohdan')).toMatch(
      /^Не знаю @bohdan у цій групі. Я знаю лише тих/,
    );
  });
});

describe('ReminderParser – маршрутизація', () => {
  it('лише вираз часу («завтра о 13:00») – дефолти T19 без LLM', async () => {
    const { parser, call } = setup(null);

    expect(await parser.parse(input({ text: 'завтра о 13:00' }))).toEqual({
      ok: true,
      reminder: {
        dueAt: new Date('2026-12-02T11:00:00.000Z'),
        assignee: { kind: 'me' },
        text: '',
        source: 'deterministic',
        confidence: 1,
      },
    });
    expect(call).not.toHaveBeenCalled();
  });

  it('явна зона у фразі – лише LLM; її IANA-зона замінює зону автора (T19)', async () => {
    const { parser, call } = setup({
      due_at_local: '2026-12-02T13:00',
      assignee: 'me',
      text: 'дзвінок',
      confidence: 0.9,
      timezone: 'Europe/Berlin',
    });

    const result = await parser.parse(input({ text: '15:00 CET дзвінок' }));

    expect(call).toHaveBeenCalledTimes(1);
    // 13:00 у Берліні (UTC+1), а не в Києві.
    expect(result).toMatchObject({
      ok: true,
      reminder: { dueAt: new Date('2026-12-02T12:00:00Z') },
    });
  });

  it('невалідна зона від LLM – зона автора', async () => {
    const { parser } = setup({
      due_at_local: '2026-12-02T13:00',
      assignee: 'me',
      text: 'дзвінок',
      confidence: 0.9,
      timezone: 'Mars/Olympus',
    });

    const result = await parser.parse(input({ text: 'о 13 за Берліном дзвінок' }));

    expect(result).toMatchObject({
      ok: true,
      reminder: { dueAt: new Date('2026-12-02T11:00:00Z') },
    });
  });

  it('промпт parse_reminder отримує дефолти з TIME_DEFAULTS', () => {
    const prompt = parseReminderPrompt();
    expect(prompt).toContain('«вранці» – 10:00');
    expect(prompt).toContain('«в обід», «до обіду» чи «вдень» – 13:00');
    expect(prompt).toContain('«ввечері», «до вечора» чи «до кінця дня» – 18:00');
    expect(prompt).toContain("п'ятниця 10:00");
    expect(prompt).toContain('«наступного тижня» – понеділок 10:00');
    expect(prompt).toContain('«на вихідних» – субота 10:00');
    expect(prompt).not.toMatch(/\{\{/);
  });

  it('детермінований формат розбирається без LLM', async () => {
    const { parser, call } = setup(null);

    const result = await parser.parse(input({ text: '05.12 10:00 зустріч' }));

    expect(result).toEqual({
      ok: true,
      reminder: {
        dueAt: new Date('2026-12-05T08:00:00.000Z'),
        assignee: { kind: 'me' },
        text: 'зустріч',
        source: 'deterministic',
        confidence: 1,
      },
    });
    expect(call).not.toHaveBeenCalled();
  });

  it('детермінований формат теж перевіряє username', async () => {
    const { parser, call } = setup(null);
    expect(await parser.parse(input({ text: '@MARTA_LIS +2h договір' }))).toMatchObject({
      ok: true,
      reminder: { assignee: { kind: 'user', tgId: MARTA.tgId, username: MARTA.username } },
    });
    expect(await parser.parse(input({ text: '@nobody_here +2h договір' }))).toEqual({
      ok: false,
      error: { code: 'unknown_user', username: 'nobody_here' },
    });
    expect(call).not.toHaveBeenCalled();
  });

  it('детермінований час у минулому – past, без LLM', async () => {
    const { parser, call } = setup(null);
    expect(await parser.parse(input({ text: '01.12 10:00 звіт' }))).toEqual({
      ok: false,
      error: { code: 'past' },
    });
    expect(await parser.parse(input({ text: '+0m' }))).toEqual({
      ok: false,
      error: { code: 'past' },
    });
    expect(call).not.toHaveBeenCalled();
  });

  it('детермінований час далі ніж 365 днів – too_far', async () => {
    const { parser } = setup(null);
    expect(await parser.parse(input({ text: '+9000h' }))).toEqual({
      ok: false,
      error: { code: 'too_far' },
    });
  });

  it('топік llm_excluded: LLM не викликається, результат unparsed', async () => {
    const { parser, call } = setup({
      due_at_local: '2026-12-04T10:00',
      assignee: 'me',
      text: 'x',
      confidence: 1,
    });

    expect(await parser.parse(input({ llmExcluded: true }))).toEqual({
      ok: false,
      error: { code: 'unparsed' },
    });
    expect(call).not.toHaveBeenCalled();
  });
});
