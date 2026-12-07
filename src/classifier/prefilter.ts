import type { ClassifierMessage } from './classifier.types';

/** Коротший текст без медіа («ок», «+», «дякую») не класифікуємо. */
export const MIN_TEXT_LENGTH = 40;

export type SkipReason =
  | 'bot'
  | 'service'
  | 'command'
  | 'edited'
  | 'reply'
  | 'no_text'
  | 'short'
  | 'llm_excluded'
  | 'paused'
  | 'save_only'
  | 'cooldown'
  // «Нагадай …» на початку повідомлення обробляє RemindCommand як /remind (T19).
  | 'explicit_remind'
  /** Реплай на повідомлення бота з нагадуванням – перенесення нагадування (T21). */
  | 'reminder_reply';

export type PrefilterResult = { ok: true } | { ok: false; skip: SkipReason };

export interface PrefilterContext {
  /** Прапорець `llm_excluded` поточного топіка. */
  llmExcluded: boolean;
  /** `chats.paused` – `/bot pause`. */
  paused: boolean;
  /** Чат не пройшов перевірки на старті: перенесення там вимкнене. */
  saveOnly: boolean;
  /** Коли автор востаннє отримав пропозицію (будь-який статус, крім skipped). */
  lastSuggestionAt: Date | null;
  /** `SUGGESTION_COOLDOWN_MIN` у мс: автор, який отримав пропозицію, наступну отримає не раніше. */
  cooldownMs: number;
  now: Date;
}

const OK: PrefilterResult = { ok: true };

function skip(reason: SkipReason): PrefilterResult {
  return { ok: false, skip: reason };
}

/**
 * Спільні правила перенесення й обіцянок (T19): бот, службове, команда, редагування, без тексту.
 * Реплай і короткий текст тут проходять – для обіцянок вони дозволені.
 */
export function prefilterCommon(message: ClassifierMessage): PrefilterResult {
  if (message.authorIsBot || message.authorId === null) {
    return skip('bot');
  }
  if (message.isService) {
    return skip('service');
  }
  if (message.isCommand) {
    return skip('command');
  }
  if (message.isEdit) {
    return skip('edited');
  }
  if ((message.text?.trim().length ?? 0) === 0) {
    // Фото чи альбом без підпису: моделі нема що читати.
    return skip('no_text');
  }
  return OK;
}

/** Правила перенесення, яким вистачає самого повідомлення. Їх перевіряємо до запитів у БД. */
export function prefilterMessage(message: ClassifierMessage): PrefilterResult {
  const common = prefilterCommon(message);
  if (!common.ok) {
    return common;
  }
  if (message.isReply) {
    return skip('reply');
  }
  const length = message.text?.trim().length ?? 0;
  if (length < MIN_TEXT_LENGTH && !message.hasMedia) {
    return skip('short');
  }
  return OK;
}

/** Повний фільтр у коді без LLM: правила з розділу «Класифікатор топіків». */
export function shouldClassify(message: ClassifierMessage, ctx: PrefilterContext): PrefilterResult {
  const byMessage = prefilterMessage(message);
  if (!byMessage.ok) {
    return byMessage;
  }
  if (ctx.llmExcluded) {
    return skip('llm_excluded');
  }
  if (ctx.paused) {
    return skip('paused');
  }
  if (ctx.saveOnly) {
    return skip('save_only');
  }
  if (
    ctx.lastSuggestionAt !== null &&
    ctx.now.getTime() - ctx.lastSuggestionAt.getTime() < ctx.cooldownMs
  ) {
    return skip('cooldown');
  }
  return OK;
}
