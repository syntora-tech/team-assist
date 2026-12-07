import type { INestApplication } from '@nestjs/common';
import type { User } from 'grammy/types';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { ADMIN_CACHE_MS, AdminRights } from '../../src/admin/admin-rights.service';
import { ADMIN_COMMANDS, MEMBER_COMMANDS } from '../../src/commands/bot-commands';
import { TopicsLoader } from '../../src/config/topics.loader';
import { PrismaService } from '../../src/db/prisma.service';
import { uk } from '../../src/i18n/uk';
import { createTestApp } from '../helpers/app';
import {
  type ApiCall,
  BOT_ID,
  BOT_USER,
  FakeApiError,
  type FakeTelegram,
  groupMessage,
  supergroup,
} from '../helpers/fake-telegram';

// Окремі чати й користувачі, щоб не заважати паралельним інтеграційним тестам.
// Throttler Bot API пускає в один груповий чат 1 повідомлення на секунду і 20 на хвилину,
// тож тести прав і решта команд відповідають у різних чатах.
const GROUP = -1004444444444;
const TZ_GROUP = -1004444444445;
const CHATS = [GROUP, TZ_GROUP];
const UNKNOWN_THREAD = 6;
const ADMIN: User = { id: 7201, is_bot: false, first_name: 'Адмін', username: 't09_admin' };
const MEMBER: User = { id: 7202, is_bot: false, first_name: 'Учасник', username: 't09_member' };
const USERS = [ADMIN.id, MEMBER.id].map(BigInt);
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
    llm_excluded: true
