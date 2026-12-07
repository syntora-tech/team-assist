import type { INestApplication } from '@nestjs/common';
import type { User } from 'grammy/types';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ClassifierRunner } from '../../src/classifier/classifier.runner';
import { SuggestionEvents } from '../../src/classifier/suggestion-events';
import { TopicsLoader } from '../../src/config/topics.loader';
import { PrismaService } from '../../src/db/prisma.service';
import type { MoveSuggestion } from '../../src/generated/prisma/client';
import { uk } from '../../src/i18n/uk';
import { PgBossReminderJobs } from '../../src/reminders/jobs';
import {
  SUGGESTION_EXPIRE,
  SUGGESTION_JOBS,
  type SuggestionJobs,
} from '../../src/move/suggestion-jobs';
import { shortId } from '../../src/move/suggestion-keyboard';
import { SuggestionService } from '../../src/move/suggestion.service';
import { createTestApp } from '../helpers/app';
import type { FakeLlm } from '../helpers/fake-llm';
import {
  FakeApiError,
  type FakeTelegram,
  groupMessage,
  supergroup,
} from '../helpers/fake-telegram';

// Кожен блок – у своєму чаті: throttler пропускає лише 20 повідомлень на хвилину в одну групу.
const GROUPS = [
  -1006060606001, -1006060606002, -1006060606003, -1006060606004, -1006060606005,
] as const;
let GROUP: number = GROUPS[0];
const CHAT_IDS = GROUPS.map((id) => BigInt(id));
const SALES = 2;
const LEAD = 'Написали з агенції Northbound, хочуть двох сеньйорів на React, рейт до 45 $/год';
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
    title: Тест пропозицій
    threads:
      general: null
      sales: ${SALES}
      people: 3
      marketing: 4
      plans: 5`,
).join('\n')}
`;
const AUTHOR: User = { id: 7601, is_bot: false, first_name: 'Марта', username: 't06_marta' };
const ADMIN: User = { id: 7602, is_bot: false, first_name: 'Адмін', username: 't06_admin' };
const STRANGER: User = { id: 7603, is_bot: false, first_name: 'Гість', username: 't06_guest' };
const USERS = [AUTHOR, ADMIN, STRANGER].map((user) => BigInt(user.id));

interface Markup {
  inline_keyboard: { text: string; callback_data: string }[][];
}

