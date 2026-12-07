import { Injectable } from '@nestjs/common';
import type { Message, User } from 'grammy/types';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';

import { PrismaService } from '../db/prisma.service';
import { gateThreadOf, threadIdOf } from '../telegram/thread';

const MEDIA_FIELDS = [
  'photo',
  'video',
  'document',
  'audio',
  'voice',
  'video_note',
  'sticker',
  'animation',
  'contact',
  'location',
  'venue',
  'poll',
  'dice',
  'paid_media',
] as const satisfies readonly (keyof Message)[];

/**
 * Журнал повідомлень. Викликається лише після allowlist чатів і топіків, тож сюди
 * не доходить нічого з топіків поза config/topics.yaml.
 */
@Injectable()
export class IngestService {
  constructor(
    private readonly prisma: PrismaService,
    @InjectPinoLogger(IngestService.name) private readonly logger: PinoLogger,
  ) {}

  /** Нове повідомлення або редагування: upsert у `messages` і автора в `users`. */
  async ingest(message: Message): Promise<void> {
    const topicName = message.forum_topic_created?.name ?? message.forum_topic_edited?.name;
    if (topicName !== undefined) {
      await this.renameTopic(message, topicName);
      return;
    }

    const hasMedia = hasMediaOf(message);
    const text = message.text ?? message.caption ?? null;
    // Службові повідомлення (вступ у групу, закріплення тощо) у журнал не пишемо.
    if (text === null && !hasMedia) {
      return;
    }

    const chatId = BigInt(message.chat.id);
    const messageId = BigInt(message.message_id);
    const threadId = threadIdOf(message);
    const from = message.from;
    const content = { text, hasMedia, mediaGroupId: message.media_group_id ?? null };
    // T28: згадка без username (вибір зі списку учасників) – Telegram передає саму людину.
    const mentioned = textMentionsOf(message).filter((user) => user.id !== from?.id);

    await this.prisma.$transaction([
      ...(from
        ? [
            this.prisma.user.upsert({
              where: { tgId: BigInt(from.id) },
              create: {
                tgId: BigInt(from.id),
                username: from.username ?? null,
                displayName: displayName(from),
                firstName: from.first_name,
              },
              update: {
                username: from.username ?? null,
                displayName: displayName(from),
                firstName: from.first_name,
              },
            }),
          ]
        : []),
      ...mentioned.map((user) =>
        this.prisma.user.upsert({
          where: { tgId: BigInt(user.id) },
          create: {
            tgId: BigInt(user.id),
            username: user.username ?? null,
            displayName: displayName(user),
            firstName: user.first_name,
          },
          update: {
            username: user.username ?? null,
            displayName: displayName(user),
            firstName: user.first_name,
          },
        }),
      ),
      this.prisma.message.upsert({
        where: { chatId_messageId: { chatId, messageId } },
        create: {
          chatId,
          messageId,
          threadId: threadId === null ? null : BigInt(threadId),
          fromId: from ? BigInt(from.id) : null,
          sentAt: new Date(message.date * 1000),
          replyToMessageId: replyToOf(message),
          ...content,
        },
        update: content,
      }),
    ]);
    this.logger.debug(
      {
        chatId: message.chat.id,
        messageId: message.message_id,
        threadId,
        length: text?.length ?? 0,
      },
      message.edit_date === undefined ? 'message saved' : 'message edit saved',
    );
  }

  /** Назву пишемо лише для топіка, що вже є в `topics` (тобто в конфігу). Інакше – нічого. */
  private async renameTopic(message: Message, name: string): Promise<void> {
    const threadId = gateThreadOf(message);
    if (threadId === undefined) {
      return;
    }
    const { count } = await this.prisma.topic.updateMany({
      where: {
        chatId: BigInt(message.chat.id),
        threadId: threadId === null ? null : BigInt(threadId),
      },
      data: { name },
    });
    if (count > 0) {
      this.logger.info({ chatId: message.chat.id, threadId }, 'topic name updated');
    }
  }
}

/** Люди (не боти) зі згадок `text_mention` у тексті чи підписі, без повторів. */
export function textMentionsOf(message: Message): User[] {
  const entities = [...(message.entities ?? []), ...(message.caption_entities ?? [])];
  const users = new Map<number, User>();
  for (const entity of entities) {
    if (entity.type === 'text_mention' && !entity.user.is_bot) {
      users.set(entity.user.id, entity.user);
    }
  }
  return [...users.values()];
}

export function hasMediaOf(message: Message): boolean {
  return MEDIA_FIELDS.some((field) => message[field] !== undefined);
}

function displayName(user: { first_name: string; last_name?: string }): string {
  return [user.first_name, user.last_name].filter(Boolean).join(' ');
}

/**
 * Справжня відповідь на повідомлення. У топіках Telegram ставить reply_to_message на службове
 * створення топіка в кожному повідомленні – це не відповідь.
 */
export function replyToOf(message: Message): bigint | null {
  const reply = message.reply_to_message;
  if (!reply) {
    return null;
  }
  const topicRoot =
    message.is_topic_message === true && reply.message_id === message.message_thread_id;
  if (reply.forum_topic_created !== undefined || topicRoot) {
    return null;
  }
  return BigInt(reply.message_id);
}
