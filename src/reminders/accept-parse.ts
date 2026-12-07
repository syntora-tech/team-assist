import type { ReminderParseResult } from './parser';

/** Відповідь LLM з меншою впевненістю вважаємо нерозібраною. */
export const REMIND_MIN_CONFIDENCE = 0.7;

/** Результат парсера з порогом впевненості для LLM. */
export function acceptParse(result: ReminderParseResult): ReminderParseResult {
  if (
    result.ok &&
    result.reminder.source === 'llm' &&
    result.reminder.confidence < REMIND_MIN_CONFIDENCE
  ) {
    return { ok: false, error: { code: 'unparsed' } };
  }
  return result;
}
