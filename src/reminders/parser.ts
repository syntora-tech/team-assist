import { Inject, Injectable } from '@nestjs/common';
import { DateTime } from 'luxon';
import type { User } from 'grammy/types';
import { z } from 'zod';

import { LlmService } from '../llm/llm.service';
import type { LlmTool } from '../llm/llm.types';
import { isValidTimezone } from '../config/timezone';
import { renderPrompt } from '../llm/render-prompt';
import { CHAT_USERS_REPOSITORY, type ChatUsersRepository } from './chat-users.repository';
import { clock, parseFuzzyWhen, parseRelative, TIME_DEFAULTS } from './time-defaults';
import { detectTimeMarkers } from './time-markers';

/** Нагадування не можна поставити далі, ніж на стільки днів уперед. */
export const MAX_REMINDER_AHEAD_DAYS = 365;

const USERNAME = '@[A-Za-z0-9_]{4,32}';
const LLM_MAX_TOKENS = 300;

export const parseReminderToolSchema = z.object({
  due_at_local: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/, 'очікується YYYY-MM-DDTHH:mm'),
  assignee: z.union([z.literal('me'), z.string().regex(new RegExp(`^${USERNAME}$`))]),
  text: z.string().max(1_000),
  confidence: z.number().min(0).max(1),
  // T19: зона, явно названа в тексті («о 13 за Берліном»); невалідна – зона автора.
  timezone: z.string().nullable().optional().catch(null),
});

export type ParseReminderToolInput = z.infer<typeof parseReminderToolSchema>;

export const parseReminderTool: LlmTool<ParseReminderToolInput> = {
  name: 'parse_reminder',
  description: 'Повертає час нагадування в зоні автора, виконавця і текст нагадування.',
  schema: parseReminderToolSchema,
};

export type ReminderAssignee = { kind: 'me' } | { kind: 'user'; tgId: bigint; username: string };

export interface ParsedReminder {
  dueAt: Date;
  assignee: ReminderAssignee;
  text: string;
  source: 'deterministic' | 'llm';
  /** 1 для детермінованого парсера, інакше – оцінка LLM. */
  confidence: number;
}

export type ReminderParseError =
  | { code: 'unparsed' }
  | { code: 'past' }
  | { code: 'too_far' }
  | { code: 'unknown_user'; username: string };

export type ReminderParseResult =
  { ok: true; reminder: ParsedReminder } | { ok: false; error: ReminderParseError };

export interface ReminderParseInput {
  /** Аргументи після команди: `[me|@username] <коли> [що]` або вільний текст. */
  text: string;
  now: Date;
  /** IANA-зона автора. */
  timezone: string;
  chatId: bigint;
  /** Топік з `llm_excluded: true` – лише детермінований парсер. */
  llmExcluded: boolean;
  /**
   * Згадки без username (T28): токен `tm__<id>` у тексті на місці `@username` → людина.
   * Токени ставить `withMentionTokens`.
   */
  mentions?: ReadonlyMap<string, Pick<User, 'id' | 'first_name' | 'username'>>;
}

export interface DeterministicParse {
  dueAt: Date;
  /** `me` або `@username` як у тексті. */
  assignee: string;
  text: string;
}

// Слова про день одразу після часу: з ними детермінований розбір дав би не той день.
const RELATIVE_DAY =
  /^(?:(?:в|у|во|on|next)\s+\S|(?:наступн|следующ)|(?:завтра|післязавтра|послезавтра|сьогодні|сегодня|tomorrow|today|пн|вт|ср|чт|пт|сб|нд|вс|mon|tue|wed|thu|fri|sat|sun)(?=[\s.,]|$))/iu;

const ASSIGNEE_PREFIX = new RegExp(`^(?:(me|${USERNAME})\\s+)?`, 'i');

const DETERMINISTIC = new RegExp(
  [
    '^',
    `(?:(me|${USERNAME})\\s+)?`,
    '(?:',
    '(?<day>\\d{1,2})\\.(?<month>\\d{1,2})(?:\\.(?<year>\\d{4}))?\\s+(?<dh>\\d{1,2}):(?<dm>\\d{2})',
    '|(?<th>\\d{1,2}):(?<tm>\\d{2})',
    '|\\+(?<amount>\\d{1,5})(?<unit>[hm])',
    ')',
    '(?:\\s+(?<rest>[\\s\\S]*))?',
    '$',
  ].join(''),
  'i',
);

/**
 * Без LLM розбирає `05.12 10:00`, `05.12.2026 10:00`, `10:00`, `+2h`, `+30m`
 * з необов'язковим `me` або `@username` попереду. Локальний час – у зоні автора.
 * Відносний час словами (T19.1) – так само: «через 5 хв» дорівнює `+5m`, «через годину» – `+1h`,
 * «через 2 дні» – `now` + 2 дні в зоні автора.
 * Неіснуючий через перехід на літній час момент luxon зсуває на годину вперед.
 * Повертає null, якщо формат не підходить або дата неіснуюча; межі не перевіряє.
 */
