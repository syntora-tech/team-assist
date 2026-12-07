import { DateTime } from 'luxon';

/** «пт, 5 груд., 10:00» у вказаній зоні. */
export function formatWhen(at: Date, timezone: string): string {
  return DateTime.fromJSDate(at, { zone: timezone }).setLocale('uk').toFormat('ccc, d MMM, HH:mm');
}

/** «26.11 10:00» у вказаній зоні – для пропозицій автодетекту. */
export function formatShort(at: Date, timezone: string): string {
  return DateTime.fromJSDate(at, { zone: timezone }).toFormat('dd.MM HH:mm');
}

/** `@username`, інакше ім'я, інакше id. */
export function mention(user: {
  tgId: bigint;
  username: string | null;
  displayName: string | null;
}): string {
  if (user.username) {
    return `@${user.username}`;
  }
  return user.displayName ?? String(user.tgId);
}

function internalChatId(chatId: bigint): string {
  const raw = String(chatId);
  return raw.startsWith('-100') ? raw.slice(4) : raw.replace(/^-/, '');
}

/** Посилання на повідомлення супергрупи: `https://t.me/c/<chat>/<thread>/<message>`. */
export function messageLink(chatId: bigint, threadId: bigint | null, messageId: bigint): string {
  const path = threadId === null ? `${messageId}` : `${threadId}/${messageId}`;
  return `https://t.me/c/${internalChatId(chatId)}/${path}`;
}

/** Посилання на топік форуму; General – топік 1. */
export function topicLink(chatId: bigint, threadId: bigint | null): string {
  return `https://t.me/c/${internalChatId(chatId)}/${threadId ?? 1n}`;
}

/**
 * Хто бере участь у домовленості T19.2, без повторів: автор, виконавець, другий учасник.
 * Для звичайного нагадування (`partner_id` null) – лише виконавець.
 */
export function participantIds(reminder: {
  creatorId: bigint;
  assigneeId: bigint | null;
  partnerId: bigint | null;
}): bigint[] {
  const assignee = reminder.assigneeId ?? reminder.creatorId;
  if (reminder.partnerId === null) {
    return [assignee];
  }
  return [...new Set([reminder.creatorId, assignee, reminder.partnerId])];
}
