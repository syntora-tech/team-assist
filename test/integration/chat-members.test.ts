import type { INestApplication } from '@nestjs/common';
import type { Message, MessageEntity, User } from 'grammy/types';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { TopicsLoader } from '../../src/config/topics.loader';
import { PrismaService } from '../../src/db/prisma.service';
import { uk } from '../../src/i18n/uk';
import { LlmService } from '../../src/llm/llm.service';
import { BotService } from '../../src/telegram/bot.service';
import { createTestApp } from '../helpers/app';
import {
  BOT_ID,
  BOT_USER,
  FakeApiError,
  type FakeTelegram,
  groupMessage,
  supergroup,
} from '../helpers/fake-telegram';

// T28: бот знає учасників групи не лише з повідомлень. Свої chat id і user id для цього файлу.
const CHAT = -1002800000001;
const OUTSIDE = -1002800000099;
const CHAT_IDS = [BigInt(CHAT), BigInt(OUTSIDE)];
const SALES = 2;
const UNKNOWN_THREAD = 6;
const TOPICS_YAML = `
topics:
  - key: general
    name: General
    description: Загальні розмови
    is_general: true
  - key: sales
    name: Продажі
    description: Ліди й клієнти
chats:
  - chat_id: ${CHAT}
    title: Тест учасників
    threads:
      general: null
      sales: ${SALES}
`;

const person = (id: number, first_name: string, username?: string): User => ({
  id,
  is_bot: false,
  first_name,
  ...(username ? { username } : {}),
});
const IVAN = person(2_800_001, 'Іван', 't28_ivan');
const MARTA = person(2_800_002, 'Марта', 't28_marta');
const NEWBIE = person(2_800_003, 'Новенька', 't28_newbie');
const LEAVER = person(2_800_004, 'Петро', 't28_leaver');
const KNOWN = person(2_800_005, 'Олег', 't28_known');
const GONE = person(2_800_006, 'Ігор', 't28_gone');
const OKSANA = person(2_800_007, 'Оксана');
const SECRET = person(2_800_008, 'Таємна');
const HELPER_BOT: User = { id: 2_800_090, is_bot: true, first_name: 'Інший бот' };
const USERS = [IVAN, MARTA, NEWBIE, LEAVER, KNOWN, GONE, OKSANA, SECRET, HELPER_BOT].map((u) =>
  BigInt(u.id),
);

function admins(): unknown[] {
  return [
    { status: 'creator', user: IVAN, is_anonymous: false },
    { status: 'administrator', user: MARTA, can_delete_messages: true },
    { status: 'administrator', user: HELPER_BOT, can_delete_messages: true },
  ];
}

