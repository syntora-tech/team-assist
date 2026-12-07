import type { Server } from 'node:http';

import type { INestApplication } from '@nestjs/common';
import type { MiddlewareFn } from 'grammy';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { TopicsLoader } from '../../src/config/topics.loader';
import { PrismaService } from '../../src/db/prisma.service';
import { uk } from '../../src/i18n/uk';
import { BotService } from '../../src/telegram/bot.service';
import { PollingMonitor } from '../../src/telegram/polling-monitor';
import { TopicGate } from '../../src/telegram/middlewares/topic-gate';
import { createTestApp } from '../helpers/app';
import {
  AUTHOR,
  BOT_USER,
  type FakeTelegram,
  groupMessage,
  supergroup,
  topicCreated,
  topicEdited,
} from '../helpers/fake-telegram';

// Окремий чат, щоб не заважати паралельним тестам синхронізації топіків.
// Як у тестовій групі: general – null, sales – 2, people – 3; thread 6 («Конфіденційно») – поза конфігом.
const GROUP = -1003333333333;
const UNKNOWN_THREAD = 6;
const FOREIGN_GROUP = -1009999999999;
const TOPICS_YAML = `
topics:
  - key: general
    name: General
    description: Загальні розмови
    is_general: true
  - key: sales
    name: Продажі
    description: Ліди й клієнти
  - key: people
    name: Люди й договори
    description: Найм і договори
chats:
  - chat_id: ${GROUP}
    title: Тест ingest
    threads:
      general: null
      sales: 2
      people: 3
`;
const SECRET_AUTHOR = { id: 7666, is_bot: false, first_name: 'Клієнт', username: 'secret_client' };

