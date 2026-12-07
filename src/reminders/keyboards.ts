import { InlineKeyboard } from 'grammy';
import type { InlineKeyboardButton } from 'grammy/types';

import { uk } from '../i18n/uk';
import { availableSnoozeVariants, type SnoozeVariant } from './snooze';

/**
 * [⏰ Нагадати] – для клавіатури пропозиції перенесення, коли в повідомленні є ще й обіцянка.
 * Натискання – те саме [Ок] (`rm:ok`): лише автор, лише з `proposed`.
 */
export function remindButton(reminderId: string): InlineKeyboardButton.CallbackButton {
  return { text: uk.autoReminders.buttons.remind, callback_data: `rm:ok:${reminderId}` };
}

/** [Так] [Ні] під пропозицією автодетекту – ті самі callback, що й у `/remind`. */
export function autoProposalKeyboard(reminderId: string): InlineKeyboard {
  return new InlineKeyboard()
    .text(uk.autoReminders.buttons.yes, `rm:ok:${reminderId}`)
    .text(uk.autoReminders.buttons.no, `rm:cancel:${reminderId}`);
}

const SNOOZE_LABELS: Record<SnoozeVariant, string> = {
  '15m': uk.reminders.delivery.buttons.snooze15m,
  '1h': uk.reminders.delivery.buttons.snooze1h,
  today: uk.reminders.delivery.buttons.today,
  tmrw: uk.reminders.delivery.buttons.tomorrow,
  mon: uk.reminders.delivery.buttons.monday,
};

/** Callback варіанта відкладання: `rm:sn:<варіант>:<id>` (≤ 64 байт). */
export function snoozeCallback(variant: SnoozeVariant, reminderId: string): string {
  return `rm:sn:${variant}:${reminderId}`;
}

/**
 * Ряди кнопок відкладання (T21): [+15 хв] [+1 год], потім [Сьогодні 18:00] [Завтра 10:00]
 * [Пн 10:00]. [Сьогодні 18:00] – лише до 18:00 у зоні виконавця на момент `now`.
 * `callback` задає дані кнопки – T22 підставляє свої.
 */
export function snoozeRows(
  now: Date,
  timezone: string,
  callback: (variant: SnoozeVariant) => string,
): InlineKeyboardButton.CallbackButton[][] {
  const button = (variant: SnoozeVariant): InlineKeyboardButton.CallbackButton => ({
    text: SNOOZE_LABELS[variant],
    callback_data: callback(variant),
  });
  const available = availableSnoozeVariants(now, timezone);
  const relative = available.filter((v) => v === '15m' || v === '1h').map(button);
  const clock = available.filter((v) => v !== '15m' && v !== '1h').map(button);
  return [relative, clock].filter((row) => row.length > 0);
}

/** [Скасувати серію] під доставленим входженням серії (T25): `rm:cs:<id>`. */
export function cancelSeriesCallback(reminderId: string): string {
  return `rm:cs:${reminderId}`;
}

/**
 * Клавіатура доставленого нагадування: [Готово] і варіанти відкладання; для входження активної
 * серії (T25) – ще [Скасувати серію].
 */
export function deliveryKeyboard(
  reminderId: string,
  now: Date,
  timezone: string,
  options: { series?: boolean } = {},
): InlineKeyboard {
  return InlineKeyboard.from([
    [{ text: uk.reminders.delivery.buttons.done, callback_data: `rm:done:${reminderId}` }],
    ...snoozeRows(now, timezone, (variant) => snoozeCallback(variant, reminderId)),
    ...(options.series
      ? [
          [
            {
              text: uk.reminders.series.buttons.cancel,
              callback_data: cancelSeriesCallback(reminderId),
            },
          ],
        ]
      : []),
  ]);
}