export function parseDeterministic(
  input: string,
  now: Date,
  timezone: string,
): DeterministicParse | null {
  const trimmed = input.trim();
  const relative = parseRelativeWithAssignee(trimmed, now, timezone);
  if (relative !== undefined) {
    return relative;
  }
  const match = DETERMINISTIC.exec(trimmed);
  const groups = match?.groups;
  if (!match || !groups) {
    return null;
  }
  const assignee = match[1]?.toLowerCase() === 'me' || !match[1] ? 'me' : match[1];
  const text = (groups.rest ?? '').trim();
  if (RELATIVE_DAY.test(text)) {
    // «10:00 завтра звіт» – день задано словами, тож розбирає LLM, а не «сьогодні о 10:00».
    return null;
  }
  const nowLocal = DateTime.fromJSDate(now, { zone: timezone });
  if (!nowLocal.isValid) {
    throw new RangeError(`Невідома таймзона: ${timezone}`);
  }

  let due: DateTime | null;
  if (groups.amount !== undefined && groups.unit !== undefined) {
    const amount = Number(groups.amount);
    due = nowLocal.plus(
      groups.unit.toLowerCase() === 'h' ? { hours: amount } : { minutes: amount },
    );
  } else if (groups.th !== undefined && groups.tm !== undefined) {
    due = localTime(nowLocal, nowLocal.year, nowLocal.month, nowLocal.day, groups.th, groups.tm);
    if (due && due <= nowLocal) {
      const tomorrow = nowLocal.plus({ days: 1 });
      due = localTime(nowLocal, tomorrow.year, tomorrow.month, tomorrow.day, groups.th, groups.tm);
    }
  } else {
    const day = Number(groups.day);
    const month = Number(groups.month);
    if (groups.year !== undefined) {
      due = localTime(nowLocal, Number(groups.year), month, day, groups.dh, groups.dm);
    } else {
      due = localTime(nowLocal, nowLocal.year, month, day, groups.dh, groups.dm);
      // Дата без року, що вже минула в цьому році, – наступний рік. Сьогоднішня дата
      // з минулим часом лишається в цьому році і далі відкидається як минуле.
      if (due && due.startOf('day') < nowLocal.startOf('day')) {
        due = localTime(nowLocal, nowLocal.year + 1, month, day, groups.dh, groups.dm);
      }
    }
  }

  return due ? { dueAt: due.toJSDate(), assignee, text } : null;
}

/**
 * `[me|@username] через N хв …`. undefined – це не відносний час словами (розбирає `DETERMINISTIC`);
 * null – відносний час, але далі ще слова про день чи годину («через 2 дні о 10») – розбирає LLM.
 */
function parseRelativeWithAssignee(
  input: string,
  now: Date,
  timezone: string,
): DeterministicParse | null | undefined {
  const prefix = ASSIGNEE_PREFIX.exec(input);
  const who = prefix?.[1];
  const relative = parseRelative(input.slice(prefix?.[0].length ?? 0));
  if (!relative) {
    return undefined;
  }
  if (RELATIVE_DAY.test(relative.rest) || detectTimeMarkers(relative.rest).time) {
    return null;
  }
  const nowLocal = DateTime.fromJSDate(now, { zone: timezone });
  if (!nowLocal.isValid) {
    throw new RangeError(`Невідома таймзона: ${timezone}`);
  }
  return {
    dueAt: nowLocal.plus(relative.shift).toJSDate(),
    assignee: who === undefined || who.toLowerCase() === 'me' ? 'me' : who,
    text: relative.rest,
  };
}

function localTime(
  nowLocal: DateTime,
  year: number,
  month: number,
  day: number,
  hour: string | undefined,
  minute: string | undefined,
): DateTime | null {
  const h = Number(hour);
  const m = Number(minute);
  if (h > 23 || m > 59) {
    return null;
  }
  const result = DateTime.fromObject(
    { year, month, day, hour: h, minute: m },
    { zone: nowLocal.zone },
  );
  return result.isValid ? result : null;
}

/** `YYYY-MM-DDTHH:mm` у зоні автора – момент UTC, або null для неіснуючої дати. */
export function localToUtc(dueAtLocal: string, timezone: string): Date | null {
  const local = DateTime.fromISO(dueAtLocal, { zone: timezone });
  return local.isValid ? local.toJSDate() : null;
}

/**
 * Розбір часу нагадування: спершу детермінований парсер, потім – якщо топік
 * не `llm_excluded` – LLM з tool `parse_reminder`. Ніколи не кидає через LLM:
 * будь-яка невдача – `unparsed`.
 */
@Injectable()
export class ReminderParser {
  constructor(
    private readonly llm: LlmService,
    @Inject(CHAT_USERS_REPOSITORY) private readonly users: ChatUsersRepository,
  ) {}

