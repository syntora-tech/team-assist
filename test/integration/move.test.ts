import type { INestApplication } from '@nestjs/common';
import type { User } from 'grammy/types';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { TopicsLoader } from '../../src/config/topics.loader';
import { PrismaService } from '../../src/db/prisma.service';
import type { MoveSuggestion } from '../../src/generated/prisma/client';
import { uk } from '../../src/i18n/uk';
import { MOVE_MAX_AGE_MS, MoveService } from '../../src/move/move.service';
import { shortId } from '../../src/move/suggestion-keyboard';
import { createTestApp } from '../helpers/app';
import { FakeApiError, type FakeTelegram, supergroup } from '../helpers/fake-telegram';

// Кожен блок – у своєму чаті: throttler пропускає лише 20 повідомлень на хвилину в одну групу.
const GROUPS = [
  -1007070707001, -1007070707002, -1007070707003, -1007070707004, -1007070707005, -1007070707006,
  -1007070707007,
] as const;
let GROUP: number = GROUPS[0];
const CHAT_IDS = GROUPS.map((id) => BigInt(id));
const SALES = 2;
const PEOPLE = 3;
/** Проєктний топік клієнта – поза конфігом. */
const PROJECT_THREAD = 6;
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
  - key: marketing
    name: Маркетинг
    description: Пости й кампанії
  - key: plans
    name: Плани й звіти
    description: Плани
