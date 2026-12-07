import type { Message, Update } from 'grammy/types';

type ThreadFields = Pick<
  Message,
  | 'is_topic_message'
  | 'message_thread_id'
  | 'forum_topic_created'
  | 'forum_topic_edited'
  | 'forum_topic_closed'
  | 'forum_topic_reopened'
>;

/** thread_id для журналу `messages`: null, якщо `is_topic_message` false (General). */
export function threadIdOf(
  message: Pick<Message, 'is_topic_message' | 'message_thread_id'>,
): number | null {
  return message.is_topic_message === true ? (message.message_thread_id ?? null) : null;
}

/**
 * Топік повідомлення для allowlist. Обережніше за threadIdOf: службові події топіка
 * з message_thread_id відносяться до цього топіка, навіть без is_topic_message.
 * undefined – топік визначити не вдалося, таке оновлення треба відкинути.
 */
export function gateThreadOf(message: ThreadFields): number | null | undefined {
  if (message.is_topic_message === true) {
    return message.message_thread_id;
  }
  const topicEvent =
    message.forum_topic_created ??
    message.forum_topic_edited ??
    message.forum_topic_closed ??
    message.forum_topic_reopened;
  if (topicEvent !== undefined && message.message_thread_id !== undefined) {
    return message.message_thread_id;
  }
  return null;
}

/**
 * Топік, до якого належить оновлення. null – General або подія рівня чату (my_chat_member).
 * undefined – невідомо, оновлення треба відкинути.
 */
export function updateThreadOf(update: Update): number | null | undefined {
  const message = update.message ?? update.edited_message;
  if (message) {
    return gateThreadOf(message);
  }
  if (update.callback_query) {
    const source = update.callback_query.message;
    // date 0 – недоступне (старе) повідомлення: топік невідомий.
    if (!source || source.date === 0) {
      return undefined;
    }
    return gateThreadOf(source);
  }
  if (update.my_chat_member) {
    return null;
  }
  return undefined;
}