describe('пропозиція з кнопками (T06)', () => {
  let app: INestApplication;
  let telegram: FakeTelegram;
  let llm: FakeLlm;
  let prisma: PrismaService;
  let service: SuggestionService;
  let events: SuggestionEvents;
  let jobs: SuggestionJobs;
  let nextCallbackId = 1;
  let nextMessageId = 500_000;
  let nextBotMessageId = 900_000;

  async function cleanup(): Promise<void> {
    await prisma.moveSuggestion.deleteMany({ where: { chatId: { in: CHAT_IDS } } });
    await prisma.message.deleteMany({ where: { chatId: { in: CHAT_IDS } } });
    await prisma.user.deleteMany({ where: { tgId: { in: USERS } } });
  }

  async function topicId(key: string): Promise<number> {
    const topic = await prisma.topic.findFirstOrThrow({ where: { chatId: BigInt(GROUP), key } });
    return topic.id;
  }

  /** Пропозиція в General «це в Продажі», показана ботом. */
  async function shown(
    reminderId: string | null = null,
  ): Promise<{ suggestion: MoveSuggestion; botMessageId: number }> {
    const source = nextMessageId++;
    const created = await prisma.moveSuggestion.create({
      data: {
        chatId: BigInt(GROUP),
        sourceThreadId: null,
        messageIds: [BigInt(source)],
        authorId: BigInt(AUTHOR.id),
        predictedTopicId: await topicId('sales'),
        confidence: 0.9,
        reason: 'лід',
        status: 'pending',
        expiresAt: new Date(Date.now() + 30 * 60_000),
      },
    });
    await events.emitCreated({
      suggestionId: created.id,
      chatId: GROUP,
      threadId: null,
      messageIds: [source],
      topicKey: 'sales',
      topicName: 'Продажі',
      confidence: 0.9,
      reminderId,
    });
    const suggestion = await reload(created.id);
    expect(suggestion.botMessageId).not.toBeNull();
    return { suggestion, botMessageId: Number(suggestion.botMessageId) };
  }

  async function reload(id: string): Promise<MoveSuggestion> {
    return prisma.moveSuggestion.findUniqueOrThrow({ where: { id } });
  }

  async function press(
    data: string,
    botMessageId: number,
    from: User,
    markup?: Markup,
  ): Promise<void> {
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
          ...(markup ? { reply_markup: markup } : {}),
        },
      },
    });
    await telegram.drain();
  }

  function lastToast(): unknown {
    return telegram.callsOf('answerCallbackQuery').at(-1)?.payload.text;
  }

  function callbackData(markup: unknown): string[] {
    return (markup as Markup).inline_keyboard.flat().map((button) => button.callback_data);
  }

  function lastSentMarkup(): Markup {
    return telegram.callsOf('sendMessage').at(-1)?.payload.reply_markup as Markup;
  }

  beforeAll(async () => {
    ({ app, telegram, llm } = await createTestApp({ ALLOWED_CHAT_IDS: GROUPS.join(',') }));
    await app.init();
    prisma = app.get(PrismaService);
    service = app.get(SuggestionService);
    events = app.get(SuggestionEvents);
    jobs = app.get<SuggestionJobs>(SUGGESTION_JOBS);
    await app.get(TopicsLoader).load(TOPICS_YAML);
    await telegram.waitForPolling();
    telegram.on('getChatMember', (p) => ({
      status: p.user_id === ADMIN.id ? 'administrator' : 'member',
      user: { id: p.user_id, is_bot: false, first_name: 'x' },
    }));
  });

  beforeEach(async () => {
    await cleanup();
    telegram.calls.length = 0;
    llm.requests.length = 0;
    telegram.on('deleteMessage', () => true);
    telegram.on('editMessageReplyMarkup', () => true);
  });

  afterAll(async () => {
    await cleanup();
    await app.close();
  });

  describe('показ на suggestion.created', () => {
    beforeAll(() => {
      GROUP = GROUPS[0];
    });

    it('реплай у той самий топік з кнопками mv/mvm/mvx, bot_message_id збережено', async () => {
      const { suggestion, botMessageId } = await shown();

      const [call] = telegram.callsOf('sendMessage');
      expect(call?.payload).toMatchObject({
        chat_id: GROUP,
        text: '↪️ Схоже, це в Продажі',
        reply_parameters: { message_id: Number(suggestion.messageIds[0]) },
      });
      // General: message_thread_id не передаємо.
      expect(call?.payload).not.toHaveProperty('message_thread_id');
      const id = shortId(suggestion.id);
      expect(callbackData(call?.payload.reply_markup)).toEqual([
        `mv:${id}:sales`,
        `mvm:${id}`,
        `mvx:${id}`,
      ]);
      expect(botMessageId).toBeGreaterThan(0);
    });

    it('з обіцянкою (T13) – кнопка [⏰ Нагадати] окремим рядком, другого повідомлення немає', async () => {
      const reminderId = '11111111-2222-3333-4444-555555555555';
      const { suggestion } = await shown(reminderId);

      const sent = telegram.callsOf('sendMessage');
      expect(sent).toHaveLength(1);
      const id = shortId(suggestion.id);
      expect(callbackData(sent[0]?.payload.reply_markup)).toEqual([
        `mv:${id}:sales`,
        `mvm:${id}`,
        `mvx:${id}`,
        `rm:ok:${reminderId}`,
      ]);
      const rows = (sent[0]?.payload.reply_markup as Markup).inline_keyboard;
      expect(rows.at(-1)).toEqual([{ text: '⏰ Нагадати', callback_data: `rm:ok:${reminderId}` }]);
    });

    it('пропозиція в топіку – реплай з message_thread_id цього топіка', async () => {
      const created = await prisma.moveSuggestion.create({
        data: {
          chatId: BigInt(GROUP),
          sourceThreadId: BigInt(3),
          messageIds: [BigInt(nextMessageId)],
          authorId: BigInt(AUTHOR.id),
          predictedTopicId: await topicId('sales'),
          status: 'pending',
          expiresAt: new Date(Date.now() + 30 * 60_000),
        },
      });
      await events.emitCreated({
        suggestionId: created.id,
        chatId: GROUP,
        threadId: 3,
        messageIds: [nextMessageId++],
        topicKey: 'sales',
        topicName: 'Продажі',
        confidence: 0.9,
        reminderId: null,
      });

      expect(telegram.callsOf('sendMessage').at(-1)?.payload).toMatchObject({
        message_thread_id: 3,
      });
    });

    it('ставить suggestion.expire на expires_at', async () => {
      const scheduleExpire = vi.spyOn(jobs, 'scheduleExpire');
      const { suggestion } = await shown();

      expect(scheduleExpire).toHaveBeenCalledWith(suggestion.id, suggestion.expiresAt);
      const jobId: unknown = await scheduleExpire.mock.results[0]?.value;
      const boss = await app.get(PgBossReminderJobs).instance();
      const [job] = await boss.findJobs(SUGGESTION_EXPIRE, { id: String(jobId) });
      expect(job?.data).toEqual({ suggestionId: suggestion.id });
      expect(job?.startAfter.getTime()).toBe(suggestion.expiresAt?.getTime());
      scheduleExpire.mockRestore();
    });

    it('Telegram не прийняв повідомлення → failed, job не ставиться', async () => {
      const scheduleExpire = vi.spyOn(jobs, 'scheduleExpire');
      telegram.on('sendMessage', () => {
        throw new FakeApiError(400, 'Bad Request: message to be replied not found');
      });
      try {
        const created = await prisma.moveSuggestion.create({
          data: {
            chatId: BigInt(GROUP),
            messageIds: [BigInt(nextMessageId)],
            authorId: BigInt(AUTHOR.id),
            status: 'pending',
            expiresAt: new Date(Date.now() + 30 * 60_000),
          },
        });
        await events.emitCreated({
          suggestionId: created.id,
          chatId: GROUP,
          threadId: null,
          messageIds: [nextMessageId++],
          topicKey: 'sales',
          topicName: 'Продажі',
          confidence: 0.9,
          reminderId: null,
        });

        expect(await reload(created.id)).toMatchObject({ status: 'failed', botMessageId: null });
        expect(scheduleExpire).not.toHaveBeenCalled();
      } finally {
        scheduleExpire.mockRestore();
        telegram.on('sendMessage', (p) => ({
          message_id: nextBotMessageId++,
          date: Math.floor(Date.now() / 1000),
          chat: { id: p.chat_id, type: 'supergroup' },
          text: p.text,
        }));
      }
    });

    it('лід у General → класифікатор → пропозиція з кнопками', async () => {
      llm.answer({ topic_key: 'sales', confidence: 0.86, reason: 'лід', commitment: null });
      const lead = groupMessage({ chatId: GROUP, text: LEAD, from: AUTHOR });

      telegram.push({ message: lead });
      await telegram.drain();
      await app.get(ClassifierRunner).idle();

      const [row] = await prisma.moveSuggestion.findMany({ where: { chatId: BigInt(GROUP) } });
      expect(row).toMatchObject({ status: 'pending' });
      expect(row?.botMessageId).not.toBeNull();
      expect(telegram.callsOf('sendMessage').at(-1)?.payload).toMatchObject({
        text: '↪️ Схоже, це в Продажі',
        reply_parameters: { message_id: lead.message_id },
      });
    });
  });

  describe('mvm і «← Назад»', () => {
    beforeAll(() => {
      GROUP = GROUPS[1];
    });

    it('mvm: клавіатура – топіки з конфігу, крім поточного, і «← Назад»', async () => {
      const { suggestion, botMessageId } = await shown();
      const id = shortId(suggestion.id);

      await press(`mvm:${id}`, botMessageId, AUTHOR, lastSentMarkup());

      const [edit] = telegram.callsOf('editMessageReplyMarkup');
      expect(edit?.payload).toMatchObject({ chat_id: GROUP, message_id: botMessageId });
      expect(callbackData(edit?.payload.reply_markup)).toEqual([
        `mv:${id}:sales`,
        `mv:${id}:people`,
        `mv:${id}:marketing`,
        `mv:${id}:plans`,
        `mvb:${id}`,
      ]);
      expect(telegram.callsOf('answerCallbackQuery')).toHaveLength(1);
      expect((await reload(suggestion.id)).status).toBe('pending');
    });

    it('mvm з кнопкою [⏰ Нагадати] – кнопка лишається у списку топіків', async () => {
      const reminderId = '11111111-2222-3333-4444-666666666666';
      const { suggestion, botMessageId } = await shown(reminderId);
      const id = shortId(suggestion.id);

      await press(`mvm:${id}`, botMessageId, AUTHOR, lastSentMarkup());

      const [edit] = telegram.callsOf('editMessageReplyMarkup');
      expect(callbackData(edit?.payload.reply_markup)).toContain(`rm:ok:${reminderId}`);
    });

    it('«← Назад» повертає початкову клавіатуру', async () => {
      const { suggestion, botMessageId } = await shown();
      const id = shortId(suggestion.id);
      const initial = lastSentMarkup();

      await press(`mvm:${id}`, botMessageId, AUTHOR, initial);
      const menu = telegram.callsOf('editMessageReplyMarkup').at(-1)?.payload
        .reply_markup as Markup;
      await press(`mvb:${id}`, botMessageId, AUTHOR, menu);

      const back = telegram.callsOf('editMessageReplyMarkup').at(-1)?.payload.reply_markup;
      expect(back).toEqual(initial);
    });

    it('подвійний клік на mvm («message is not modified») – без тосту про збій', async () => {
      const { suggestion, botMessageId } = await shown();
      telegram.on('editMessageReplyMarkup', () => {
        throw new FakeApiError(400, 'Bad Request: message is not modified');
      });

      await press(`mvm:${shortId(suggestion.id)}`, botMessageId, AUTHOR);

      expect(lastToast()).toBeUndefined();
    });

    it('адмін теж може відкрити список топіків', async () => {
      const { suggestion, botMessageId } = await shown();

      await press(`mvm:${shortId(suggestion.id)}`, botMessageId, ADMIN);

      expect(telegram.callsOf('editMessageReplyMarkup')).toHaveLength(1);
    });
  });

  describe('mvx', () => {
    beforeAll(() => {
      GROUP = GROUPS[2];
    });

    it('автор: dismissed, acted_by, повідомлення бота видалено', async () => {
      const { suggestion, botMessageId } = await shown();

      await press(`mvx:${shortId(suggestion.id)}`, botMessageId, AUTHOR);

      expect(await reload(suggestion.id)).toMatchObject({
        status: 'dismissed',
        actedBy: BigInt(AUTHOR.id),
      });
      expect(telegram.callsOf('deleteMessage')).toMatchObject([
        { payload: { chat_id: GROUP, message_id: botMessageId } },
      ]);
      expect(lastToast()).toBe(uk.suggestions.toasts.dismissed);
    });

    it('адмін: dismissed', async () => {
      const { suggestion, botMessageId } = await shown();

      await press(`mvx:${shortId(suggestion.id)}`, botMessageId, ADMIN);

      expect(await reload(suggestion.id)).toMatchObject({
        status: 'dismissed',
        actedBy: BigInt(ADMIN.id),
      });
    });

    it('другий клік → «Вже оброблено», повторного видалення немає', async () => {
      const { suggestion, botMessageId } = await shown();
      const data = `mvx:${shortId(suggestion.id)}`;

      await press(data, botMessageId, AUTHOR);
      await press(data, botMessageId, AUTHOR);

      expect(telegram.callsOf('deleteMessage')).toHaveLength(1);
      expect(lastToast()).toBe(uk.suggestions.toasts.alreadyHandled);
    });

    it('повідомлення бота вже видалене – статус dismissed однаково', async () => {
      telegram.on('deleteMessage', () => {
        throw new FakeApiError(400, 'Bad Request: message to delete not found');
      });
      const { suggestion, botMessageId } = await shown();

      await press(`mvx:${shortId(suggestion.id)}`, botMessageId, AUTHOR);

      expect((await reload(suggestion.id)).status).toBe('dismissed');
    });
  });

  describe('сторонній клік', () => {
    beforeAll(() => {
      GROUP = GROUPS[3];
    });

    it.each(['mvm', 'mvx', 'mvb'])(
      '%s від не автора і не адміна → тост, без змін',
      async (action) => {
        const { suggestion, botMessageId } = await shown();

        await press(`${action}:${shortId(suggestion.id)}`, botMessageId, STRANGER);

        expect(lastToast()).toBe('Перенести може автор або адмін');
        expect(telegram.callsOf('editMessageReplyMarkup')).toEqual([]);
        expect(telegram.callsOf('deleteMessage')).toEqual([]);
        expect(await reload(suggestion.id)).toMatchObject({ status: 'pending', actedBy: null });
      },
    );

    it('кнопка з id іншої пропозиції на цьому повідомленні → тост, без змін', async () => {
      const { suggestion, botMessageId } = await shown();

      await press('mvx:00000000', botMessageId, AUTHOR);

      expect(lastToast()).toBe(uk.suggestions.toasts.alreadyHandled);
      expect((await reload(suggestion.id)).status).toBe('pending');
    });
  });

  describe('suggestion.expire', () => {
    beforeAll(() => {
      GROUP = GROUPS[4];
    });

    it('pending → expired, повідомлення бота видалено', async () => {
      const { suggestion, botMessageId } = await shown();

      await service.handleExpire({ suggestionId: suggestion.id });

      expect((await reload(suggestion.id)).status).toBe('expired');
      expect(telegram.callsOf('deleteMessage')).toMatchObject([
        { payload: { chat_id: GROUP, message_id: botMessageId } },
      ]);
    });

    it('вже dismissed → нічого не змінює і не видаляє', async () => {
      const { suggestion, botMessageId } = await shown();
      await press(`mvx:${shortId(suggestion.id)}`, botMessageId, AUTHOR);
      telegram.calls.length = 0;

      await service.handleExpire({ suggestionId: suggestion.id });

      expect((await reload(suggestion.id)).status).toBe('dismissed');
      expect(telegram.callsOf('deleteMessage')).toEqual([]);
    });

    it('після експайру кнопки не працюють', async () => {
      const { suggestion, botMessageId } = await shown();
      await service.handleExpire({ suggestionId: suggestion.id });

      await press(`mvm:${shortId(suggestion.id)}`, botMessageId, AUTHOR);

      expect(lastToast()).toBe(uk.suggestions.toasts.alreadyHandled);
      expect(telegram.callsOf('editMessageReplyMarkup')).toEqual([]);
    });
  });
});