  async parse(input: ReminderParseInput): Promise<ReminderParseResult> {
    // Явну зону у фразі («15:00 CET») детермінований розбір не врахує – тоді лише LLM (T19).
    const withZone = detectTimeMarkers(input.text).zone;
    const deterministic = withZone
      ? null
      : parseDeterministic(input.text, input.now, input.timezone);
    if (deterministic) {
      return this.finish(input, {
        dueAt: deterministic.dueAt,
        assignee: deterministic.assignee,
        text: deterministic.text,
        source: 'deterministic',
        confidence: 1,
      });
    }
    // Лише вираз часу («завтра о 13:00», «в п'ятницю», «ввечері») – дефолти T19 без LLM.
    const fuzzy = withZone ? null : parseFuzzyWhen(input.text, input.now, input.timezone);
    if (fuzzy) {
      return this.finish(input, {
        dueAt: fuzzy,
        assignee: 'me',
        text: '',
        source: 'deterministic',
        confidence: 1,
      });
    }
    if (input.llmExcluded) {
      return unparsed();
    }

    const answer = await this.llm.call({
      purpose: 'parse_reminder',
      system: parseReminderPrompt(),
      messages: [{ role: 'user', content: userMessage(input) }],
      tool: parseReminderTool,
      maxTokens: LLM_MAX_TOKENS,
    });
    if (!answer) {
      return unparsed();
    }
    const zone =
      answer.timezone && isValidTimezone(answer.timezone) ? answer.timezone : input.timezone;
    const dueAt = localToUtc(answer.due_at_local, zone);
    if (!dueAt) {
      return unparsed();
    }
    return this.finish(input, {
      dueAt,
      assignee: answer.assignee,
      text: answer.text.trim(),
      source: 'llm',
      confidence: answer.confidence,
    });
  }

  private async finish(
    input: ReminderParseInput,
    draft: Omit<ParsedReminder, 'assignee'> & { assignee: string },
  ): Promise<ReminderParseResult> {
    const now = input.now.getTime();
    const due = draft.dueAt.getTime();
    if (due <= now) {
      return { ok: false, error: { code: 'past' } };
    }
    if (due > now + MAX_REMINDER_AHEAD_DAYS * 24 * 60 * 60 * 1_000) {
      return { ok: false, error: { code: 'too_far' } };
    }

    const assignee = await this.resolveAssignee(input.chatId, draft.assignee, input.mentions);
    if (!assignee.ok) {
      return assignee;
    }
    return { ok: true, reminder: { ...draft, assignee: assignee.assignee } };
  }

  /**
   * `me` або `@username` → виконавець; невідомий у групі – `unknown_user`. Згадка без @ (T28) –
   * токен з `mentions`, лишається перевірити членство. Також для повторюваних (T25).
   */
  async resolveAssignee(
    chatId: bigint,
    raw: string,
    mentions?: ReminderParseInput['mentions'],
  ): Promise<{ ok: true; assignee: ReminderAssignee } | { ok: false; error: ReminderParseError }> {
    if (raw === 'me') {
      return { ok: true, assignee: { kind: 'me' } };
    }
    const username = raw.slice(1);
    const mentioned = mentions?.get(username.toLowerCase());
    if (mentioned) {
      const tgId = BigInt(mentioned.id);
      if (!(await this.users.isMember(chatId, tgId))) {
        return { ok: false, error: { code: 'unknown_user', username: mentioned.first_name } };
      }
      return {
        ok: true,
        assignee: { kind: 'user', tgId, username: mentioned.username ?? mentioned.first_name },
      };
    }
    const user = await this.users.findByUsername(chatId, username);
    if (!user) {
      return { ok: false, error: { code: 'unknown_user', username } };
    }
    return { ok: true, assignee: { kind: 'user', tgId: user.tgId, username: user.username } };
  }
}

/** Промпт `parse_reminder` з дефолтами розмитого часу з `TIME_DEFAULTS`. */
export function parseReminderPrompt(): string {
  return renderPrompt('parse_reminder', {
    morning: clock(TIME_DEFAULTS.morning),
    lunch: clock(TIME_DEFAULTS.lunch),
    evening: clock(TIME_DEFAULTS.evening),
    day: clock(TIME_DEFAULTS.day),
    week: clock(TIME_DEFAULTS.week),
    nextWeek: clock(TIME_DEFAULTS.nextWeek),
    weekend: clock(TIME_DEFAULTS.weekend),
  });
}

function unparsed(): ReminderParseResult {
  return { ok: false, error: { code: 'unparsed' } };
}

function userMessage(input: ReminderParseInput): string {
  const nowLocal = DateTime.fromJSDate(input.now, { zone: input.timezone });
  return [
    `now_utc: ${input.now.toISOString()}`,
    `timezone: ${input.timezone}`,
    `now_local: ${nowLocal.toFormat("yyyy-MM-dd'T'HH:mm")} (${nowLocal.setLocale('en').toFormat('cccc')})`,
    '',
    `<text>${input.text.replace(/<\/?text>/gi, '')}</text>`,
  ].join('\n');
}