chats:
${CHATS.map(
  (id) => `  - chat_id: ${id}
    title: Тест адмінкоманд
    threads:
      general: null
      sales: 2
      people: 3`,
).join('\n')}
`;

function chatMember(p: Record<string, unknown>): unknown {
  if (p.user_id === BOT_ID) {
    return {
      status: 'administrator',
      user: BOT_USER,
      can_be_edited: false,
      is_anonymous: false,
      can_manage_chat: true,
      can_delete_messages: true,
    };
  }
  const isAdmin = p.user_id === ADMIN.id;
  return { status: isAdmin ? 'administrator' : 'member', user: isAdmin ? ADMIN : MEMBER };
}

function command(text: string, from: User, threadId?: number, extra = {}, chatId = GROUP) {
  const name = text.split(' ')[0] ?? text;
  return groupMessage({
    chatId,
    threadId,
    text,
    from,
    extra: { entities: [{ type: 'bot_command', offset: 0, length: name.length }], ...extra },
  });
}

describe('адмінкоманди і /tz', { timeout: 15_000 }, () => {
  let app: INestApplication;
  let telegram: FakeTelegram;
  let prisma: PrismaService;
  let menuCalls: ApiCall[] = [];

  function replies(): { text: unknown; thread: unknown }[] {
    return telegram
      .callsOf('sendMessage')
      .map((call) => ({ text: call.payload.text, thread: call.payload.message_thread_id }));
  }

  async function send(...messages: ReturnType<typeof command>[]): Promise<void> {
    telegram.push(...messages.map((message) => ({ message })));
    await telegram.drain();
  }

  async function paused(chatId = GROUP): Promise<boolean> {
    const chat = await prisma.chat.findUniqueOrThrow({ where: { id: BigInt(chatId) } });
    return chat.paused;
  }

  beforeAll(async () => {
    ({ app, telegram } = await createTestApp({ ALLOWED_CHAT_IDS: CHATS.join(',') }));
    telegram.on('getChatMember', chatMember);
    await app.init();
    prisma = app.get(PrismaService);
    await app.get(TopicsLoader).load(TOPICS_YAML);
    await telegram.waitForPolling();
    menuCalls = telegram.callsOf('setMyCommands');
  });

  afterAll(async () => {
    const chatIds = CHATS.map(BigInt);
    await prisma.message.deleteMany({ where: { chatId: { in: chatIds } } });
    await prisma.user.deleteMany({ where: { tgId: { in: USERS } } });
    await prisma.topic.deleteMany({ where: { chatId: { in: chatIds } } });
    await prisma.chat.deleteMany({ where: { id: { in: chatIds } } });
    await app.close();
  });

  beforeEach(async () => {
    await prisma.message.deleteMany({ where: { chatId: { in: CHATS.map(BigInt) } } });
    await prisma.user.deleteMany({ where: { tgId: { in: USERS } } });
    await prisma.chat.update({ where: { id: BigInt(GROUP) }, data: { paused: false } });
    telegram.calls.length = 0;
  });

  it('на старті публікує меню команд для учасників і адмінів', () => {
    expect(menuCalls.map((call) => call.payload)).toEqual([
      { commands: MEMBER_COMMANDS, scope: { type: 'all_group_chats' } },
      { commands: ADMIN_COMMANDS, scope: { type: 'all_chat_administrators' } },
    ]);
    expect(ADMIN_COMMANDS.map((c) => c.command)).toEqual([
      'move',
      'remind',
      'todo',
      'tz',
      'delivery',
      'digest',
      'help',
      'topics',
      'bot',
    ]);
    for (const c of ADMIN_COMMANDS) {
      expect(c.description.length).toBeGreaterThan(0);
      expect(c.description.length).toBeLessThanOrEqual(256);
    }
  });

  describe('права', () => {
    it('не-адмін: /bot pause → відмова, пауза не змінюється', async () => {
      await send(command('/bot pause', MEMBER, 2));
      expect(replies()).toEqual([{ text: uk.commands.adminOnly, thread: 2 }]);
      expect(await paused()).toBe(false);
    });

    it('не-адмін: /topics → відмова без списку топіків', async () => {
      await send(command('/topics', MEMBER));
      expect(replies()).toEqual([{ text: uk.commands.adminOnly, thread: undefined }]);
    });

    it('адмін: /bot pause і /bot resume перемикають chats.paused', async () => {
      await send(command('/bot pause', ADMIN));
      expect(await paused()).toBe(true);
      await send(command('/bot resume', ADMIN));
      expect(await paused()).toBe(false);
      expect(replies().map((r) => r.text)).toEqual([
        uk.commands.bot.paused,
        uk.commands.bot.resumed,
      ]);
    });

    it('адмін: /bot без дії або з невідомою дією → підказка', async () => {
      await send(command('/bot', ADMIN), command('/bot stop', ADMIN));
      expect(replies().map((r) => r.text)).toEqual([uk.commands.bot.usage, uk.commands.bot.usage]);
      expect(await paused()).toBe(false);
    });

    it('анонімний адмін (від імені групи) – адмін без getChatMember', async () => {
      await send(command('/bot pause', ADMIN, undefined, { sender_chat: supergroup(GROUP) }));
      expect(await paused()).toBe(true);
      expect(telegram.callsOf('getChatMember')).toHaveLength(0);
    });

    it('права кешуються в users на 10 хв, потім перевіряються знову', async () => {
      const rights = app.get(AdminRights);
      const start = Date.now();
      try {
        rights.now = () => start;
        await send(command('/bot pause', MEMBER), command('/topics', MEMBER));
        expect(telegram.callsOf('getChatMember')).toHaveLength(1);
        const user = await prisma.user.findUniqueOrThrow({ where: { tgId: BigInt(MEMBER.id) } });
        expect(user).toMatchObject({ isAdmin: false, adminCheckedAt: new Date(start) });

        rights.now = () => start + ADMIN_CACHE_MS + 1;
        await send(command('/topics', MEMBER));
        expect(telegram.callsOf('getChatMember')).toHaveLength(2);
      } finally {
        rights.now = () => Date.now();
      }
    });

    it('getChatMember впав → відмова, результат не кешується', async () => {
      telegram.on('getChatMember', () => {
        throw new FakeApiError(400, 'Bad Request: user not found');
      });
      try {
        await send(command('/bot pause', ADMIN));
        expect(replies().map((r) => r.text)).toEqual([uk.commands.adminOnly]);
        expect(await paused()).toBe(false);
        const user = await prisma.user.findUnique({ where: { tgId: BigInt(ADMIN.id) } });
        expect(user?.adminCheckedAt ?? null).toBeNull();
      } finally {
        telegram.on('getChatMember', chatMember);
      }
    });
  });

  it('/topics: key, thread_id, llm_excluded і позначка для топіків без повідомлень', async () => {
    await send(groupMessage({ chatId: TZ_GROUP, threadId: 2, text: 'лід', from: MEMBER }));
    await send(command('/topics', ADMIN, 3, {}, TZ_GROUP));

    const [reply] = replies();
    expect(reply?.thread).toBe(3);
    const unseen = 'не бачив жодного повідомлення з цим thread_id';
    expect(String(reply?.text).split('\n')).toEqual([
      uk.commands.topics.header,
      `• general – General, thread_id: null (General), llm_excluded: ні, ${unseen}`,
      '• sales – Продажі, thread_id: 2, llm_excluded: ні',
      // Сама команда /topics у топіку people не рахується.
      `• people – Люди й договори, thread_id: 3, llm_excluded: так, ${unseen}`,
    ]);
  });

  describe('/tz', () => {
    it('без аргументу – дефолт Europe/Kyiv', async () => {
      await send(command('/tz', MEMBER, undefined, {}, TZ_GROUP));
      expect(replies().map((r) => r.text)).toEqual([uk.commands.tz.defaultZone('Europe/Kyiv')]);
    });

    it('валідна зона зберігається і показується', async () => {
      await send(
        command('/tz Europe/Lisbon', MEMBER, 2, {}, TZ_GROUP),
        command('/tz', MEMBER, 2, {}, TZ_GROUP),
      );
      expect(replies()).toEqual([
        { text: uk.commands.tz.set('Europe/Lisbon'), thread: 2 },
        { text: uk.commands.tz.current('Europe/Lisbon'), thread: 2 },
      ]);
      const user = await prisma.user.findUniqueOrThrow({ where: { tgId: BigInt(MEMBER.id) } });
      expect(user.timezone).toBe('Europe/Lisbon');
    });

    it('невалідна зона – помилка, збережена зона не змінюється', async () => {
      await send(
        command('/tz Europe/Berlin', MEMBER, undefined, {}, TZ_GROUP),
        command('/tz Mars/Base', MEMBER, undefined, {}, TZ_GROUP),
      );
      await send(command('/tz +03:00', MEMBER, undefined, {}, TZ_GROUP));
      expect(replies().map((r) => r.text)).toEqual([
        uk.commands.tz.set('Europe/Berlin'),
        uk.commands.tz.invalid,
        uk.commands.tz.invalid,
      ]);
      const user = await prisma.user.findUniqueOrThrow({ where: { tgId: BigInt(MEMBER.id) } });
      expect(user.timezone).toBe('Europe/Berlin');
    });

    it('кожен задає зону лише собі', async () => {
      await send(command('/tz Europe/Lisbon', MEMBER, undefined, {}, TZ_GROUP));
      const admin = await prisma.user.findUnique({ where: { tgId: BigInt(ADMIN.id) } });
      expect(admin?.timezone ?? null).toBeNull();
    });
  });

  it('у топіку поза конфігом команди не працюють і нічого не пишуть у БД', async () => {
    await send(
      command('/tz Europe/Lisbon', ADMIN, UNKNOWN_THREAD, {}, TZ_GROUP),
      command('/bot pause', ADMIN, UNKNOWN_THREAD, {}, TZ_GROUP),
      command('/topics', ADMIN, UNKNOWN_THREAD, {}, TZ_GROUP),
    );
    expect(telegram.callsOf('sendMessage')).toHaveLength(0);
    expect(telegram.callsOf('getChatMember')).toHaveLength(0);
    expect(await paused(TZ_GROUP)).toBe(false);
    expect(await prisma.user.count({ where: { tgId: { in: USERS } } })).toBe(0);
    expect(await prisma.message.count({ where: { chatId: BigInt(TZ_GROUP) } })).toBe(0);
  });
});
