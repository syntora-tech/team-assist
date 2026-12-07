import type { InlineKeyboard } from 'grammy';
import type { InlineKeyboardButton } from 'grammy/types';
import { describe, expect, it } from 'vitest';

import { uk } from '../../../src/i18n/uk';
import {
  CALLBACK_DATA_MAX_BYTES,
  foreignRows,
  type KeyboardTopic,
  shortId,
  SUGGESTION_CALLBACK,
  suggestionKeyboard,
  topicsKeyboard,
} from '../../../src/move/suggestion-keyboard';

const ID = 'a1b2c3d4-0000-4000-8000-000000000000';
const SHORT = shortId(ID);
const TOPICS: KeyboardTopic[] = [
  { key: 'general', name: 'General', threadId: null },
  { key: 'sales', name: 'Продажі', threadId: 2 },
  { key: 'people', name: 'Люди й договори', threadId: 3 },
  { key: 'marketing', name: 'Маркетинг', threadId: 4 },
  { key: 'plans', name: 'Плани й звіти', threadId: 5 },
];
const SALES = TOPICS[1] as KeyboardTopic;

function dataOf(button: InlineKeyboardButton): string | undefined {
  return 'callback_data' in button ? button.callback_data : undefined;
}

function rows(keyboard: InlineKeyboard) {
  return keyboard.inline_keyboard.map((row) => row.map((button) => [button.text, dataOf(button)]));
}

function allData(keyboard: InlineKeyboard): string[] {
  return keyboard.inline_keyboard.flat().map((button) => String(dataOf(button)));
}

describe('клавіатура пропозиції', () => {
  it('id у кнопках – перші 8 символів uuid', () => {
    expect(SHORT).toBe('a1b2c3d4');
  });

  it('[Перенести в <топік>], [Інший топік ▾] [Залишити]', () => {
    expect(rows(suggestionKeyboard(SHORT, SALES))).toEqual([
      [['Перенести в Продажі', 'mv:a1b2c3d4:sales']],
      [
        [uk.suggestions.buttons.other, 'mvm:a1b2c3d4'],
        [uk.suggestions.buttons.dismiss, 'mvx:a1b2c3d4'],
      ],
    ]);
  });

  it('без запропонованого топіка – лише [Інший топік ▾] [Залишити]', () => {
    expect(allData(suggestionKeyboard(SHORT, null))).toEqual(['mvm:a1b2c3d4', 'mvx:a1b2c3d4']);
  });

  it('mvm: усі топіки, крім поточного (General), і [← Назад]', () => {
    expect(rows(topicsKeyboard(SHORT, TOPICS, null))).toEqual([
      [['Продажі', 'mv:a1b2c3d4:sales']],
      [['Люди й договори', 'mv:a1b2c3d4:people']],
      [['Маркетинг', 'mv:a1b2c3d4:marketing']],
      [['Плани й звіти', 'mv:a1b2c3d4:plans']],
      [[uk.suggestions.buttons.back, 'mvb:a1b2c3d4']],
    ]);
  });

  it('mvm з топіка Продажі: General є, Продажів немає', () => {
    const data = allData(topicsKeyboard(SHORT, TOPICS, 2));
    expect(data).toContain('mv:a1b2c3d4:general');
    expect(data).not.toContain('mv:a1b2c3d4:sales');
  });

  it('callback_data кожної кнопки ≤ 64 байт, навіть для найдовшого ключа', () => {
    const longKey = { key: 'k'.repeat(32), name: 'Довгий', threadId: 9 };
    const keyboards = [
      suggestionKeyboard(SHORT, SALES),
      suggestionKeyboard(SHORT, longKey),
      topicsKeyboard(SHORT, [...TOPICS, longKey], null),
    ];
    for (const data of keyboards.flatMap(allData)) {
      expect(Buffer.byteLength(data, 'utf8')).toBeLessThanOrEqual(CALLBACK_DATA_MAX_BYTES);
    }
  });

  it('чужі рядки (напр. [⏰ Нагадати]) зберігаються в обох видах знизу', () => {
    const remind = [{ text: '⏰ Нагадати', callback_data: 'rm:ok:x' }];
    const shown = suggestionKeyboard(SHORT, SALES, [remind]);
    const extra = foreignRows(shown);
    expect(extra).toEqual([remind]);

    const menu = topicsKeyboard(SHORT, TOPICS, null, extra);
    expect(menu.inline_keyboard.at(-1)).toEqual(remind);
    const back = suggestionKeyboard(SHORT, SALES, foreignRows(menu));
    expect(back.inline_keyboard).toEqual(shown.inline_keyboard);
  });

  it('SUGGESTION_CALLBACK: mvm, mvx, mvb; mv:<id>:<key> лишається T07', () => {
    expect('mvm:a1b2c3d4').toMatch(SUGGESTION_CALLBACK);
    expect('mvx:a1b2c3d4').toMatch(SUGGESTION_CALLBACK);
    expect('mvb:a1b2c3d4').toMatch(SUGGESTION_CALLBACK);
    expect('mv:a1b2c3d4:sales').not.toMatch(SUGGESTION_CALLBACK);
    expect('mvx:A1B2C3D4X').not.toMatch(SUGGESTION_CALLBACK);
  });
});