chats:
${GROUPS.map(
  (id) => `  - chat_id: ${id}
    title: Тест перенесення
    threads:
      general: null
      sales: ${SALES}
      people: ${PEOPLE}
      marketing: 4
      plans: 5`,
).join('\n')}
`;
const AUTHOR: User = { id: 7701, is_bot: false, first_name: 'Марта', username: 't07_marta' };
const ADMIN: User = { id: 7702, is_bot: false, first_name: 'Адмін', username: 't07_admin' };
const STRANGER: User = { id: 7703, is_bot: false, first_name: 'Гість', username: 't07_guest' };
const USERS = [AUTHOR, ADMIN, STRANGER].map((user) => BigInt(user.id));

describe('перенесення повідомлень (T07)', () => {
  let app: INestApplication;
  let telegram: FakeTelegram;
  let prisma: PrismaService;
  let nextCallbackId = 1;
  let nextMessageId = 600_000;
  let nextForwardedId = 800_000;
  let nextBotMessageId = 950_000;

  async function cleanup(): Promise<void> {
    await prisma.reminder.deleteMany({ where: { chatId: { in: CHAT_IDS } } });
    await prisma.moveSuggestion.deleteMany({ where: { chatId: { in: CHAT_IDS } } });
    await prisma.message.deleteMany({ where: { chatId: { in: CHAT_IDS } } });
    await prisma.user.deleteMany({ where: { tgId: { in: USERS } } });
  }

  async function topicId(key: string): Promise<number> {
    const topic = await prisma.topic.findFirstOrThrow({ where: { chatId: BigInt(GROUP), key } });
    return topic.id;
  }

  interface Shown {
    suggestion: MoveSuggestion;
    botMessageId: number;
    originals: number[];
  }

  /**
   * Повідомлення автора (у журналі `messages`) і показана пропозиція «це в Продажі».
   * `count` > 1 – альбом.
   */
  async function shown({
    count = 1,
    threadId = null,
    sentAt = new Date(),
  }: { count?: number; threadId?: number | null; sentAt?: Date } = {}): Promise<Shown> {
    const originals = Array.from({ length: count }, () => nextMessageId++);
    await prisma.message.createMany({
      data: originals.map((messageId, index) => ({
        chatId: BigInt(GROUP),
        messageId: BigInt(messageId),
        threadId: threadId === null ? null : BigInt(threadId),
        fromId: BigInt(AUTHOR.id),
        sentAt,
        text: index === 0 ? 'Лід від Northbound, рейт 45 $/год' : null,
        hasMedia: count > 1,
        mediaGroupId: count > 1 ? 'album-1' : null,
      })),
    });
    const botMessageId = nextBotMessageId++;
    const suggestion = await prisma.moveSuggestion.create({
      data: {
        chatId: BigInt(GROUP),
        sourceThreadId: threadId === null ? null : BigInt(threadId),
        messageIds: originals.map(BigInt),
        authorId: BigInt(AUTHOR.id),
        predictedTopicId: await topicId('sales'),
        confidence: 0.9,
        status: 'pending',
        botMessageId: BigInt(botMessageId),
        expiresAt: new Date(Date.now() + 30 * 60_000),
      },
    });
    return { suggestion, botMessageId, originals };
  }

  async function reload(id: string): Promise<MoveSuggestion> {
    return prisma.moveSuggestion.findUniqueOrThrow({ where: { id } });
  }

  async function press(data: string, botMessageId: number, from: User): Promise<void> {
    telegram.push({
      callback_query: {
        id: String(nextCallbackId++),
        from,
        chat_instance: '1',
        data,
        message: {
          message_id: botMessageId,
          date: Math.floor(Date.now() / 1000),
          chat: supergroup(GROUP),
          text: uk.suggestions.text('Продажі'),
        },
      },
    });
    await telegram.drain();
  }

  function moveData(suggestion: MoveSuggestion, key = 'sales'): string {
    return `mv:${shortId(suggestion.id)}:${key}`;
  }

  function lastToast(): unknown {
    return telegram.callsOf('answerCallbackQuery').at(-1)?.payload.text;
  }

  function forwardOk(): void {
    telegram.on('forwardMessages', (p) =>
      (p.message_ids as number[]).map(() => ({ message_id: nextForwardedId++ })),
    );
  }

  beforeAll(async () => {
    ({ app, telegram } = await createTestApp({ ALLOWED_CHAT_IDS: GROUPS.join(',') }));
    await app.init();
    prisma = app.get(PrismaService);
    await app.get(TopicsLoader).load(TOPICS_YAML);
    // Throttler тримає 1 с між запитами в одну групу, а перевірки на старті йдуть по черзі.
    await telegram.waitForPolling(20_000);
    telegram.on('getChatMember', (p) => ({
      status: p.user_id === ADMIN.id ? 'administrator' : 'member',
      user: { id: p.user_id, is_bot: false, first_name: 'x' },
    }));
  }, 30_000);

  beforeEach(async () => {
    await cleanup();
    telegram.calls.length = 0;
    forwardOk();
    telegram.on('deleteMessages', () => true);
    telegram.on('deleteMessage', () => true);
    telegram.on('editMessageText', () => true);
  });

  afterAll(async () => {
    await cleanup();
    await app.close();
  });

  describe('успіх', () => {
    beforeAll(() => {
      GROUP = GROUPS[0];
    });

    it('forward → delete (оригінал + бот) → нотатка → moved, тост', async () => {
      const { suggestion, botMessageId, originals } = await shown();

      await press(moveData(suggestion), botMessageId, AUTHOR);

      const [forward] = telegram.callsOf('forwardMessages');
      expect(forward?.payload).toMatchObject({
        chat_id: GROUP,
        from_chat_id: GROUP,
        message_ids: originals,
        message_thread_id: SALES,
      });
      const forwardedId = nextForwardedId - 1;
      expect(telegram.callsOf('deleteMessages')).toMatchObject([
        { payload: { chat_id: GROUP, message_ids: [...originals, botMessageId] } },
      ]);
      expect(telegram.callsOf('sendMessage').at(-1)?.payload).toMatchObject({
        chat_id: GROUP,
        message_thread_id: SALES,
        text: '↪️ перенесено з General',
        reply_parameters: { message_id: forwardedId },
      });
      expect(lastToast()).toBe('Перенесено в Продажі');
      expect(await reload(suggestion.id)).toMatchObject({
        status: 'moved',
        actedBy: BigInt(AUTHOR.id),
        targetTopicId: await topicId('sales'),
        error: null,
      });
      // Порядок: спершу пересилання, лише потім видалення.
      const methods = telegram.calls.map((call) => call.method);
      expect(methods.indexOf('forwardMessages')).toBeLessThan(methods.indexOf('deleteMessages'));
    });

    it('у messages – переслана копія в новому топіку, оригінал з deleted_at', async () => {
      const { suggestion, botMessageId, originals } = await shown();

      await press(moveData(suggestion), botMessageId, AUTHOR);

      const original = await prisma.message.findUniqueOrThrow({
        where: {
          chatId_messageId: { chatId: BigInt(GROUP), messageId: BigInt(originals[0] ?? 0) },
        },
      });
      expect(original.deletedAt).not.toBeNull();
      const copy = await prisma.message.findUniqueOrThrow({
        where: {
          chatId_messageId: { chatId: BigInt(GROUP), messageId: BigInt(nextForwardedId - 1) },
        },
      });
      expect(copy).toMatchObject({
        threadId: BigInt(SALES),
        fromId: BigInt(AUTHOR.id),
        text: 'Лід від Northbound, рейт 45 $/год',
        deletedAt: null,
      });
    });

    it('адмін теж може перенести', async () => {
      const { suggestion, botMessageId } = await shown();

      await press(moveData(suggestion), botMessageId, ADMIN);

      expect(await reload(suggestion.id)).toMatchObject({
        status: 'moved',
        actedBy: BigInt(ADMIN.id),
      });
    });
  });

  describe('успіх: інший топік, відповіді, нагадування', () => {
    beforeAll(() => {
      GROUP = GROUPS[1];
    });

    it('інший топік зі списку (mv:<id>:people) з топіка Продажі', async () => {
      const { suggestion, botMessageId } = await shown({ threadId: SALES });

      await press(moveData(suggestion, 'people'), botMessageId, AUTHOR);

      expect(telegram.callsOf('forwardMessages')[0]?.payload).toMatchObject({
        message_thread_id: PEOPLE,
      });
      expect(telegram.callsOf('sendMessage').at(-1)?.payload).toMatchObject({
        text: '↪️ перенесено з Продажі',
      });
      expect(lastToast()).toBe('Перенесено в Люди й договори');
    });

    it('на повідомлення вже відповіли → тост попереджає', async () => {
      const { suggestion, botMessageId, originals } = await shown();
      await prisma.message.create({
        data: {
          chatId: BigInt(GROUP),
          messageId: BigInt(nextMessageId++),
          fromId: BigInt(ADMIN.id),
          sentAt: new Date(),
          text: 'беру',
          replyToMessageId: BigInt(originals[0] ?? 0),
        },
      });

      await press(moveData(suggestion), botMessageId, AUTHOR);

      expect(lastToast()).toBe('Перенесено в Продажі – відповіді залишаються тут');
    });

    it('відкрите нагадування переходить на переслане повідомлення в цільовому топіку', async () => {
      const { suggestion, botMessageId, originals } = await shown();
      const reminder = await prisma.reminder.create({
        data: {
          chatId: BigInt(GROUP),
          threadId: null,
          sourceMessageId: BigInt(originals[0] ?? 0),
          creatorId: BigInt(AUTHOR.id),
          text: 'надіслати КП',
          dueAt: new Date(Date.now() + 86_400_000),
          status: 'scheduled',
          origin: 'command',
        },
      });

      await press(moveData(suggestion), botMessageId, AUTHOR);

      expect(await prisma.reminder.findUniqueOrThrow({ where: { id: reminder.id } })).toMatchObject(
        { threadId: BigInt(SALES), sourceMessageId: BigInt(nextForwardedId - 1) },
      );
    });
  });

  describe('General і альбом', () => {
    beforeAll(() => {
      GROUP = GROUPS[2];
    });

    it('перенесення в General – без message_thread_id', async () => {
      const { suggestion, botMessageId } = await shown({ threadId: SALES });

      await press(moveData(suggestion, 'general'), botMessageId, AUTHOR);

      const [forward] = telegram.callsOf('forwardMessages');
      expect(forward?.payload).not.toHaveProperty('message_thread_id');
      const note = telegram.callsOf('sendMessage').at(-1)?.payload;
      expect(note).toMatchObject({ text: '↪️ перенесено з Продажі' });
      expect(note).not.toHaveProperty('message_thread_id');
      expect(lastToast()).toBe('Перенесено в General');
      const copy = await prisma.message.findUniqueOrThrow({
        where: {
          chatId_messageId: { chatId: BigInt(GROUP), messageId: BigInt(nextForwardedId - 1) },
        },
      });
      expect(copy.threadId).toBeNull();
    });

    it('альбом із 3 фото: один forwardMessages і один deleteMessages на всі id', async () => {
      const { suggestion, botMessageId, originals } = await shown({ count: 3 });

      await press(moveData(suggestion), botMessageId, AUTHOR);

      const forwards = telegram.callsOf('forwardMessages');
      expect(forwards).toHaveLength(1);
      expect(forwards[0]?.payload.message_ids).toEqual(originals);
      expect(telegram.callsOf('deleteMessages')).toMatchObject([
        { payload: { message_ids: [...originals, botMessageId] } },
      ]);
      // Нотатка – одна, реплаєм на перше переслане фото.
      const notes = telegram.callsOf('sendMessage');
      expect(notes).toHaveLength(1);
      expect(notes[0]?.payload).toMatchObject({
        reply_parameters: { message_id: nextForwardedId - 3 },
      });
      const copies = await prisma.message.findMany({
        where: { chatId: BigInt(GROUP), threadId: BigInt(SALES) },
        orderBy: { messageId: 'asc' },
      });
      expect(copies.map((copy) => copy.mediaGroupId)).toEqual(['album-1', 'album-1', 'album-1']);
      expect(await reload(suggestion.id)).toMatchObject({ status: 'moved', error: null });
    });
  });

  describe('помилки Telegram', () => {
    beforeAll(() => {
      GROUP = GROUPS[3];
    });

    it('forward впав → failed, оригінал цілий, повідомлення бота «Не вдалося перенести»', async () => {
      telegram.on('forwardMessages', () => {
        throw new FakeApiError(400, 'Bad Request: TOPIC_CLOSED');
      });
      const { suggestion, botMessageId, originals } = await shown();

      await press(moveData(suggestion), botMessageId, AUTHOR);

      expect(telegram.callsOf('deleteMessages')).toEqual([]);
      expect(telegram.callsOf('deleteMessage')).toEqual([]);
      expect(telegram.callsOf('editMessageText')).toMatchObject([
        { payload: { chat_id: GROUP, message_id: botMessageId, text: 'Не вдалося перенести' } },
      ]);
      expect(await reload(suggestion.id)).toMatchObject({
        status: 'failed',
        error: 'forward:tg_400',
      });
      const original = await prisma.message.findUniqueOrThrow({
        where: {
          chatId_messageId: { chatId: BigInt(GROUP), messageId: BigInt(originals[0] ?? 0) },
        },
      });
      expect(original.deletedAt).toBeNull();
      expect(lastToast()).toBe('Не вдалося перенести');
    });

    it('автор уже видалив повідомлення → failed, бот видаляє своє повідомлення', async () => {
      telegram.on('forwardMessages', () => {
        throw new FakeApiError(400, 'Bad Request: message to forward not found');
      });
      const { suggestion, botMessageId } = await shown();

      await press(moveData(suggestion), botMessageId, AUTHOR);

      expect(telegram.callsOf('deleteMessage')).toMatchObject([
        { payload: { chat_id: GROUP, message_id: botMessageId } },
      ]);
      expect(await reload(suggestion.id)).toMatchObject({
        status: 'failed',
        error: 'forward:not_found',
      });
      expect(lastToast()).toBe('Повідомлення вже видалили');
    });

    it('Telegram нічого не переслав (порожня відповідь) → як видалене автором', async () => {
      telegram.on('forwardMessages', () => []);
      const { suggestion, botMessageId } = await shown();

      await press(moveData(suggestion), botMessageId, AUTHOR);

      expect(await reload(suggestion.id)).toMatchObject({
        status: 'failed',
        error: 'forward:not_found',
      });
      expect(telegram.callsOf('deleteMessages')).toEqual([]);
    });
  });

  describe('помилки Telegram після пересилання', () => {
    beforeAll(() => {
      GROUP = GROUPS[4];
    });

    it('delete впав → moved + error, повідомлення бота «Переслано, оригінал видаліть вручну»', async () => {
      telegram.on('deleteMessages', () => {
        throw new FakeApiError(400, 'Bad Request: message can not be deleted');
      });
      const { suggestion, botMessageId, originals } = await shown();

      await press(moveData(suggestion), botMessageId, AUTHOR);

      expect(await reload(suggestion.id)).toMatchObject({
        status: 'moved',
        error: 'delete:tg_400',
      });
      expect(telegram.callsOf('editMessageText')).toMatchObject([
        {
          payload: {
            chat_id: GROUP,
            message_id: botMessageId,
            text: 'Переслано, оригінал видаліть вручну',
          },
        },
      ]);
      expect(lastToast()).toBe('Переслано, оригінал видаліть вручну');
      // Оригінал лишився в групі – deleted_at не ставимо.
      const original = await prisma.message.findUniqueOrThrow({
        where: {
          chatId_messageId: { chatId: BigInt(GROUP), messageId: BigInt(originals[0] ?? 0) },
        },
      });
      expect(original.deletedAt).toBeNull();
      // Нотатка в цільовому топіку однаково є: переслане вже там.
      expect(telegram.callsOf('sendMessage').at(-1)?.payload).toMatchObject({
        text: '↪️ перенесено з General',
      });
    });

    it('нотатка не надіслалась → однаково moved без error', async () => {
      telegram.on('sendMessage', () => {
        throw new FakeApiError(400, 'Bad Request: TOPIC_CLOSED');
      });
      try {
        const { suggestion, botMessageId } = await shown();

        await press(moveData(suggestion), botMessageId, AUTHOR);

        expect(await reload(suggestion.id)).toMatchObject({ status: 'moved', error: null });
        expect(lastToast()).toBe('Перенесено в Продажі');
      } finally {
        telegram.on('sendMessage', (p) => ({
          message_id: nextBotMessageId++,
          date: Math.floor(Date.now() / 1000),
          chat: { id: p.chat_id, type: 'supergroup' },
          text: p.text,
        }));
      }
    });
  });

  describe('старе повідомлення', () => {
    beforeAll(() => {
      GROUP = GROUPS[5];
    });

    it('старше за 47 год → лише переслати, оригінал не чіпати, moved + too_old', async () => {
      const sentAt = new Date(Date.now() - MOVE_MAX_AGE_MS - 60_000);
      const { suggestion, botMessageId, originals } = await shown({ sentAt });

      await press(moveData(suggestion), botMessageId, AUTHOR);

      expect(telegram.callsOf('forwardMessages')).toHaveLength(1);
      // Видаляється лише повідомлення бота з кнопками.
      expect(telegram.callsOf('deleteMessages')).toMatchObject([
        { payload: { message_ids: [botMessageId] } },
      ]);
      expect(await reload(suggestion.id)).toMatchObject({ status: 'moved', error: 'too_old' });
      expect(lastToast()).toBe('Переслано, оригінал видаліть вручну');
      const original = await prisma.message.findUniqueOrThrow({
        where: {
          chatId_messageId: { chatId: BigInt(GROUP), messageId: BigInt(originals[0] ?? 0) },
        },
      });
      expect(original.deletedAt).toBeNull();
    });

    it('46 год – ще звичайне перенесення', async () => {
      const sentAt = new Date(Date.now() - 46 * 3_600_000);
      const { suggestion, botMessageId, originals } = await shown({ sentAt });

      await press(moveData(suggestion), botMessageId, AUTHOR);

      expect(telegram.callsOf('deleteMessages')).toMatchObject([
        { payload: { message_ids: [...originals, botMessageId] } },
      ]);
      expect(await reload(suggestion.id)).toMatchObject({ status: 'moved', error: null });
    });
  });

  describe('права і повторні кліки', () => {
    beforeAll(() => {
      GROUP = GROUPS[6];
    });

    it('не автор і не адмін → тост, нічого не переслано, pending', async () => {
      const { suggestion, botMessageId } = await shown();

      await press(moveData(suggestion), botMessageId, STRANGER);

      expect(lastToast()).toBe('Перенести може автор або адмін');
      expect(telegram.callsOf('forwardMessages')).toEqual([]);
      expect(telegram.callsOf('deleteMessages')).toEqual([]);
      expect(await reload(suggestion.id)).toMatchObject({ status: 'pending', actedBy: null });
    });

    it('подвійний клік → другий «Вже оброблено», переслано один раз', async () => {
      const { suggestion, botMessageId } = await shown();

      await press(moveData(suggestion), botMessageId, AUTHOR);
      await press(moveData(suggestion), botMessageId, AUTHOR);

      expect(telegram.callsOf('forwardMessages')).toHaveLength(1);
      expect(lastToast()).toBe(uk.suggestions.toasts.alreadyHandled);
    });

    it('два одночасні виклики move → переслано один раз', async () => {
      const { suggestion } = await shown();
      const move = app.get(MoveService);

      const results = await Promise.all([
        move.move(suggestion.id, 'sales', AUTHOR.id),
        move.move(suggestion.id, 'sales', AUTHOR.id),
      ]);

      expect(telegram.callsOf('forwardMessages')).toHaveLength(1);
      expect(results.map((result) => result.status).sort()).toEqual(['moved', 'skipped']);
    });

    it('після dismissed кнопка перенесення не працює', async () => {
      const { suggestion, botMessageId } = await shown();
      await press(`mvx:${shortId(suggestion.id)}`, botMessageId, AUTHOR);

      await press(moveData(suggestion), botMessageId, AUTHOR);

      expect(telegram.callsOf('forwardMessages')).toEqual([]);
      expect(lastToast()).toBe(uk.suggestions.toasts.alreadyHandled);
    });
  });

  // Тостом відповідає answerCallbackQuery без chat_id, тож у групу тут нічого не пишемо.
  describe('цілі – лише топіки з конфігу', () => {
    beforeAll(() => {
      GROUP = GROUPS[6];
    });

    it.each(['confidential', 'project_x', 'SALES'])(
      'ключ поза конфігом (%s) → тост, нічого не переслано, pending',
      async (key) => {
        const { suggestion, botMessageId } = await shown();

        await press(moveData(suggestion, key), botMessageId, AUTHOR);

        expect(lastToast()).toBe('Такого топіка немає в списку');
        expect(telegram.callsOf('forwardMessages')).toEqual([]);
        expect((await reload(suggestion.id)).status).toBe('pending');
      },
    );

    it('у проєктний топік (thread поза конфігом) переслати неможливо', async () => {
      const { suggestion } = await shown();

      const result = await app
        .get(MoveService)
        .move(suggestion.id, String(PROJECT_THREAD), AUTHOR.id);

      expect(result).toEqual({ status: 'skipped', toast: 'Такого топіка немає в списку' });
      expect(telegram.callsOf('forwardMessages')).toEqual([]);
    });

    it('ціль = поточний топік → тост, pending', async () => {
      const { suggestion, botMessageId } = await shown({ threadId: SALES });

      await press(moveData(suggestion, 'sales'), botMessageId, AUTHOR);

      expect(lastToast()).toBe('Повідомлення вже в цьому топіку');
      expect(telegram.callsOf('forwardMessages')).toEqual([]);
      expect((await reload(suggestion.id)).status).toBe('pending');
    });
  });
});
