import type { Context } from 'grammy';
import type { Message } from 'grammy/types';

/** Відповідь на команду; якщо її вже видалили – просто повідомлення в той самий топік. */
export function replyTo(ctx: Context): { message_id: number; allow_sending_without_reply: true } {
  return { message_id: ctx.message?.message_id ?? 0, allow_sending_without_reply: true };
}

/** Параметри відповіді в той самий топік реплаєм на повідомлення команди. */
export function replyInThread(
  message: Pick<Message, 'message_id' | 'is_topic_message' | 'message_thread_id'>,
): {
  message_thread_id?: number;
  reply_parameters: { message_id: number; allow_sending_without_reply: true };
} {
  return {
    ...(message.is_topic_message === true && message.message_thread_id !== undefined
      ? { message_thread_id: message.message_thread_id }
      : {}),
    reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true },
  };
}

/**
 * Повідомлення, на яке явно відповіли. У топіку Telegram ставить reply_to_message на
 * службове створення топіка – це не відповідь.
 */
export function explicitReplyOf(message: Message): Message | null {
  const reply = message.reply_to_message;
  if (!reply) {
    return null;
  }
  const topicRoot =
    message.is_topic_message === true && reply.message_id === message.message_thread_id;
  if (reply.forum_topic_created !== undefined || topicRoot) {
    return null;
  }
  return reply;
}
