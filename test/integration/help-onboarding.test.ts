import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { INestApplication } from '@nestjs/common';
import type { User } from 'grammy/types';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { MEMBER_COMMANDS } from '../../src/commands/bot-commands';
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

// Свої чати й користувачі (T20), щоб не заважати паралельним інтеграційним тестам.
// Throttler Bot API: 1 повідомлення/с і 20/хв на груповий чат – /help і привітання в різних чатах.
const HELP_GROUP = -1002020202020;
const GREET_GROUP = -1002020202021;
const CHATS = [HELP_GROUP, GREET_GROUP];
const UNKNOWN_THREAD = 6;
const ADMIN: User = { id: 8201, is_bot: false, first_name: 'Адмін', username: 't20_admin' };
const MEMBER: User = { id: 8202, is_bot: false, first_name: 'Учасник', username: 't20_member' };
const NEWBIE: User = { id: 8203, is_bot: false, first_name: 'Новенька', username: 't20_newbie' };
const OLDTIMER: User = { id: 8204, is_bot: false, first_name: 'Старожил', username: 't20_old' };
const OTHER_BOT: User = { id: 8205, is_bot: true, first_name: 'Інший бот', username: 't20_bot' };
const ENV_ADMIN: User = { id: 8206, is_bot: false, first_name: 'Адмін з env' };
const USERS = [ADMIN, MEMBER, NEWBIE, OLDTIMER, OTHER_BOT, ENV_ADMIN].map((u) => BigInt(u.id));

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
${CHATS.map(
  (id) => `  - chat_id: ${id}
    title: Тест T20
    threads:
      general: null
      sales: 2`,
).join('\n')}
`;

let botCanDelete = true;
let restoredIds = 900_000;

function chatMember(p: Record<string, unknown>): unknown {
  if (p.user_id === BOT_ID) {
    return botCanDelete
      ? { status: 'administrator', user: BOT_USER, can_delete_messages: true }
      : { status: 'member', user: BOT_USER };
  }
  const admin = p.user_id === ADMIN.id;
  return { status: admin ? 'administrator' : 'member', user: admin ? ADMIN : MEMBER };
}

function command(text: string, from: User, chatId: number, threadId?: number, extra = {}) {
  const name = text.split(' ')[0] ?? text;
  return groupMessage({
    chatId,
    threadId,
    text,
    from,
    extra: { entities: [{ type: 'bot_command', offset: 0, length: name.length }], ...extra },
  });
}

function privateCommand(from: User, text: string) {
  return {
    message_id: 1,
    date: Math.floor(Date.now() / 1000),
    chat: { id: from.id, type: 'private', first_name: from.first_name },
    from,
    text,
    entities: [{ type: 'bot_command', offset: 0, length: text.split(' ')[0]?.length ?? 0 }],
  };
}

/** Друга частина міграції T20: позначка «привітано» всім, хто вже писав у чаті. */
function backfillSql(): string {
  const sql = readFileSync(
    join(__dirname, '../../prisma/migrations/20261202130000_t20_greetings/migration.sql'),
    'utf8',
  );
  const insert = sql.slice(sql.indexOf('INSERT INTO "chat_greetings"'));
  return insert.slice(0, insert.indexOf(';') + 1);
}

describe('/help і онбординг (T20)', { timeout: 30_000 }, () => {
  let app: INestApplication;
  let telegram: FakeTelegram;
  let prisma: PrismaService;

  function sent(): { chat: unknown; text: unknown; thread: unknown; silent: unknown }[] {
    return telegram.callsOf('sendMessage').map((call) => ({
      chat: call.payload.chat_id,
      text: call.payload.text,
      thread: call.payload.message_thread_id,
      silent: call.payload.disable_notification,
    }));
  }

  async function send(...messages: unknown[]): Promise<void> {
    telegram.push(...messages.map((message) => ({ message })));
    await telegram.drain();
  }

  async function greetedIn(chatId: number): Promise<bigint[]> {
    const rows = await prisma.chatGreeting.findMany({
      where: { chatId: BigInt(chatId), userId: { in: USERS } },
      orderBy: { userId: 'asc' },
    });
    return rows.map((row) => row.userId);
  }

  beforeAll(async () => {
    ({ app, telegram } = await createTestApp(
      { ALLOWED_CHAT_IDS: CHATS.join(','), ADMIN_TG_IDS: String(ENV_ADMIN.id) },
      undefined,
      undefined,
      { greetings: true },
    ));
    telegram.on('getChatMember', chatMember);
    await app.init();
    prisma = app.get(PrismaService);
    await app.get(TopicsLoader).load(TOPICS_YAML);
    await telegram.waitForPolling();
  });

  afterAll(async () => {
    const chatIds = CHATS.map(BigInt);
    await prisma.chatGreeting.deleteMany({ where: { chatId: { in: chatIds } } });
    await prisma.message.deleteMany({ where: { chatId: { in: chatIds } } });
    await prisma.user.deleteMany({ where: { tgId: { in: USERS } } });
    await prisma.topic.deleteMany({ where: { chatId: { in: chatIds } } });
    await prisma.chat.deleteMany({ where: { id: { in: chatIds } } });
    await app.close();
  });

  beforeEach(async () => {
    const chatIds = CHATS.map(BigInt);
    await prisma.chatGreeting.deleteMany({ where: { chatId: { in: chatIds } } });
    await prisma.message.deleteMany({ where: { chatId: { in: chatIds } } });
    await prisma.user.deleteMany({ where: { tgId: { in: USERS } } });
    await prisma.chat.updateMany({
      where: { id: { in: chatIds } },
      data: { paused: false, introSentAt: null },
    });
    telegram.calls.length = 0;
  });

  it('setMyCommands містить help', () => {
    expect(MEMBER_COMMANDS.map((c) => c.command)).toContain('help');
    const help = MEMBER_COMMANDS.find((c) => c.command === 'help');
    expect(help?.description).toBe(uk.commands.menu.help);
  });

  describe('/help', () => {
    it('учаснику – текст з uk.ts без блоку для адмінів', async () => {
      await send(command('/help', MEMBER, HELP_GROUP, 2));
      expect(sent()).toEqual([
        { chat: HELP_GROUP, text: uk.help(false), thread: 2, silent: undefined },
      ]);
      expect(uk.help(false)).not.toContain('/bot pause');
    });

    it('адміну – той самий текст з блоком для адмінів', async () => {
      await send(command('/help', ADMIN, HELP_GROUP));
      expect(sent().map((m) => m.text)).toEqual([uk.help(true)]);
      expect(uk.help(true).startsWith(uk.help(false))).toBe(true);
      expect(uk.help(true)).toContain('/bot pause');
      expect(uk.help(true)).toContain('/topics');
      expect(uk.help(true)).toContain('/stats');
    });

    it('анонімний адмін (від імені групи) – блок для адмінів', async () => {
      await send(
        command('/help', ADMIN, HELP_GROUP, undefined, { sender_chat: supergroup(HELP_GROUP) }),
      );
      expect(sent().map((m) => m.text)).toEqual([uk.help(true)]);
    });

    it('у приваті: учасник – без блоку, адмін групи і адмін з env – з блоком', async () => {
      await send(
        privateCommand(MEMBER, '/help'),
        privateCommand(ADMIN, '/help'),
        privateCommand(ENV_ADMIN, '/help'),
      );
      expect(sent().map((m) => [m.chat, m.text])).toEqual([
        [MEMBER.id, uk.help(false)],
        [ADMIN.id, uk.help(true)],
        [ENV_ADMIN.id, uk.help(true)],
      ]);
    });

    it('у приваті решта повідомлень – як раніше, звичайна фраза', async () => {
      await send(privateCommand(MEMBER, '/start'));
      expect(sent().map((m) => m.text)).toEqual([uk.privateOnly]);
    });

    it('у топіку поза конфігом – нічого: ні відповіді, ні запису в БД', async () => {
      await send(command('/help', ADMIN, HELP_GROUP, UNKNOWN_THREAD));
      expect(telegram.callsOf('sendMessage')).toHaveLength(0);
      expect(telegram.callsOf('getChatMember')).toHaveLength(0);
      expect(await prisma.message.count({ where: { chatId: BigInt(HELP_GROUP) } })).toBe(0);
    });

    it('T29: /delivery, /digest і повторювані нагадування – всім; /bot summary – лише адмінам', () => {
      for (const admin of [false, true]) {
        const help = uk.help(admin);
        expect(help).toContain('/delivery dm');
        expect(help).toContain('/digest on');
        expect(help).toContain('/remind щопонеділка о 10');
        expect(help).toContain('Скасувати серію');
      }
      expect(uk.help(true)).toContain('/bot summary off');
      expect(uk.help(false)).not.toContain('/bot summary');
    });

    it('текст – без LLM і з коротким тире', () => {
      for (const admin of [false, true]) {
        expect(uk.help(admin)).not.toContain('—');
      }
      expect(uk.greeting).not.toContain('—');
      expect(uk.greeting).toContain('/help');
    });
  });

  describe('тихе привітання', () => {
    // T20.1: вітаємо лише після вступу бота; NEWBIE до вступу в чат не писав.
    beforeEach(async () => {
      await prisma.chat.update({
        where: { id: BigInt(GREET_GROUP) },
        data: { introSentAt: new Date('2026-12-01T10:00:00Z') },
      });
    });

    it('перше повідомлення – одне привітання реплаєм з disable_notification', async () => {
      const first = groupMessage({
        chatId: GREET_GROUP,
        threadId: 2,
        text: 'привіт',
        from: NEWBIE,
      });
      await send(first);
      expect(sent()).toEqual([{ chat: GREET_GROUP, text: uk.greeting, thread: 2, silent: true }]);
      const [call] = telegram.callsOf('sendMessage');
      expect(call?.payload.reply_parameters).toMatchObject({ message_id: first.message_id });
      expect(await greetedIn(GREET_GROUP)).toEqual([BigInt(NEWBIE.id)]);
    });

    it('друге повідомлення і редагування першого – нічого', async () => {
      const first = groupMessage({ chatId: GREET_GROUP, text: 'привіт', from: NEWBIE });
      await send(first);
      telegram.calls.length = 0;

      await send(groupMessage({ chatId: GREET_GROUP, threadId: 2, text: 'ще раз', from: NEWBIE }));
      telegram.push({ edited_message: { ...first, text: 'привіт!', edit_date: first.date + 1 } });
      await telegram.drain();
      expect(telegram.callsOf('sendMessage')).toHaveLength(0);
    });

    it('позначка в БД переживає рестарт: після неї привітання немає', async () => {
      // Позначка вже в БД (наче привітали до рестарту) – свіжий процес не вітає ще раз.
      await prisma.chatGreeting.create({
        data: { chatId: BigInt(GREET_GROUP), userId: BigInt(NEWBIE.id) },
      });
      await send(groupMessage({ chatId: GREET_GROUP, text: 'я тут', from: NEWBIE }));
      expect(telegram.callsOf('sendMessage')).toHaveLength(0);
    });

    it('редагування як перше оновлення – не вітаємо і позначку не ставимо', async () => {
      const message = groupMessage({ chatId: GREET_GROUP, text: 'привіт', from: NEWBIE });
      telegram.push({ edited_message: { ...message, edit_date: message.date + 1 } });
      await telegram.drain();
      expect(telegram.callsOf('sendMessage')).toHaveLength(0);
      expect(await greetedIn(GREET_GROUP)).toEqual([]);
    });

    it('бот, команда, сервісне повідомлення, від імені чату – нічого і без позначки', async () => {
      await send(
        groupMessage({ chatId: GREET_GROUP, text: 'я бот', from: OTHER_BOT }),
        command('/tz', NEWBIE, GREET_GROUP),
        groupMessage({
          chatId: GREET_GROUP,
          text: null,
          from: NEWBIE,
          extra: {
            photo: [{ file_id: 'p', file_unique_id: 'p', width: 1, height: 1 }],
            caption: '/todo',
            caption_entities: [{ type: 'bot_command', offset: 0, length: 5 }],
          },
        }),
        groupMessage({
          chatId: GREET_GROUP,
          text: null,
          from: NEWBIE,
          extra: { new_chat_members: [NEWBIE] },
        }),
        groupMessage({
          chatId: GREET_GROUP,
          text: 'від імені групи',
          from: { id: 1087968824, is_bot: true, first_name: 'Group' },
          extra: { sender_chat: supergroup(GREET_GROUP) },
        }),
      );
      // Лише відповідь на /tz – без привітання.
      expect(sent().map((m) => m.text)).toEqual([uk.commands.tz.defaultZone('Europe/Kyiv')]);
      expect(await greetedIn(GREET_GROUP)).toEqual([]);
    });

    it('топік поза конфігом – нічого і без позначки; потім перше повідомлення в топіку з конфігу вітається', async () => {
      await send(
        groupMessage({ chatId: GREET_GROUP, threadId: UNKNOWN_THREAD, text: 'NDA', from: NEWBIE }),
      );
      expect(telegram.callsOf('sendMessage')).toHaveLength(0);
      expect(await greetedIn(GREET_GROUP)).toEqual([]);

      await send(groupMessage({ chatId: GREET_GROUP, threadId: 2, text: 'привіт', from: NEWBIE }));
      expect(sent().map((m) => m.text)).toEqual([uk.greeting]);
    });

    it('пауза (/bot pause) – не вітаємо і позначку не ставимо', async () => {
      await prisma.chat.update({ where: { id: BigInt(GREET_GROUP) }, data: { paused: true } });
      await send(groupMessage({ chatId: GREET_GROUP, text: 'привіт', from: NEWBIE }));
      expect(telegram.callsOf('sendMessage')).toHaveLength(0);
      expect(await greetedIn(GREET_GROUP)).toEqual([]);
    });

    it('режим «тільки збереження» – не вітаємо і позначку не ставимо', async () => {
      const bot = app.get(BotService);
      try {
        botCanDelete = false;
        await bot.recheckChats();
        expect(bot.isSaveOnly(GREET_GROUP)).toBe(true);
        telegram.calls.length = 0;

        await send(groupMessage({ chatId: GREET_GROUP, text: 'привіт', from: NEWBIE }));
        expect(telegram.callsOf('sendMessage')).toHaveLength(0);
        expect(await greetedIn(GREET_GROUP)).toEqual([]);
      } finally {
        botCanDelete = true;
        await bot.recheckChats();
      }
      expect(bot.isSaveOnly(GREET_GROUP)).toBe(false);
    });

    it('відправка впала – позначки немає, наступне повідомлення вітається', async () => {
      telegram.on('sendMessage', () => {
        throw new FakeApiError(400, 'Bad Request: message to be replied not found');
      });
      try {
        await send(groupMessage({ chatId: GREET_GROUP, text: 'привіт', from: NEWBIE }));
        expect(await greetedIn(GREET_GROUP)).toEqual([]);
      } finally {
        telegram.on('sendMessage', (p) => ({
          message_id: restoredIds++,
          date: Math.floor(Date.now() / 1000),
          chat: { id: p.chat_id, type: 'supergroup' },
          text: p.text,
        }));
      }
      telegram.calls.length = 0;
      await send(groupMessage({ chatId: GREET_GROUP, text: 'ще раз', from: NEWBIE }));
      expect(sent().map((m) => m.text)).toEqual([uk.greeting]);
      expect(await greetedIn(GREET_GROUP)).toEqual([BigInt(NEWBIE.id)]);
    });

    it('учасник з повідомленнями до міграції – нічого', async () => {
      // Стан до міграції: повідомлення є, позначки немає.
      await prisma.user.create({ data: { tgId: BigInt(OLDTIMER.id) } });
      await prisma.message.create({
        data: {
          chatId: BigInt(GREET_GROUP),
          messageId: 1n,
          fromId: BigInt(OLDTIMER.id),
          sentAt: new Date('2026-11-01T10:00:00Z'),
          text: 'давнє повідомлення',
        },
      });
      // Бекфіл міграції – лише для свого чату: БД спільна з паралельними тестовими файлами.
      const ownChat = `WHERE "chat_id" = ${GREET_GROUP} AND "from_id" IS NOT NULL`;
      await prisma.$executeRawUnsafe(backfillSql().replace('WHERE "from_id" IS NOT NULL', ownChat));
      expect(await greetedIn(GREET_GROUP)).toEqual([BigInt(OLDTIMER.id)]);

      await send(groupMessage({ chatId: GREET_GROUP, text: 'привіт', from: OLDTIMER }));
      expect(telegram.callsOf('sendMessage')).toHaveLength(0);
    });
  });
});
