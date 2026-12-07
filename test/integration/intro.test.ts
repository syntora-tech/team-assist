import type { INestApplication } from '@nestjs/common';
import type { User } from 'grammy/types';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { TopicsLoader } from '../../src/config/topics.loader';
import { PrismaService } from '../../src/db/prisma.service';
import { uk } from '../../src/i18n/uk';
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

// Свої чати й користувачі (T20.1), щоб не заважати паралельним інтеграційним тестам.
// Throttler Bot API: 1 повідомлення/с і 20/хв на груповий чат – сценарії в різних чатах.
const INTRO_GROUP = -1002120202030;
const SAVE_ONLY_GROUP = -1002120202031;
const GREET_GROUP = -1002120202032;
const FOREIGN_GROUP = -1002120202039;
const CHATS = [INTRO_GROUP, SAVE_ONLY_GROUP, GREET_GROUP];
const UNKNOWN_THREAD = 6;
const ADDER: User = { id: 8301, is_bot: false, first_name: 'Адмін', username: 't201_admin' };
const OLDTIMER: User = { id: 8302, is_bot: false, first_name: 'Старожил', username: 't201_old' };
const NEWBIE: User = { id: 8303, is_bot: false, first_name: 'Новенька', username: 't201_new' };
const USERS = [ADDER, OLDTIMER, NEWBIE].map((u) => BigInt(u.id));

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
${CHATS.map(
  (id) => `  - chat_id: ${id}
    title: Тест T20.1
    threads:
      general: null
      sales: 2
      people: 3`,
).join('\n')}
`;

let restoredIds = 910_000;

function chatMember(p: Record<string, unknown>): unknown {
  if (p.user_id === BOT_ID) {
    return p.chat_id === SAVE_ONLY_GROUP
      ? { status: 'member', user: BOT_USER }
      : { status: 'administrator', user: BOT_USER, can_delete_messages: true };
  }
  return { status: 'member', user: ADDER };
}

type Status = 'left' | 'kicked' | 'member' | 'administrator';

function botStatus(chatId: number, from: Status, to: Status) {
  const member = (status: Status) =>
    status === 'administrator'
      ? { status, user: BOT_USER, can_delete_messages: true }
      : { status, user: BOT_USER };
  return {
    my_chat_member: {
      chat: supergroup(chatId),
      from: ADDER,
      date: Math.floor(Date.now() / 1000),
      old_chat_member: member(from),
      new_chat_member: member(to),
    },
  };
}

describe('вступ бота (T20.1)', { timeout: 30_000 }, () => {
  let app: INestApplication;
  let telegram: FakeTelegram;
  let prisma: PrismaService;

  function sent(): { chat: unknown; text: unknown; thread: unknown; parseMode: unknown }[] {
    return telegram.callsOf('sendMessage').map((call) => ({
      chat: call.payload.chat_id,
      text: call.payload.text,
      thread: call.payload.message_thread_id,
      parseMode: call.payload.parse_mode,
    }));
  }

  async function push(...updates: Record<string, unknown>[]): Promise<void> {
    telegram.push(...updates);
    await telegram.drain();
  }

  async function introSentAt(chatId: number): Promise<Date | null | undefined> {
    const chat = await prisma.chat.findUnique({ where: { id: BigInt(chatId) } });
    return chat?.introSentAt;
  }

  async function cleanup(): Promise<void> {
    const chatIds = [...CHATS, FOREIGN_GROUP].map(BigInt);
    await prisma.chatGreeting.deleteMany({ where: { chatId: { in: chatIds } } });
    await prisma.message.deleteMany({ where: { chatId: { in: chatIds } } });
    await prisma.user.deleteMany({ where: { tgId: { in: USERS } } });
  }

  beforeAll(async () => {
    ({ app, telegram } = await createTestApp(
      { ALLOWED_CHAT_IDS: CHATS.join(',') },
      undefined,
      undefined,
      { greetings: true, intro: true },
    ));
    telegram.on('getChatMember', chatMember);
    await app.init();
    prisma = app.get(PrismaService);
    await app.get(TopicsLoader).load(TOPICS_YAML);
    await telegram.waitForPolling();
  });

  afterAll(async () => {
    await cleanup();
    const chatIds = CHATS.map(BigInt);
    await prisma.topic.deleteMany({ where: { chatId: { in: chatIds } } });
    await prisma.chat.deleteMany({ where: { id: { in: chatIds } } });
    await app.close();
  });

  beforeEach(async () => {
    await cleanup();
    await prisma.chat.updateMany({
      where: { id: { in: CHATS.map(BigInt) } },
      data: { paused: false, introSentAt: null },
    });
    telegram.calls.length = 0;
  });

  describe('вступ', () => {
    it('бота додали адміном – один вступ у General без parse_mode, позначка в БД', async () => {
      await push(botStatus(INTRO_GROUP, 'left', 'administrator'));
      expect(sent()).toEqual([
        { chat: INTRO_GROUP, text: uk.intro, thread: undefined, parseMode: undefined },
      ]);
      expect(await introSentAt(INTRO_GROUP)).toBeInstanceOf(Date);
    });

    it('повторне додавання (kicked → member, left → administrator) – вступу вже немає', async () => {
      await push(botStatus(INTRO_GROUP, 'left', 'member'));
      expect(sent()).toHaveLength(1);
      telegram.calls.length = 0;

      await push(botStatus(INTRO_GROUP, 'member', 'kicked'));
      await push(botStatus(INTRO_GROUP, 'kicked', 'member'));
      await push(botStatus(INTRO_GROUP, 'left', 'administrator'));
      expect(telegram.callsOf('sendMessage')).toHaveLength(0);
    });

    it('після рестарту позначка з БД діє: свіжий процес вступ не повторює', async () => {
      const before = new Date('2026-12-01T10:00:00Z');
      await prisma.chat.update({
        where: { id: BigInt(INTRO_GROUP) },
        data: { introSentAt: before },
      });
      await push(botStatus(INTRO_GROUP, 'left', 'administrator'));
      expect(telegram.callsOf('sendMessage')).toHaveLength(0);
      expect(await introSentAt(INTRO_GROUP)).toEqual(before);
    });

    it('інші зміни статусу бота (підвищення до адміна) – вступу немає', async () => {
      await push(botStatus(INTRO_GROUP, 'member', 'administrator'));
      expect(telegram.callsOf('sendMessage')).toHaveLength(0);
      expect(await introSentAt(INTRO_GROUP)).toBeNull();
    });

    it('бот не адмін і чат у «тільки збереження» – вступ однаково відправляється', async () => {
      const bot = app.get(BotService);
      await bot.recheckChats();
      expect(bot.isSaveOnly(SAVE_ONLY_GROUP)).toBe(true);
      telegram.calls.length = 0;

      await push(botStatus(SAVE_ONLY_GROUP, 'left', 'member'));
      expect(sent().map((m) => [m.chat, m.text])).toEqual([[SAVE_ONLY_GROUP, uk.intro]]);
    });

    it('пауза (/bot pause) вступу не заважає', async () => {
      await prisma.chat.update({ where: { id: BigInt(INTRO_GROUP) }, data: { paused: true } });
      await push(botStatus(INTRO_GROUP, 'left', 'administrator'));
      expect(sent().map((m) => m.text)).toEqual([uk.intro]);
    });

    it('чат поза ALLOWED_CHAT_IDS – нічого: ні вступу, ні запису в БД, бот виходить', async () => {
      await push(botStatus(FOREIGN_GROUP, 'left', 'administrator'));
      expect(telegram.callsOf('sendMessage')).toHaveLength(0);
      expect(telegram.callsOf('leaveChat').map((c) => c.payload.chat_id)).toEqual([FOREIGN_GROUP]);
      expect(await prisma.chat.findUnique({ where: { id: BigInt(FOREIGN_GROUP) } })).toBeNull();
    });

    it('відправка впала – позначки немає, наступне додавання дає вступ', async () => {
      telegram.on('sendMessage', () => {
        throw new FakeApiError(403, 'Forbidden: bot is not a member of the supergroup chat');
      });
      try {
        await push(botStatus(INTRO_GROUP, 'left', 'member'));
        expect(await introSentAt(INTRO_GROUP)).toBeNull();
      } finally {
        telegram.on('sendMessage', (p) => ({
          message_id: restoredIds++,
          date: Math.floor(Date.now() / 1000),
          chat: { id: p.chat_id, type: Number(p.chat_id) > 0 ? 'private' : 'supergroup' },
          text: p.text,
        }));
      }
      telegram.calls.length = 0;
      await push(botStatus(INTRO_GROUP, 'left', 'member'));
      expect(sent().map((m) => m.text)).toEqual([uk.intro]);
      expect(await introSentAt(INTRO_GROUP)).toBeInstanceOf(Date);
    });
  });

  describe('привітання після вступу', () => {
    it('до вступу бота – нікого не вітаємо', async () => {
      await push({ message: groupMessage({ chatId: GREET_GROUP, text: 'привіт', from: NEWBIE }) });
      expect(telegram.callsOf('sendMessage')).toHaveLength(0);
    });

    it('старий учасник (писав до вступу) – без привітання; новий – з привітанням', async () => {
      await push({
        message: groupMessage({ chatId: GREET_GROUP, text: 'ми тут давно', from: OLDTIMER }),
      });
      await push(botStatus(GREET_GROUP, 'left', 'administrator'));
      expect(sent().map((m) => m.text)).toEqual([uk.intro]);
      telegram.calls.length = 0;

      await push({
        message: groupMessage({ chatId: GREET_GROUP, threadId: 2, text: 'ок', from: OLDTIMER }),
      });
      expect(telegram.callsOf('sendMessage')).toHaveLength(0);

      await push({ message: groupMessage({ chatId: GREET_GROUP, text: 'привіт', from: NEWBIE }) });
      expect(sent().map((m) => m.text)).toEqual([uk.greeting]);
    });

    it('повідомлення з топіка поза конфігом до вступу не рахується і в БД не потрапляє', async () => {
      await push({
        message: groupMessage({
          chatId: GREET_GROUP,
          threadId: UNKNOWN_THREAD,
          text: 'NDA клієнта',
          from: NEWBIE,
        }),
      });
      expect(await prisma.message.count({ where: { chatId: BigInt(GREET_GROUP) } })).toBe(0);
      await push(botStatus(GREET_GROUP, 'left', 'administrator'));
      expect(await prisma.chatGreeting.count({ where: { chatId: BigInt(GREET_GROUP) } })).toBe(0);
    });
  });
});

describe('uk.intro', () => {
  it('без довгого тире й без блоку «Що я бачу»; закінчується керуванням', () => {
    expect(uk.intro).not.toContain('—');
    expect(uk.intro).not.toContain('Що я бачу');
    expect(uk.intro).not.toContain('Claude API');
    for (const part of ['/remind @olena', '[Так] / [Ні]', 'обом після її «ок» чи 👍']) {
      expect(uk.intro).toContain(part);
    }
    expect(uk.intro.split('\n').at(-1)).toBe(
      '⚙️ Як керувати: /help – усе з прикладами, /todo – мої нагадування, /tz – таймзона, якщо ви не в Києві. Заважаю – адмін пише /bot pause.',
    );
  });
});
