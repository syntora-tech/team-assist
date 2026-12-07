import { InlineKeyboard } from 'grammy';
import type { InlineKeyboardButton, InlineKeyboardMarkup } from 'grammy/types';

import { uk } from '../i18n/uk';

/** Ліміт Bot API на `callback_data`. */
export const CALLBACK_DATA_MAX_BYTES = 64;

/** `<id>` у кнопках – перші 8 символів uuid пропозиції (docs/architecture.md, "Callback data"). */
export const SHORT_ID_LENGTH = 8;

/** Кнопки, які обробляє SuggestionService. `mv:<id>:<key>` – див. MOVE_CALLBACK. */
export const SUGGESTION_CALLBACK = /^(mvm|mvx|mvb):([0-9a-f]{8})$/;

export type SuggestionAction = 'mvm' | 'mvx' | 'mvb';

/**
 * Кнопка перенесення `mv:<id>:<key>`, її обробляє MoveService (T07). Ключ приймаємо будь-який:
 * чи є такий топік у конфігу, перевіряє MoveService.
 */
export const MOVE_CALLBACK = /^mv:([0-9a-f]{8}):([A-Za-z0-9_-]{1,40})$/;

export interface KeyboardTopic {
  key: string;
  name: string;
  /** null – General. */
  threadId: number | null;
}

/** Чужі кнопки в клавіатурі пропозиції (напр. [⏰ Нагадати] з T13) – переносяться між видами. */
export type ExtraRows = readonly (readonly InlineKeyboardButton[])[];

/** Рядки поточної клавіатури без кнопок пропозиції (`mv*`), щоб зберегти їх на mvm і «Назад». */
export function foreignRows(markup: InlineKeyboardMarkup | undefined): InlineKeyboardButton[][] {
  return (markup?.inline_keyboard ?? [])
    .map((row) =>
      row.filter((button) => !('callback_data' in button && button.callback_data.startsWith('mv'))),
    )
    .filter((row) => row.length > 0);
}

export function shortId(suggestionId: string): string {
  return suggestionId.slice(0, SHORT_ID_LENGTH).toLowerCase();
}

export const callbackData = {
  move: (id: string, key: string): string => `mv:${id}:${key}`,
  menu: (id: string): string => `mvm:${id}`,
  dismiss: (id: string): string => `mvx:${id}`,
  back: (id: string): string => `mvb:${id}`,
};

/**
 * Пропозиція: [Перенести в <топік>], [Інший топік ▾] [Залишити], далі `extraRows`.
 * Без запропонованого топіка (його прибрали з конфігу) – лише другий рядок.
 */
export function suggestionKeyboard(
  id: string,
  predicted: KeyboardTopic | null,
  extraRows: ExtraRows = [],
): InlineKeyboard {
  const keyboard = new InlineKeyboard();
  if (predicted) {
    keyboard.text(
      uk.suggestions.buttons.move(predicted.name),
      callbackData.move(id, predicted.key),
    );
    keyboard.row();
  }
  keyboard
    .text(uk.suggestions.buttons.other, callbackData.menu(id))
    .text(uk.suggestions.buttons.dismiss, callbackData.dismiss(id));
  return withRows(keyboard, extraRows);
}

/** `mvm`: усі топіки з конфігу, крім поточного, по одному в рядку, [← Назад], далі `extraRows`. */
export function topicsKeyboard(
  id: string,
  topics: readonly KeyboardTopic[],
  currentThreadId: number | null,
  extraRows: ExtraRows = [],
): InlineKeyboard {
  const keyboard = new InlineKeyboard();
  for (const topic of topics) {
    if (topic.threadId === currentThreadId) {
      continue;
    }
    keyboard.text(topic.name, callbackData.move(id, topic.key)).row();
  }
  return withRows(keyboard.text(uk.suggestions.buttons.back, callbackData.back(id)), extraRows);
}

/**
 * `/move` (T08): усі топіки з конфігу, крім поточного, по одному в рядку, і [Скасувати] (`mvx`).
 * Запропонованого топіка немає, тож і [← Назад] не потрібна.
 */
export function manualKeyboard(
  id: string,
  topics: readonly KeyboardTopic[],
  currentThreadId: number | null,
): InlineKeyboard {
  const keyboard = new InlineKeyboard();
  for (const topic of topics) {
    if (topic.threadId === currentThreadId) {
      continue;
    }
    keyboard.text(topic.name, callbackData.move(id, topic.key)).row();
  }
  return keyboard.text(uk.move.cancel, callbackData.dismiss(id));
}

/** Чужі рядки – знизу, окремими рядками. */
function withRows(keyboard: InlineKeyboard, rows: ExtraRows): InlineKeyboard {
  for (const row of rows) {
    keyboard.row(...row);
  }
  return keyboard;
}
