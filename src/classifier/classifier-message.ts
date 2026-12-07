import type { Message } from 'grammy/types';

import { explicitReplyOf } from '../commands/reply';
import { hasMediaOf } from '../ingest/ingest.service';
import { threadIdOf } from '../telegram/thread';
import type { ClassifierMessage } from './classifier.types';

/** Telegram Message → ClassifierMessage. */
export function toClassifierMessage(message: Message, isEdit: boolean): ClassifierMessage {
  const text = message.text ?? message.caption ?? null;
  const hasMedia = hasMediaOf(message);
  const entities = message.entities ?? [];
  // Лише entity від Telegram: текст на кшталт «/home/…» – не команда.
  const reply = explicitReplyOf(message);
  const isCommand = entities.some((entity) => entity.type === 'bot_command' && entity.offset === 0);
  return {
    chatId: message.chat.id,
    threadId: threadIdOf(message),
    messageIds: [message.message_id],
    authorId: message.from?.id ?? null,
    // Анонімний адмін і пости каналу приходять від службових ботів Telegram.
    authorIsBot: message.from?.is_bot ?? true,
    isService: text === null && !hasMedia,
    isCommand,
    isEdit: isEdit || message.edit_date !== undefined,
    isReply: reply !== null,
    // Реплай на бота – не співрозмовник для синку.
    replyToAuthorId: reply?.from && !reply.from.is_bot ? reply.from.id : null,
    replyToMessageId: reply ? reply.message_id : null,
    replyToText: reply ? (reply.text ?? reply.caption ?? null) : null,
    replyToBotMessageId: reply?.from?.is_bot === true ? reply.message_id : null,
    text,
    hasMedia,
    mediaGroupId: message.media_group_id ?? null,
  };
}
