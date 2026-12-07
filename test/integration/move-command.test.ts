import type { INestApplication } from '@nestjs/common';
import type { Message, User } from 'grammy/types';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { TopicsLoader } from '../../src/config/topics.loader';
import { PrismaService } from '../../src/db/prisma.service';
import type { MoveSuggestion } from '../../src/generated/prisma/client';
import { uk } from '../../src/i18n/uk';
import { shortId } from '../../src/move/suggestion-keyboard';
import { createTestApp } from '../helpers/app';
import { BOT_USER, type FakeTelegram, groupMessage, supergroup } from '../helpers/fake-telegram';

// Кожен блок – у своєму чаті: throttler пропускає лише 20 повідомлень на хвилину в одну групу.
const GROUPS = [-1008080808001, -1008080808002, -1008080808003] as const;
let GROUP: number = GROUPS[0];
const CHAT_IDS = GROUPS.map((id) => BigInt(id));
const SALES = 2;
const PEOPLE = 3;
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
${GROUPS.map(
  (id) => `  - chat_id: ${id}
    title: Тест /move
    threads:
      general: null
      sales: ${SALES}
      people: ${PEOPLE}`,
).join('\n')}
`;
const AUTHOR: User = { id: 8801, is_bot: false, first_name: 'Марта', username: 't08_marta' };
const COLLEAGUE: User = { id: 8802, is_bot: false, first_name: 'Сашко', username: 't08_max' };
const OTHER_BOT: User = { id: 8803, is_bot: true, first_name: 'Інший бот', username: 'other_bot' };
const USERS = [AUTHOR, COLLEAGUE, OTHER_BOT].map((user) => BigInt(user.id));

describe('/move (T08)', () => {
  let app: INestApplication;
  let telegram: FakeTelegram;
  let prisma: PrismaService;
  let nextMessageId = 700_000;
  let nextForwardedId = 870_000;
  let nextCallbackId = 1;

  async function cleanup(): Promise<void> {
    await prisma.reminder.deleteMany({ where: { chatId: { in: CHAT_IDS } } });
    await prisma.moveSuggestion.deleteMany({ where: { chatId: { in: CHAT_IDS } } });
    await prisma.message.deleteMany({ where: { chatId: { in: CHAT_IDS } } });
    await prisma.user.deleteMany({ where: { tgId: { in: USERS } } });
  }

  /** Повідомлення в групі. threadId undefined – General. */
  function post(
    text: string | null,
    options: { from?: User; threadId?: number; replyTo?: Message; extra?: Partial<Message> } = {},
  ): Message {
    const { from = AUTHOR, threadId, replyTo, extra = {} } = options;
    const message: Message = groupMessage({
      chatId: GROUP,
      text,
      from,
      messageId: nextMessageId++,
      extra,
      ...(threadId === undefined ? {} : { threadId }),
    });
    if (replyTo) {
      message.reply_to_message = replyTo as Message['reply_to_message'];
    }
    return message;
  }

  function moveCommand(options: { from?: User; threadId?: number; replyTo?: Message } = {}) {
    return post('/move', {
      ...options,
      extra: { entities: [{ type: 'bot_command', offset: 0, length: 5 }] },
    });
  }

  async function send(...messages: Message[]): Promise<void> {
    telegram.push(...messages.map((message) => ({ message })));
    await telegram.drain();
  }

  async function press(data: string, botMessageId: number, from: User, threadId?: number) {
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
          ...(threadId === undefined
            ? {}
            : { is_topic_message: true, message_thread_id: threadId }),
          text: uk.move.choose,
        },
      },
    });
    await telegram.drain();
  }

  function sent(): { text: string; payload: Record<string, unknown> }[] {
    return telegram
      .callsOf('sendMessage')
      .map((call) => ({ text: String(call.payload.text), payload: call.payload }));
  }

  function buttons(payload: Record<string, unknown>): { text: string; callback_data: string }[] {
    const markup = payload.reply_markup as {
      inline_keyboard: { text: string; callback_data: string }[][];
    };
    return markup.inline_keyboard.flat();
  }

  async function manualSuggestions(): Promise<MoveSuggestion[]> {
    return prisma.moveSuggestion.findMany({ where: { chatId: BigInt(GROUP), reason: 'manual' } });
  }

  function commandDeleted(command: Message): boolean {
    return telegram
      .callsOf('deleteMessage')
      .some(
        (call) => call.payload.chat_id === GROUP && call.payload.message_id === command.message_id,
      );
  }

  beforeAll(async () => {
    ({ app, telegram } = await createTestApp({ ALLOWED_CHAT_IDS: GROUPS.join(',') }));
    await app.init();
    prisma = app.get(PrismaService);
    await app.get(TopicsLoader).load(TOPICS_YAML);
    await telegram.waitForPolling(20_000);
    telegram.on('getChatMember', (p) => ({
      status: 'member',
      user: { id: p.user_id, is_bot: false, first_name: 'x' },
    }));
  }, 30_000);

  beforeEach(async () => {
    await cleanup();
    telegram.calls.length = 0;
    telegram.on('forwardMessages', (p) =>
      (p.message_ids as number[]).map(() => ({ message_id: nextForwardedId++ })),
    );
    telegram.on('deleteMessages', () => true);
    telegram.on('deleteMessage', () => true);
  });

  afterAll(async () => {
    await cleanup();
    await app.close();
  });

  describe('відмови', () => {
    beforeAll(() => {
      GROUP = GROUPS[0];
    });

    it('без реплаю – підказка, пропозиції немає, команду видалено', async () => {
      const command = moveCommand({ threadId: SALES });
      await send(command);

      expect(sent()).toHaveLength(1);
      expect(sent()[0]?.payload).toMatchObject({
        chat_id: GROUP,
        message_thread_id: SALES,
        text: uk.move.replyRequired,
      });
      expect(await manualSuggestions()).toHaveLength(0);
      expect(commandDeleted(command)).toBe(true);
    });

    it('реплай на корінь топіка – це не реплай, підказка', async () => {
      // groupMessage сам ставить reply_to_message на forum_topic_created.
      const command = moveCommand({ threadId: SALES });
      expect(command.reply_to_message?.forum_topic_created).toBeDefined();
      await send(command);

      expect(sent()[0]?.text).toBe(uk.move.replyRequired);
      expect(await manualSuggestions()).toHaveLength(0);
    });

    it('реплай на повідомлення бота – відмова з поясненням', async () => {
      const botPost = post('Нагадаю завтра', { from: BOT_USER, threadId: SALES });
      const command = moveCommand({ threadId: SALES, replyTo: botPost });
      await send(command);

      expect(sent()).toHaveLength(1);
      expect(sent()[0]?.payload).toMatchObject({
        text: uk.move.botMessage,
        message_thread_id: SALES,
        reply_parameters: { message_id: botPost.message_id },
      });
      expect(await manualSuggestions()).toHaveLength(0);
      expect(commandDeleted(command)).toBe(true);
    });

    it('реплай на повідомлення іншого бота – теж відмова', async () => {
      const botPost = post('Новий білд', { from: OTHER_BOT });
      await send(botPost, moveCommand({ replyTo: botPost }));

      expect(sent().at(-1)?.text).toBe(uk.move.botMessage);
      expect(await manualSuggestions()).toHaveLength(0);
    });

    it('реплай на сервісне повідомлення – відмова з поясненням', async () => {
      const pinned = post(null, {
        extra: {
          pinned_message: { message_id: 1, date: 1, chat: supergroup(GROUP) },
        },
      });
      const command = moveCommand({ replyTo: pinned });
      await send(command);

      expect(sent().at(-1)?.text).toBe(uk.move.serviceMessage);
      expect(await manualSuggestions()).toHaveLength(0);
      expect(commandDeleted(command)).toBe(true);
    });
  });

  describe('клавіатура', () => {
    beforeAll(() => {
      GROUP = GROUPS[1];
    });

    it('створює move_suggestions (confidence null, manual) і показує топіки, крім поточного', async () => {
      const target = post('Лід від Northbound', { threadId: SALES });
      const command = moveCommand({ from: COLLEAGUE, threadId: SALES, replyTo: target });
      await send(target, command);

      const [suggestion] = await manualSuggestions();
      expect(suggestion).toMatchObject({
        status: 'pending',
        confidence: null,
        reason: 'manual',
        predictedTopicId: null,
        sourceThreadId: BigInt(SALES),
        messageIds: [BigInt(target.message_id)],
        // Автор – автор повідомлення, не того, хто викликав /move.
        authorId: BigInt(AUTHOR.id),
      });
      expect(suggestion?.expiresAt).not.toBeNull();

      const keyboard = sent().at(-1);
      expect(keyboard?.payload).toMatchObject({
        chat_id: GROUP,
        message_thread_id: SALES,
        text: uk.move.choose,
        reply_parameters: { message_id: target.message_id },
      });
      const id = shortId(suggestion?.id ?? '');
      expect(buttons(keyboard?.payload ?? {})).toEqual([
        { text: 'General', callback_data: `mv:${id}:general` },
        { text: 'Люди й договори', callback_data: `mv:${id}:people` },
        { text: uk.move.cancel, callback_data: `mvx:${id}` },
      ]);
      expect(suggestion?.botMessageId).not.toBeNull();
      expect(commandDeleted(command)).toBe(true);
      // Команда в журналі позначена видаленою.
      const saved = await prisma.message.findUniqueOrThrow({
        where: {
          chatId_messageId: { chatId: BigInt(GROUP), messageId: BigInt(command.message_id) },
        },
      });
      expect(saved.deletedAt).not.toBeNull();
    });

    it('на повідомлення є відповіді – попередження з їхньою кількістю', async () => {
      const target = post('Лід від Northbound');
      const reply1 = post('беру', { from: COLLEAGUE, replyTo: target });
      const reply2 = post('ок', { from: AUTHOR, replyTo: target });
      await send(target, reply1, reply2, moveCommand({ replyTo: target }));

      // Сама команда /move – теж реплай, але не рахується.
      expect(sent().at(-1)?.text).toBe(uk.move.chooseWithReplies(2));
    });

    it('альбом – переносяться всі повідомлення групи', async () => {
      const photo = { photo: [{ file_id: 'f', file_unique_id: 'u', width: 1, height: 1 }] };
      const first = post(null, { extra: { ...photo, media_group_id: 'album-t08' } });
      const second = post(null, { extra: { ...photo, media_group_id: 'album-t08' } });
      await send(first, second, moveCommand({ replyTo: second }));

      const [suggestion] = await manualSuggestions();
      expect(suggestion?.messageIds).toEqual([BigInt(first.message_id), BigInt(second.message_id)]);
    });
  });

  describe('перенесення', () => {
    beforeAll(() => {
      GROUP = GROUPS[2];
    });

    async function shownFor(target: Message, from: User = AUTHOR): Promise<MoveSuggestion> {
      await send(target, moveCommand({ from, replyTo: target }));
      const [suggestion] = await manualSuggestions();
      if (!suggestion?.botMessageId) {
        throw new Error('клавіатуру не показано');
      }
      return suggestion;
    }

    it('успішне перенесення через MoveService: forward → delete → нотатка → moved', async () => {
      const target = post('Лід від Northbound');
      const suggestion = await shownFor(target);
      const botMessageId = Number(suggestion.botMessageId);

      await press(`mv:${shortId(suggestion.id)}:sales`, botMessageId, AUTHOR);

      expect(telegram.callsOf('forwardMessages')[0]?.payload).toMatchObject({
        chat_id: GROUP,
        message_ids: [target.message_id],
        message_thread_id: SALES,
      });
      expect(telegram.callsOf('deleteMessages').at(-1)?.payload).toMatchObject({
        message_ids: [target.message_id, botMessageId],
      });
      expect(sent().at(-1)?.payload).toMatchObject({
        message_thread_id: SALES,
        text: uk.move.note('General'),
      });
      expect(telegram.callsOf('answerCallbackQuery').at(-1)?.payload.text).toBe(
        uk.suggestions.toasts.moved('Продажі'),
      );
      expect(
        await prisma.moveSuggestion.findUniqueOrThrow({ where: { id: suggestion.id } }),
      ).toMatchObject({ status: 'moved', actedBy: BigInt(AUTHOR.id), error: null });
    });

    it('колега викликав /move – натиснути може лише автор або адмін', async () => {
      const target = post('Лід від Northbound');
      const suggestion = await shownFor(target, COLLEAGUE);

      await press(`mv:${shortId(suggestion.id)}:sales`, Number(suggestion.botMessageId), COLLEAGUE);

      expect(telegram.callsOf('answerCallbackQuery').at(-1)?.payload.text).toBe(
        uk.suggestions.toasts.notAllowed,
      );
      expect(telegram.callsOf('forwardMessages')).toHaveLength(0);
    });

    it('[Скасувати] – dismissed і повідомлення бота видалено', async () => {
      const target = post('Лід від Northbound');
      const suggestion = await shownFor(target);
      const botMessageId = Number(suggestion.botMessageId);

      await press(`mvx:${shortId(suggestion.id)}`, botMessageId, AUTHOR);

      expect(
        await prisma.moveSuggestion.findUniqueOrThrow({ where: { id: suggestion.id } }),
      ).toMatchObject({ status: 'dismissed' });
      expect(
        telegram.callsOf('deleteMessage').some((call) => call.payload.message_id === botMessageId),
      ).toBe(true);
    });
  });
});