describe('Telegram-шар: allowlist і збереження повідомлень', () => {
  let app: INestApplication;
  let telegram: FakeTelegram;
  let prisma: PrismaService;
  // Замінник усього, що йде після ingest (класифікатор → LlmService, команди).
  const downstream = vi.fn<MiddlewareFn>();

  async function cleanup(): Promise<void> {
    await prisma.message.deleteMany({
      where: { chatId: { in: [BigInt(GROUP), BigInt(FOREIGN_GROUP)] } },
    });
    await prisma.user.deleteMany({
      where: { tgId: { in: [BigInt(AUTHOR.id), BigInt(SECRET_AUTHOR.id)] } },
    });
  }

  beforeAll(async () => {
    ({ app, telegram } = await createTestApp({
      ALLOWED_CHAT_IDS: String(GROUP),
      ADMIN_TG_IDS: '9001',
    }));
    app.get(BotService).routes.use(async (ctx, next) => {
      await downstream(ctx, next);
      await next();
    });
    await app.init();
    prisma = app.get(PrismaService);
    await app.get(TopicsLoader).load(TOPICS_YAML);
    await telegram.waitForPolling();
  });

  afterAll(async () => {
    await cleanup();
    await prisma.topic.deleteMany({ where: { chatId: BigInt(GROUP) } });
    await prisma.chat.deleteMany({ where: { id: BigInt(GROUP) } });
    await app.close();
  });

  beforeEach(async () => {
    await cleanup();
    downstream.mockClear();
    telegram.calls.length = 0;
  });

  it('повідомлення в топіку і в General зберігаються з правильним thread_id', async () => {
    const inTopic = groupMessage({ chatId: GROUP, threadId: 2, text: 'лід від агенції' });
    const inGeneral = groupMessage({ chatId: GROUP, text: 'всім привіт' });
    telegram.push({ message: inTopic }, { message: inGeneral });
    await telegram.drain();

    const rows = await prisma.message.findMany({
      where: { chatId: BigInt(GROUP) },
      orderBy: { messageId: 'asc' },
      select: {
        messageId: true,
        threadId: true,
        text: true,
        fromId: true,
        replyToMessageId: true,
        source: true,
      },
    });
    expect(rows).toEqual([
      {
        messageId: BigInt(inTopic.message_id),
        threadId: 2n,
        text: 'лід від агенції',
        fromId: BigInt(AUTHOR.id),
        // Неявний reply на створення топіка – не справжня відповідь.
        replyToMessageId: null,
        source: 'live',
      },
      {
        messageId: BigInt(inGeneral.message_id),
        threadId: null,
        text: 'всім привіт',
        fromId: BigInt(AUTHOR.id),
        replyToMessageId: null,
        source: 'live',
      },
    ]);
    const user = await prisma.user.findUnique({ where: { tgId: BigInt(AUTHOR.id) } });
    expect(user).toMatchObject({ username: 'ivan', displayName: 'Іван', firstName: 'Іван' });
    expect(downstream).toHaveBeenCalledTimes(2);
  });

  it('зберігає справжній reply, медіа з підписом і редагування', async () => {
    const original = groupMessage({ chatId: GROUP, threadId: 3, text: 'договір' });
    const reply = groupMessage({
      chatId: GROUP,
      threadId: 3,
      text: null,
      extra: {
        caption: 'скан',
        photo: [{ file_id: 'f', file_unique_id: 'u', width: 1, height: 1 }],
        media_group_id: 'mg1',
        reply_to_message: original as never,
      },
    });
    telegram.push({ message: original }, { message: reply });
    telegram.push({
      edited_message: { ...original, text: 'договір v2', edit_date: original.date + 5 },
    });
    await telegram.drain();

    const saved = await prisma.message.findUniqueOrThrow({
      where: { chatId_messageId: { chatId: BigInt(GROUP), messageId: BigInt(reply.message_id) } },
    });
    expect(saved).toMatchObject({
      threadId: 3n,
      text: 'скан',
      hasMedia: true,
      mediaGroupId: 'mg1',
      replyToMessageId: BigInt(original.message_id),
    });
    const edited = await prisma.message.findUniqueOrThrow({
      where: {
        chatId_messageId: { chatId: BigInt(GROUP), messageId: BigInt(original.message_id) },
      },
    });
    expect(edited.text).toBe('договір v2');
    expect(await prisma.message.count({ where: { chatId: BigInt(GROUP) } })).toBe(2);
  });

  it('оновлення з чужого чату не зберігаються, бот виходить з групи', async () => {
    telegram.push(
      { message: groupMessage({ chatId: FOREIGN_GROUP, text: 'чужа група' }) },
      {
        my_chat_member: {
          chat: supergroup(FOREIGN_GROUP),
          from: AUTHOR,
          date: 1,
          old_chat_member: { status: 'left', user: BOT_USER },
          new_chat_member: { status: 'member', user: BOT_USER },
        },
      },
    );
    await telegram.drain();

    expect(await prisma.message.count({ where: { chatId: BigInt(FOREIGN_GROUP) } })).toBe(0);
    expect(await prisma.user.count({ where: { tgId: BigInt(AUTHOR.id) } })).toBe(0);
    expect(telegram.callsOf('leaveChat').map((call) => call.payload.chat_id)).toEqual([
      FOREIGN_GROUP,
      FOREIGN_GROUP,
    ]);
    expect(downstream).not.toHaveBeenCalled();
  });

  it('у приваті бот відповідає однією фразою і нічого не зберігає', async () => {
    telegram.push({
      message: {
        message_id: 1,
        date: 1,
        chat: { id: AUTHOR.id, type: 'private', first_name: 'Іван' },
        from: AUTHOR,
        text: '/start',
      },
    });
    await telegram.drain();

    expect(telegram.callsOf('sendMessage').map((call) => call.payload)).toEqual([
      expect.objectContaining({ chat_id: AUTHOR.id, text: uk.privateOnly }),
    ]);
    expect(await prisma.user.count({ where: { tgId: BigInt(AUTHOR.id) } })).toBe(0);
    expect(downstream).not.toHaveBeenCalled();
  });

  it('оновлення з топіка поза конфігом відкидаються до ingest', async () => {
    const gate = app.get(TopicGate);
    const ignoredBefore = gate.ignoredCount;
    const topicsBefore = await prisma.topic.findMany({
      where: { chatId: BigInt(GROUP) },
      orderBy: { key: 'asc' },
    });
    const secret = groupMessage({
      chatId: GROUP,
      threadId: UNKNOWN_THREAD,
      text: 'NDA: рейт $80',
      from: SECRET_AUTHOR,
    });

    telegram.push(
      { message: topicCreated(GROUP, UNKNOWN_THREAD, 'NOVAX') },
      { message: topicEdited(GROUP, UNKNOWN_THREAD, 'NOVAX – договір') },
      { message: secret },
      {
        message: groupMessage({
          chatId: GROUP,
          threadId: UNKNOWN_THREAD,
          text: '/move sales',
          from: SECRET_AUTHOR,
        }),
      },
      { edited_message: { ...secret, text: 'NDA: рейт $90', edit_date: secret.date + 1 } },
      {
        callback_query: {
          id: 'cb1',
          from: SECRET_AUTHOR,
          chat_instance: 'ci',
          data: 'mv:abc:sales',
          message: secret,
        },
      },
    );
    await telegram.drain();

    expect(await prisma.message.count({ where: { chatId: BigInt(GROUP) } })).toBe(0);
    expect(await prisma.user.count({ where: { tgId: BigInt(SECRET_AUTHOR.id) } })).toBe(0);
    const topicsAfter = await prisma.topic.findMany({
      where: { chatId: BigInt(GROUP) },
      orderBy: { key: 'asc' },
    });
    expect(topicsAfter).toEqual(topicsBefore);
    expect(
      JSON.stringify(topicsAfter, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v)),
    ).not.toContain('NOVAX');
    expect(downstream).not.toHaveBeenCalled();
    // Ні відповіді, ні answerCallbackQuery – бот там мовчить.
    expect(telegram.calls.filter((call) => call.method !== 'getUpdates')).toEqual([]);
    expect(gate.ignoredCount - ignoredBefore).toBe(6);
  });

  it('forum_topic_created і forum_topic_edited оновлюють назву лише топіка з конфігу', async () => {
    telegram.push({ message: topicCreated(GROUP, 2, 'Продажі 2026') });
    await telegram.drain();
    expect(
      (await prisma.topic.findFirstOrThrow({ where: { chatId: BigInt(GROUP), key: 'sales' } }))
        .name,
    ).toBe('Продажі 2026');

    telegram.push({ message: topicEdited(GROUP, 2, 'Продажі') });
    await telegram.drain();
    expect(
      (await prisma.topic.findFirstOrThrow({ where: { chatId: BigInt(GROUP), key: 'sales' } }))
        .name,
    ).toBe('Продажі');
    // Службові повідомлення не потрапляють у журнал.
    expect(await prisma.message.count({ where: { chatId: BigInt(GROUP) } })).toBe(0);
  });

  it('/health показує час останнього getUpdates і віддає 503 після 2 хв тиші', async () => {
    const ok = await request(app.getHttpServer() as Server).get('/health');
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ status: 'ok', db: 'up', polling: 'ok' });
    expect(
      Date.now() - Date.parse((ok.body as { last_poll_at: string }).last_poll_at),
    ).toBeLessThan(60_000);

    const monitor = app.get(PollingMonitor);
    const realNow = monitor.now;
    monitor.now = () => realNow() + 2 * 60_000 + 1_000;
    try {
      const stale = await request(app.getHttpServer() as Server).get('/health');
      expect(stale.status).toBe(503);
      expect(stale.body).toMatchObject({ status: 'error', db: 'up', polling: 'stale' });
    } finally {
      monitor.now = realNow;
    }
  });
});
