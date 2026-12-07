import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { WhatsNewAnnouncer } from '../../src/commands/whats-new';
import { TopicsLoader } from '../../src/config/topics.loader';
import { PrismaService } from '../../src/db/prisma.service';
import { uk, type WhatsNewEntry } from '../../src/i18n/uk';
import { BotService } from '../../src/telegram/bot.service';
import { createTestApp } from '../helpers/app';
import {
  BOT_USER,
  FakeApiError,
  FakeTelegram,
  groupMessage,
  supergroup,
} from '../helpers/fake-telegram';

// Свої чати (T29), щоб не заважати паралельним інтеграційним тестам.
// Throttler Bot API: 1 повідомлення/с на груповий чат – сценарії в різних чатах.
const MAIN_GROUP = -1002929292901;
const PAUSE_GROUP = -1002929292902;
const NO_INTRO_GROUP = -1002929292903;
const FRESH_GROUP = -1002929292904;
// Є в config/topics.yaml (рядок у БД), але не в ALLOWED_CHAT_IDS.
const FOREIGN_GROUP = -1002929292909;
const CHATS = [MAIN_GROUP, PAUSE_GROUP, NO_INTRO_GROUP, FRESH_GROUP];
const ALL_CHATS = [...CHATS, FOREIGN_GROUP];
const ADDER = { id: 8401, is_bot: false, first_name: 'Адмін' };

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
${ALL_CHATS.map(
  (id) => `  - chat_id: ${id}
    title: Тест T29
    threads:
      general: null
      sales: 2`,
).join('\n')}
`;

const A: WhatsNewEntry = { id: 'TA', title: '🅰️ Можливість А', text: 'Робить А. Приклад: /a' };
const B: WhatsNewEntry = { id: 'TB', title: '🅱️ Можливість Б', text: 'Робить Б. Приклад: /b' };
const C: WhatsNewEntry = { id: 'TC', title: '©️ Можливість В', text: 'Робить В. Приклад: /c' };

let restoredIds = 929_000;

/**
 * Міграція T29 «вступ для груп, де бот уже працював», обмежена чатами тесту: паралельні тести
 * мають свої чати без вступу.
 */
function backfillIntroSql(chatIds: number[]): string[] {
  const sql = readFileSync(
    join(__dirname, '../../prisma/migrations/20261202210100_t29_backfill_intro/migration.sql'),
    'utf8',
  );
  const only = `"id" IN (${chatIds.join(',')})`;
  return sql
    .replace(/^--.*$/gm, '')
    .replace('WHERE c."intro_sent_at" IS NULL', `WHERE c.${only} AND c."intro_sent_at" IS NULL`)
    .replace('WHERE "intro_sent_at" IS NULL', `WHERE ${only} AND "intro_sent_at" IS NULL`)
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

function okSendMessage(p: Record<string, unknown>): unknown {
  return {
    message_id: restoredIds++,
    date: Math.floor(Date.now() / 1000),
    chat: { id: p.chat_id, type: 'supergroup' },
    text: p.text,
  };
}

describe('«Що нового» після оновлень (T29)', { timeout: 30_000 }, () => {
  let app: INestApplication;
  let telegram: FakeTelegram;
  let prisma: PrismaService;
  let announcer: WhatsNewAnnouncer;

  function sent(): { chat: unknown; text: unknown; thread: unknown; parseMode: unknown }[] {
    return telegram.callsOf('sendMessage').map((call) => ({
      chat: call.payload.chat_id,
      text: call.payload.text,
      thread: call.payload.message_thread_id,
      parseMode: call.payload.parse_mode,
    }));
  }

  async function marks(chatId: number): Promise<string[]> {
    const rows = await prisma.chatAnnouncement.findMany({
      where: { chatId: BigInt(chatId) },
      orderBy: { entryId: 'asc' },
    });
    return rows.map((row) => row.entryId);
  }

  /** Рестарт процесу для оголошення: те саме, що робить хук після старту polling. */
  async function restart(entries: readonly WhatsNewEntry[]): Promise<void> {
    announcer.entries = entries;
    await announcer.announceAll();
  }

  beforeAll(async () => {
    ({ app, telegram } = await createTestApp(
      { ALLOWED_CHAT_IDS: CHATS.join(',') },
      undefined,
      undefined,
      { whatsNew: true, intro: true },
    ));
    announcer = app.get(WhatsNewAnnouncer);
    // На першому старті записів немає: чати й позначки готує кожен тест.
    announcer.entries = [];
    await app.init();
    prisma = app.get(PrismaService);
    await app.get(TopicsLoader).load(TOPICS_YAML);
    await app.get(BotService).started();
  });

  afterAll(async () => {
    const chatIds = ALL_CHATS.map(BigInt);
    await prisma.topic.deleteMany({ where: { chatId: { in: chatIds } } });
    await prisma.chat.deleteMany({ where: { id: { in: chatIds } } });
    await app.close();
  });

  beforeEach(async () => {
    const chatIds = ALL_CHATS.map(BigInt);
    await prisma.chatAnnouncement.deleteMany({ where: { chatId: { in: chatIds } } });
    await prisma.chat.updateMany({
      where: { id: { in: chatIds } },
      data: { paused: false, introSentAt: new Date('2026-12-01T10:00:00Z') },
    });
    telegram.on('sendMessage', okSendMessage);
    telegram.calls.length = 0;
  });

  it('два неоголошені записи – одне повідомлення в General з обома і /help наприкінці', async () => {
    await prisma.chat.updateMany({
      where: { id: { not: BigInt(MAIN_GROUP) }, AND: { id: { in: ALL_CHATS.map(BigInt) } } },
      data: { introSentAt: null },
    });
    await restart([A, B]);

    const expected = [
      uk.whatsNewHeader,
      '',
      A.title,
      A.text,
      '',
      B.title,
      B.text,
      '',
      uk.whatsNewFooter,
    ].join('\n');
    expect(sent()).toEqual([
      { chat: MAIN_GROUP, text: expected, thread: undefined, parseMode: undefined },
    ]);
    expect(await marks(MAIN_GROUP)).toEqual(['TA', 'TB']);
  });

  it('повторний старт – нічого; новий запис після рестарту – лише він', async () => {
    await restart([A, B]);
    expect(telegram.callsOf('sendMessage')).toHaveLength(CHATS.length);
    telegram.calls.length = 0;

    await restart([A, B]);
    expect(telegram.callsOf('sendMessage')).toHaveLength(0);

    await restart([A, B, C]);
    const texts = sent()
      .filter((m) => m.chat === MAIN_GROUP)
      .map((m) => m.text);
    expect(texts).toEqual([uk.whatsNewMessage([C])]);
    expect(texts[0]).not.toContain(A.title);
    expect(await marks(MAIN_GROUP)).toEqual(['TA', 'TB', 'TC']);
  });

  it('записів немає – нічого', async () => {
    await restart([]);
    expect(telegram.callsOf('sendMessage')).toHaveLength(0);
    expect(await marks(MAIN_GROUP)).toEqual([]);
  });

  it('пауза – нічого й позначок немає; після resume і рестарту – оголошення', async () => {
    await prisma.chat.update({ where: { id: BigInt(PAUSE_GROUP) }, data: { paused: true } });
    await restart([A]);
    expect(sent().filter((m) => m.chat === PAUSE_GROUP)).toEqual([]);
    expect(await marks(PAUSE_GROUP)).toEqual([]);

    await prisma.chat.update({ where: { id: BigInt(PAUSE_GROUP) }, data: { paused: false } });
    telegram.calls.length = 0;
    await restart([A]);
    expect(sent().filter((m) => m.chat === PAUSE_GROUP)).toEqual([
      { chat: PAUSE_GROUP, text: uk.whatsNewMessage([A]), thread: undefined, parseMode: undefined },
    ]);
    expect(await marks(PAUSE_GROUP)).toEqual(['TA']);
  });

  it('чат без вступу – оголошення немає, записи позначені', async () => {
    await prisma.chat.update({
      where: { id: BigInt(NO_INTRO_GROUP) },
      data: { introSentAt: null },
    });
    await restart([A, B]);
    expect(sent().filter((m) => m.chat === NO_INTRO_GROUP)).toEqual([]);
    expect(await marks(NO_INTRO_GROUP)).toEqual(['TA', 'TB']);
  });

  it('вступ позначає всі поточні записи – наступний старт про них не пише', async () => {
    await prisma.chat.update({
      where: { id: BigInt(NO_INTRO_GROUP) },
      data: { introSentAt: null },
    });
    announcer.entries = [A, B];
    telegram.push({
      my_chat_member: {
        chat: supergroup(NO_INTRO_GROUP),
        from: ADDER,
        date: Math.floor(Date.now() / 1000),
        old_chat_member: { status: 'left', user: BOT_USER },
        new_chat_member: { status: 'administrator', user: BOT_USER, can_delete_messages: true },
      },
    });
    await telegram.drain();
    expect(sent().map((m) => [m.chat, m.text])).toEqual([[NO_INTRO_GROUP, uk.intro]]);
    expect(await marks(NO_INTRO_GROUP)).toEqual(['TA', 'TB']);

    telegram.calls.length = 0;
    await restart([A, B]);
    expect(sent().filter((m) => m.chat === NO_INTRO_GROUP)).toEqual([]);
  });

  it('міграція: вступ позначено лише там, де бот уже працював; далі – оголошення, не вступ', async () => {
    const writer = { id: 8402, is_bot: false, first_name: 'Старожил' };
    await prisma.chat.updateMany({
      where: { id: { in: [BigInt(PAUSE_GROUP), BigInt(NO_INTRO_GROUP)] } },
      data: { introSentAt: null },
    });
    telegram.push({
      message: groupMessage({ chatId: PAUSE_GROUP, text: 'давно тут', from: writer }),
    });
    await telegram.drain();
    try {
      const statements = backfillIntroSql([PAUSE_GROUP, NO_INTRO_GROUP]);
      expect(statements).toHaveLength(2);
      for (const statement of statements) {
        await prisma.$executeRawUnsafe(statement);
      }
      const chats = await prisma.chat.findMany({
        where: { id: { in: [BigInt(PAUSE_GROUP), BigInt(NO_INTRO_GROUP)] } },
      });
      const intro = new Map(chats.map((c) => [Number(c.id), c.introSentAt]));
      expect(intro.get(PAUSE_GROUP)).toBeInstanceOf(Date);
      expect(intro.get(NO_INTRO_GROUP)).toBeNull();
      const greeted = await prisma.chatGreeting.findMany({
        where: { chatId: BigInt(PAUSE_GROUP) },
      });
      expect(greeted.map((g) => Number(g.userId))).toEqual([writer.id]);

      telegram.calls.length = 0;
      await restart([A]);
      expect(
        sent()
          .filter((m) => m.chat === PAUSE_GROUP)
          .map((m) => m.text),
      ).toEqual([uk.whatsNewMessage([A])]);
      expect(sent().filter((m) => m.chat === NO_INTRO_GROUP)).toEqual([]);
    } finally {
      const chatIds = [BigInt(PAUSE_GROUP), BigInt(NO_INTRO_GROUP)];
      await prisma.chatGreeting.deleteMany({ where: { chatId: { in: chatIds } } });
      await prisma.message.deleteMany({ where: { chatId: { in: chatIds } } });
      await prisma.user.deleteMany({ where: { tgId: BigInt(writer.id) } });
    }
  });

  it('збій відправки – без позначок, лише цей чат; наступний старт – оголошення', async () => {
    telegram.on('sendMessage', (p) => {
      if (p.chat_id === MAIN_GROUP) {
        throw new FakeApiError(403, 'Forbidden: bot is not a member of the supergroup chat');
      }
      return okSendMessage(p);
    });
    await restart([A]);
    expect(await marks(MAIN_GROUP)).toEqual([]);
    expect(await marks(FRESH_GROUP)).toEqual(['TA']);

    telegram.on('sendMessage', okSendMessage);
    telegram.calls.length = 0;
    await restart([A]);
    expect(sent().map((m) => m.chat)).toEqual([MAIN_GROUP]);
    expect(await marks(MAIN_GROUP)).toEqual(['TA']);
  });

  it('чат поза ALLOWED_CHAT_IDS – нічого: ні повідомлення, ні запису в БД', async () => {
    await restart([A]);
    expect(sent().map((m) => m.chat)).not.toContain(FOREIGN_GROUP);
    expect(await marks(FOREIGN_GROUP)).toEqual([]);
  });
});

describe('«Що нового» на старті застосунку (T29)', { timeout: 30_000 }, () => {
  it('після старту polling – оголошення; свіжий процес – повтору немає', async () => {
    const chatIds = [BigInt(FRESH_GROUP)];
    const start = async () => {
      const telegram = new FakeTelegram();
      let pollingAtSend: boolean | undefined;
      const { app } = await createTestApp(
        { ALLOWED_CHAT_IDS: String(FRESH_GROUP) },
        telegram,
        undefined,
        { whatsNew: true },
      );
      telegram.on('sendMessage', (p) => {
        pollingAtSend = app.get(BotService).isPolling();
        return okSendMessage(p);
      });
      app.get(WhatsNewAnnouncer).entries = [A, B];
      await app.init();
      await app.get(BotService).started();
      const texts = telegram.callsOf('sendMessage').map((c) => c.payload.text);
      await app.close();
      return { texts, pollingAtSend };
    };

    const { app: setup } = await createTestApp({ ALLOWED_CHAT_IDS: String(FRESH_GROUP) });
    await setup.init();
    const prisma = setup.get(PrismaService);
    await setup.get(TopicsLoader).load(TOPICS_YAML);
    await prisma.chatAnnouncement.deleteMany({ where: { chatId: { in: chatIds } } });
    await prisma.chat.update({
      where: { id: BigInt(FRESH_GROUP) },
      data: { paused: false, introSentAt: new Date('2026-12-01T10:00:00Z') },
    });
    try {
      const first = await start();
      expect(first.texts).toEqual([uk.whatsNewMessage([A, B])]);
      expect(first.pollingAtSend).toBe(true);

      const second = await start();
      expect(second.texts).toEqual([]);
    } finally {
      await prisma.topic.deleteMany({ where: { chatId: { in: ALL_CHATS.map(BigInt) } } });
      await prisma.chat.deleteMany({ where: { id: { in: ALL_CHATS.map(BigInt) } } });
      await setup.close();
    }
  });
});

describe('uk.whatsNew', () => {
  it('записи T23–T26 і T28, унікальні id, коротке тире, без технічних слів', () => {
    expect(uk.whatsNew.map((entry) => entry.id)).toEqual(['T23', 'T24', 'T25', 'T26', 'T28']);
    const ids = new Set(uk.whatsNew.map((entry) => entry.id));
    expect(ids.size).toBe(uk.whatsNew.length);
    const all = uk.whatsNewMessage(uk.whatsNew);
    expect(all).not.toContain('—');
    for (const word of ['env', 'міграці', 'job', 'pg-boss', 'LLM']) {
      expect(all.toLowerCase()).not.toContain(word.toLowerCase());
    }
    expect(all.split('\n').at(-1)).toBe(uk.whatsNewFooter);
    expect(all.split('\n')[0]).toBe(uk.whatsNewHeader);
  });
});