describe('T28: бот знає учасників групи', () => {
  let app: INestApplication;
  let telegram: FakeTelegram;
  let prisma: PrismaService;
  let botMember: (p: Record<string, unknown>) => unknown;
  let nextMessageId = 280_000;

  /** Статуси getChatMember для людей; бот – як у FakeTelegram за замовчуванням. */
  function chatMember(p: Record<string, unknown>): unknown {
    if (p.user_id === BOT_ID) {
      return botMember(p);
    }
    if (p.user_id === KNOWN.id || p.user_id === OKSANA.id) {
      const user = p.user_id === KNOWN.id ? KNOWN : OKSANA;
      return { status: 'member', user };
    }
    if (p.user_id === GONE.id) {
      return { status: 'left', user: GONE };
    }
    throw new FakeApiError(400, 'Bad Request: user not found');
  }

  async function cleanup(): Promise<void> {
    await prisma.reminder.deleteMany({ where: { chatId: { in: CHAT_IDS } } });
    await prisma.message.deleteMany({ where: { chatId: { in: CHAT_IDS } } });
    await prisma.chatMember.deleteMany({ where: { chatId: { in: CHAT_IDS } } });
    await prisma.user.deleteMany({ where: { tgId: { in: USERS } } });
  }

  async function push(...updates: Parameters<FakeTelegram['push']>): Promise<void> {
    telegram.push(...updates);
    await telegram.drain();
  }

  function command(
    text: string,
    extraEntities: MessageEntity[] = [],
    threadId: number | undefined = SALES,
  ): Message {
    const name = text.split(/\s/, 1)[0] ?? text;
    return groupMessage({
      chatId: CHAT,
      threadId,
      text,
      from: IVAN,
      messageId: nextMessageId++,
      extra: {
        entities: [{ type: 'bot_command', offset: 0, length: name.length }, ...extraEntities],
      },
    });
  }

  function lastSent(): string {
    return String(telegram.callsOf('sendMessage').at(-1)?.payload.text);
  }

  async function memberRow(user: User, chatId = CHAT) {
    return prisma.chatMember.findUnique({
      where: { chatId_userId: { chatId: BigInt(chatId), userId: BigInt(user.id) } },
    });
  }

  async function onlyReminder() {
    const reminders = await prisma.reminder.findMany({ where: { chatId: BigInt(CHAT) } });
    expect(reminders).toHaveLength(1);
    return reminders[0];
  }

  function chatMemberUpdate(chatId: number, user: User, status: string, extra = {}) {
    return {
      chat_member: {
        chat: supergroup(chatId),
        from: user,
        date: Math.floor(Date.now() / 1000),
        old_chat_member: { status: 'left', user },
        new_chat_member: { status, user, ...extra },
      },
    };
  }

  beforeAll(async () => {
    ({ app, telegram } = await createTestApp({ ALLOWED_CHAT_IDS: String(CHAT) }));
    vi.spyOn(app.get(LlmService), 'call').mockResolvedValue(null);
    prisma = app.get(PrismaService);
    await cleanup();
    // Бот бачить лише одного адміна з тих, що в списку; за замовчуванням – лише себе.
    botMember = (p) => ({
      status: 'administrator',
      user: BOT_USER,
      can_delete_messages: true,
      ...p,
    });
    telegram.on('getChatMember', chatMember);
    telegram.on('getChatAdministrators', (p) => (p.chat_id === CHAT ? admins() : []));
    await app.init();
    await app.get(TopicsLoader).load(TOPICS_YAML);
    await telegram.waitForPolling();
    await app.get(BotService).syncAdmins();
  });

  beforeEach(() => {
    telegram.calls.length = 0;
  });

  afterAll(async () => {
    await cleanup();
    await app.close();
  });

  describe('адміни', () => {
    it('синхронізація зберігає людей-адмінів і пропускає ботів', async () => {
      expect(await memberRow(MARTA)).toMatchObject({ source: 'admin', leftAt: null });
      expect(await memberRow(IVAN)).toMatchObject({ source: 'admin', leftAt: null });
      expect(await memberRow(HELPER_BOT)).toBeNull();
      expect(await prisma.user.findUnique({ where: { tgId: BigInt(MARTA.id) } })).toMatchObject({
        username: 't28_marta',
        firstName: 'Марта',
      });
      expect(await prisma.user.findUnique({ where: { tgId: BigInt(HELPER_BOT.id) } })).toBeNull();
    });

    it('адмін, що не писав, отримує нагадування через @username', async () => {
      await push({ message: command('/remind @t28_marta +10m Звіт') });
      const reminder = await onlyReminder();
      expect(reminder?.assigneeId).toBe(BigInt(MARTA.id));
      await prisma.reminder.deleteMany({ where: { chatId: BigInt(CHAT) } });
    });

    it('збій getChatAdministrators – лише лог, режим чату не змінюється', async () => {
      const bot = app.get(BotService);
      telegram.on('getChatAdministrators', () => {
        throw new FakeApiError(400, 'Bad Request: chat not found');
      });
      try {
        await bot.recheckChats();
        expect(telegram.callsOf('getChatAdministrators')).toHaveLength(1);
        expect(bot.isSaveOnly(CHAT)).toBe(false);
        expect(telegram.callsOf('sendMessage')).toEqual([]);
        expect(await memberRow(MARTA)).toMatchObject({ source: 'admin', leftAt: null });
      } finally {
        telegram.on('getChatAdministrators', (p) => (p.chat_id === CHAT ? admins() : []));
      }
    });
  });

  describe('вступ і вихід', () => {
    it('chat_member: вступ додає учасника, kicked ставить left_at', async () => {
      await push(chatMemberUpdate(CHAT, NEWBIE, 'member'));
      expect(await memberRow(NEWBIE)).toMatchObject({ source: 'join', leftAt: null });

      await push({ message: command('/remind @t28_newbie +10m Привітатися') });
      expect((await onlyReminder())?.assigneeId).toBe(BigInt(NEWBIE.id));
      await prisma.reminder.deleteMany({ where: { chatId: BigInt(CHAT) } });

      await push(chatMemberUpdate(CHAT, NEWBIE, 'kicked', { until_date: 0 }));
      expect((await memberRow(NEWBIE))?.leftAt).toBeInstanceOf(Date);
      await push({ message: command('/remind @t28_newbie +10m Привітатися') });
      expect(lastSent()).toBe(uk.reminders.unknownUser('t28_newbie'));
    });

    it('chat_member: restricted без is_member – вихід; ботів не пишемо', async () => {
      await push(chatMemberUpdate(CHAT, LEAVER, 'member'));
      await push(chatMemberUpdate(CHAT, LEAVER, 'restricted', { is_member: false }));
      expect((await memberRow(LEAVER))?.leftAt).toBeInstanceOf(Date);
      await push(chatMemberUpdate(CHAT, HELPER_BOT, 'member'));
      expect(await memberRow(HELPER_BOT)).toBeNull();
    });

    it('сервісні new_chat_members і left_chat_member у General', async () => {
      await prisma.chatMember.deleteMany({ where: { userId: BigInt(LEAVER.id) } });
      await push({
        message: groupMessage({
          chatId: CHAT,
          text: null,
          from: LEAVER,
          extra: { new_chat_members: [LEAVER, HELPER_BOT] },
        }),
      });
      expect(await memberRow(LEAVER)).toMatchObject({ source: 'join', leftAt: null });
      expect(await memberRow(HELPER_BOT)).toBeNull();

      await push({
        message: groupMessage({
          chatId: CHAT,
          text: null,
          from: LEAVER,
          extra: { left_chat_member: LEAVER },
        }),
      });
      expect((await memberRow(LEAVER))?.leftAt).toBeInstanceOf(Date);
      // Сервісні повідомлення в журнал не пишемо.
      expect(
        await prisma.message.count({ where: { chatId: BigInt(CHAT), fromId: BigInt(LEAVER.id) } }),
      ).toBe(0);
    });

    it('ті самі події з чату поза allowlist – нічого в БД', async () => {
      await push(
        chatMemberUpdate(OUTSIDE, SECRET, 'member'),
        {
          message: groupMessage({
            chatId: OUTSIDE,
            text: null,
            from: SECRET,
            extra: { new_chat_members: [SECRET] },
          }),
        },
        {
          message: groupMessage({
            chatId: OUTSIDE,
            text: null,
            from: SECRET,
            extra: { left_chat_member: SECRET },
          }),
        },
      );
      expect(await prisma.chatMember.count({ where: { chatId: BigInt(OUTSIDE) } })).toBe(0);
      expect(await prisma.user.findUnique({ where: { tgId: BigInt(SECRET.id) } })).toBeNull();
    });
  });

  describe('згадка без username (text_mention)', () => {
    const mention = (
      offset: number,
      user: User,
      length = user.first_name.length,
    ): MessageEntity => ({
      type: 'text_mention',
      offset,
      length,
      user,
    });

    it('у топіку з конфігу – людина в users і виконавець /remind', async () => {
      await push({
        message: groupMessage({
          chatId: CHAT,
          threadId: SALES,
          text: 'Оксана, глянь договір',
          from: IVAN,
          extra: { entities: [mention(0, OKSANA)] },
        }),
      });
      expect(await prisma.user.findUnique({ where: { tgId: BigInt(OKSANA.id) } })).toMatchObject({
        username: null,
        firstName: 'Оксана',
      });

      await push({
        message: command('/remind Оксана +10m Договір для Оксана', [mention(8, OKSANA)]),
      });
      const reminder = await onlyReminder();
      expect(reminder).toMatchObject({ assigneeId: BigInt(OKSANA.id), text: 'Договір для Оксана' });
      // Членство підтвердив getChatMember.
      expect(await memberRow(OKSANA)).toMatchObject({ source: 'api', leftAt: null });
      await prisma.reminder.deleteMany({ where: { chatId: BigInt(CHAT) } });
    });

    it('«нагадай» зі згадкою без @ – той самий виконавець', async () => {
      const text = 'нагадай Оксана через 10 хв подзвонити';
      await push({
        message: groupMessage({
          chatId: CHAT,
          threadId: SALES,
          text,
          from: IVAN,
          extra: { entities: [mention(8, OKSANA)] },
        }),
      });
      expect(await onlyReminder()).toMatchObject({
        assigneeId: BigInt(OKSANA.id),
        text: 'подзвонити',
      });
      await prisma.reminder.deleteMany({ where: { chatId: BigInt(CHAT) } });
    });

    it('той самий text_mention у топіку поза конфігом – нічого в БД', async () => {
      await push({
        message: groupMessage({
          chatId: CHAT,
          threadId: UNKNOWN_THREAD,
          text: 'Таємна, глянь',
          from: IVAN,
          extra: { entities: [mention(0, SECRET)] },
        }),
      });
      expect(await prisma.user.findUnique({ where: { tgId: BigInt(SECRET.id) } })).toBeNull();
      expect(await memberRow(SECRET)).toBeNull();
    });
  });

  describe('перевірка через getChatMember', () => {
    beforeAll(async () => {
      // Бачили в іншому дозволеному чаті: є в users, але не учасники цього.
      await prisma.user.createMany({
        data: [
          { tgId: BigInt(KNOWN.id), username: 't28_known', firstName: 'Олег' },
          { tgId: BigInt(GONE.id), username: 't28_gone', firstName: 'Ігор' },
        ],
      });
    });

    it('member → учасник і рядок api', async () => {
      await push({ message: command('/remind @t28_known +10m Рахунок') });
      expect((await onlyReminder())?.assigneeId).toBe(BigInt(KNOWN.id));
      expect(await memberRow(KNOWN)).toMatchObject({ source: 'api', leftAt: null });
      expect(
        telegram.callsOf('getChatMember').filter((c) => c.payload.user_id === KNOWN.id),
      ).toHaveLength(1);
      await prisma.reminder.deleteMany({ where: { chatId: BigInt(CHAT) } });
    });

    it('підтверджений через getChatMember вийшов – «не знаю», кешу «учасник» немає', async () => {
      await push(chatMemberUpdate(CHAT, KNOWN, 'left'));
      expect((await memberRow(KNOWN))?.leftAt).toBeInstanceOf(Date);
      // Після виходу БД каже «не учасник», тож бот знову питає Telegram, а не бере старе «так».
      telegram.on('getChatMember', (p) =>
        p.user_id === KNOWN.id ? { status: 'left', user: KNOWN } : chatMember(p),
      );
      try {
        await push({ message: command('/remind @t28_known +10m Рахунок') });
        expect(lastSent()).toBe(uk.reminders.unknownUser('t28_known'));
        expect(
          telegram.callsOf('getChatMember').filter((c) => c.payload.user_id === KNOWN.id),
        ).toHaveLength(1);
      } finally {
        telegram.on('getChatMember', chatMember);
      }
    });

    it('left → «не знаю» з підказкою; повтор у межах 10 хв – з кешу', async () => {
      await push({ message: command('/remind @t28_gone +10m Рахунок') });
      expect(lastSent()).toBe(uk.reminders.unknownUser('t28_gone'));
      expect(lastSent()).toContain('Я знаю лише тих, хто писав у групі або є адміном');
      expect(await memberRow(GONE)).toBeNull();

      await push({ message: command('/remind @t28_gone +10m Рахунок') });
      expect(lastSent()).toBe(uk.reminders.unknownUser('t28_gone'));
      expect(
        telegram.callsOf('getChatMember').filter((c) => c.payload.user_id === GONE.id),
      ).toHaveLength(1);
    });

    it('невідомий у users username – без запиту в Telegram', async () => {
      await push({ message: command('/remind @t28_nobody +10m Рахунок') });
      expect(lastSent()).toBe(uk.reminders.unknownUser('t28_nobody'));
      expect(telegram.callsOf('getChatMember')).toEqual([]);
    });
  });
});
