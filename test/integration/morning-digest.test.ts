import type { INestApplication } from '@nestjs/common';
import type { User } from 'grammy/types';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { MEMBER_COMMANDS } from '../../src/commands/bot-commands';
import { DIGEST_MAX_ITEMS, MorningDigest } from '../../src/commands/morning-digest';
import { TopicsLoader } from '../../src/config/topics.loader';
import { PrismaService } from '../../src/db/prisma.service';
import type { Reminder } from '../../src/generated/prisma/client';
import { uk } from '../../src/i18n/uk';
import { messageLink, topicLink } from '../../src/reminders/format';
import { createTestApp } from '../helpers/app';
import { BOT_USER, FakeApiError, type FakeTelegram, groupMessage } from '../helpers/fake-telegram';

// T24: ранковий дайджест. Окремі чат і користувачі, щоб не заважати паралельним тестам.
const GROUP = -1005555552401;
const SALES = 2;
/** Топік, якого немає в конфігу. */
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
  - chat_id: ${GROUP}
    title: Тест T24
    timezone: Europe/Kyiv
    threads:
      general: null
      sales: ${SALES}
`;
/** Зона – з чату (Europe/Kyiv). */
const KYIV: User = { id: 8241, is_bot: false, first_name: 'Олена', username: 't24_kyiv' };
/** Зона – /tz Europe/Lisbon. */
const LISBON: User = { id: 8242, is_bot: false, first_name: 'Жоау', username: 't24_lisbon' };
/** Інший учасник для синків. */
const PEER: User = { id: 8243, is_bot: false, first_name: 'Петро', username: 't24_peer' };
const USERS = [KYIV, LISBON, PEER].map((user) => BigInt(user.id));
const BOT = BOT_USER.username;

/** Середа 02.12.2026: 9:30 у Києві (UTC+2) і 7:30 у Лісабоні (UTC+0). */
const WED_KYIV_930 = new Date('2026-12-02T07:30:00Z');
/** Та сама середа: 11:30 у Києві, 9:30 у Лісабоні. */
const WED_LISBON_930 = new Date('2026-12-02T09:30:00Z');
const SAT_KYIV_930 = new Date('2026-12-05T07:30:00Z');
const SUN_LISBON_930 = new Date('2026-12-06T09:30:00Z');

function command(text: string, from: User, threadId: number | undefined = SALES) {
  const name = text.split(' ')[0] ?? text;
  return groupMessage({
    chatId: GROUP,
    threadId,
    text,
    from,
    extra: { entities: [{ type: 'bot_command', offset: 0, length: name.length }] },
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

describe('T24: ранковий дайджест', () => {
  let app: INestApplication;
  let telegram: FakeTelegram;
  let prisma: PrismaService;
  let digest: MorningDigest;
  let nextMessageId = 70_000;
  let nextSource = 1_000;

  async function cleanup(): Promise<void> {
    await prisma.reminder.deleteMany({ where: { chatId: BigInt(GROUP) } });
    await prisma.message.deleteMany({ where: { chatId: BigInt(GROUP) } });
    await prisma.user.deleteMany({ where: { tgId: { in: USERS } } });
  }

  async function send(...messages: unknown[]): Promise<void> {
    telegram.push(...messages.map((message) => ({ message })));
    await telegram.drain();
  }

  function sent(): { chat: unknown; text: unknown }[] {
    return telegram
      .callsOf('sendMessage')
      .map((call) => ({ chat: call.payload.chat_id, text: call.payload.text }));
  }

  /** Дайджести, надіслані в особисті нашим користувачам. */
  function digests(): { chat: unknown; text: string }[] {
    return telegram
      .callsOf('sendMessage')
      .filter((call) => USERS.includes(BigInt(Number(call.payload.chat_id))))
      .map((call) => ({ chat: call.payload.chat_id, text: String(call.payload.text) }));
  }

  async function runAt(at: Date) {
    digest.now = () => at;
    return digest.run();
  }

  async function user(who: User) {
    return prisma.user.findUniqueOrThrow({ where: { tgId: BigInt(who.id) } });
  }

  async function reminder(
    data: Partial<Omit<Reminder, 'id'>> & { dueAt: Date },
  ): Promise<Reminder> {
    return prisma.reminder.create({
      data: {
        chatId: BigInt(GROUP),
        threadId: BigInt(SALES),
        sourceMessageId: BigInt(nextSource++),
        creatorId: BigInt(PEER.id),
        assigneeId: BigInt(KYIV.id),
        text: 'Звіт <клієнту>',
        status: 'scheduled',
        origin: 'command',
        ...data,
      },
    });
  }

  beforeAll(async () => {
    ({ app, telegram } = await createTestApp({ ALLOWED_CHAT_IDS: String(GROUP) }));
    await app.init();
    prisma = app.get(PrismaService);
    digest = app.get(MorningDigest);
    await app.get(TopicsLoader).load(TOPICS_YAML);
    await telegram.waitForPolling();
    telegram.on('getChatMember', (p) => ({
      status: 'member',
      user: { id: p.user_id, is_bot: false, first_name: 'x' },
    }));
  });

  beforeEach(async () => {
    await cleanup();
    telegram.calls.length = 0;
    telegram.on('sendMessage', defaultSend);
    const startedAt = new Date('2026-12-01T10:00:00Z');
    await prisma.user.createMany({
      data: [
        {
          tgId: BigInt(KYIV.id),
          username: KYIV.username ?? null,
          displayName: 'Олена',
          digest: true,
          dmStartedAt: startedAt,
        },
        {
          tgId: BigInt(LISBON.id),
          username: LISBON.username ?? null,
          displayName: 'Жоау',
          timezone: 'Europe/Lisbon',
          digest: true,
          dmStartedAt: startedAt,
        },
        { tgId: BigInt(PEER.id), username: PEER.username ?? null, displayName: 'Петро' },
      ],
    });
    // Олена писала в групі – її зона береться з чату.
    await prisma.message.create({
      data: {
        chatId: BigInt(GROUP),
        messageId: BigInt(nextMessageId++),
        threadId: BigInt(SALES),
        fromId: BigInt(KYIV.id),
        sentAt: new Date('2026-12-01T09:00:00Z'),
      },
    });
  });

  afterAll(async () => {
    await cleanup();
    await app.close();
  });

  function defaultSend(p: Record<string, unknown>) {
    return {
      message_id: nextMessageId++,
      date: Math.floor(Date.now() / 1000),
      chat: { id: p.chat_id, type: Number(p.chat_id) > 0 ? 'private' : 'supergroup' },
      text: p.text,
    };
  }

  describe('/digest', () => {
    beforeEach(async () => {
      await prisma.user.updateMany({ where: { tgId: { in: USERS } }, data: { digest: false } });
    });

    it('за замовчуванням вимкнено; /digest без аргументу показує поточне', async () => {
      await send(command('/digest', PEER));
      expect(sent()).toEqual([{ chat: GROUP, text: uk.commands.digest.current(false) }]);
    });

    it('/digest on з /start – вмикає', async () => {
      await send(command('/digest on', KYIV));
      expect(sent()).toEqual([{ chat: GROUP, text: uk.commands.digest.setOn }]);
      expect((await user(KYIV)).digest).toBe(true);
    });

    it('/digest on без /start – зберігає і просить написати /start', async () => {
      await send(command('/digest on', PEER));
      const needStart = uk.commands.digest.needStart(BOT);
      expect(sent()).toEqual([{ chat: GROUP, text: `${uk.commands.digest.setOn}\n${needStart}` }]);
      expect((await user(PEER)).digest).toBe(true);

      telegram.calls.length = 0;
      await send(command('/digest', PEER));
      expect(sent()).toEqual([
        { chat: GROUP, text: `${uk.commands.digest.current(true)}\n${needStart}` },
      ]);
    });

    it('/digest off – вимикає', async () => {
      await prisma.user.update({ where: { tgId: BigInt(KYIV.id) }, data: { digest: true } });
      await send(command('/digest off', KYIV));
      expect(sent()).toEqual([{ chat: GROUP, text: uk.commands.digest.setOff }]);
      expect((await user(KYIV)).digest).toBe(false);
    });

    it('невалідний аргумент – формат, нічого не змінено', async () => {
      await send(command('/digest maybe', KYIV));
      expect(sent()).toEqual([{ chat: GROUP, text: uk.commands.digest.usage }]);
      expect((await user(KYIV)).digest).toBe(false);
    });

    it('у приваті – так само для відомої людини', async () => {
      await send(privateCommand(KYIV, '/digest on'));
      expect(sent()).toEqual([{ chat: KYIV.id, text: uk.commands.digest.setOn }]);
      expect((await user(KYIV)).digest).toBe(true);
    });

    it('у приваті від невідомої людини – звичайна фраза привату, нічого в БД', async () => {
      const unknown: User = { id: 8244, is_bot: false, first_name: 'Хтось' };
      await send(privateCommand(unknown, '/digest on'));
      expect(sent().map((m) => m.text)).not.toContain(uk.commands.digest.setOn);
      expect(await prisma.user.findUnique({ where: { tgId: 8244n } })).toBeNull();
    });

    it('у топіку поза конфігом – нічого', async () => {
      await send(command('/digest on', KYIV, UNKNOWN_THREAD));
      expect(sent()).toEqual([]);
      expect((await user(KYIV)).digest).toBe(false);
    });

    it('/digest у меню команд', () => {
      expect(MEMBER_COMMANDS.map((c) => c.command)).toContain('digest');
    });
  });

  describe('розсилка', () => {
    it('Europe/Kyiv і Europe/Lisbon в один момент UTC: лише той, у кого зараз 9:30', async () => {
      await reminder({ assigneeId: BigInt(KYIV.id), dueAt: new Date('2026-12-02T10:00:00Z') });
      await reminder({ assigneeId: BigInt(LISBON.id), dueAt: new Date('2026-12-02T12:00:00Z') });

      expect(await runAt(WED_KYIV_930)).toEqual({ sent: 1, empty: 0, unreachable: 0 });
      expect(digests().map((d) => d.chat)).toEqual([KYIV.id]);

      telegram.calls.length = 0;
      expect(await runAt(WED_LISBON_930)).toEqual({ sent: 1, empty: 0, unreachable: 0 });
      expect(digests().map((d) => d.chat)).toEqual([LISBON.id]);
    });

    it('зміст: нагадування на сьогодні за часом у зоні, з посиланням; без LLM', async () => {
      const later = await reminder({ dueAt: new Date('2026-12-02T16:00:00Z'), text: 'Друге' });
      const first = await reminder({ dueAt: new Date('2026-12-02T08:00:00Z') });
      // Не сьогодні, не scheduled, чужі – не потрапляють.
      await reminder({ dueAt: new Date('2026-12-03T08:00:00Z'), text: 'Завтра' });
      await reminder({ dueAt: new Date('2026-12-02T09:00:00Z'), status: 'done', text: 'Готове' });
      await reminder({
        dueAt: new Date('2026-12-02T09:00:00Z'),
        assigneeId: BigInt(PEER.id),
        text: 'Чуже',
      });
      // Виконавця немає – автор.
      await reminder({
        dueAt: new Date('2026-12-02T11:00:00Z'),
        creatorId: BigInt(KYIV.id),
        assigneeId: null,
        sourceMessageId: null,
        text: 'Своє',
      });

      await runAt(WED_KYIV_930);
      const t = uk.reminders.digest;
      const link = (r: Reminder) =>
        messageLink(BigInt(GROUP), BigInt(SALES), r.sourceMessageId ?? 0n);
      expect(digests()).toEqual([
        {
          chat: KYIV.id,
          text: [
            t.title('02.12'),
            '',
            t.todayHeader,
            t.item('10:00', 'Звіт &lt;клієнту&gt;', link(first)),
            t.item('13:00', 'Своє', topicLink(BigInt(GROUP), BigInt(SALES))),
            t.item('18:00', 'Друге', link(later)),
          ].join('\n'),
        },
      ]);
      expect(telegram.callsOf('sendMessage').at(-1)?.payload.parse_mode).toBe('HTML');
    });

    it('синки, що чекають згоди, – для обох учасників', async () => {
      const sync = await reminder({
        dueAt: new Date('2026-12-03T08:00:00Z'),
        status: 'awaiting',
        creatorId: BigInt(KYIV.id),
        assigneeId: BigInt(KYIV.id),
        partnerId: BigInt(LISBON.id),
        awaitingFrom: BigInt(LISBON.id),
        consentMessageId: BigInt(555),
        consentAskedAt: new Date('2026-12-02T07:00:00Z'),
        text: 'синк з @t24_lisbon',
      });
      // Proposed-пропозиції в дайджест не потрапляють.
      await reminder({
        dueAt: new Date('2026-12-02T12:00:00Z'),
        status: 'proposed',
        text: 'синк з @t24_peer',
      });

      await runAt(WED_KYIV_930);
      const t = uk.reminders.digest;
      const link = messageLink(BigInt(GROUP), BigInt(SALES), 555n);
      expect(digests()).toEqual([
        {
          chat: KYIV.id,
          text: [t.title('02.12'), '', t.syncsHeader, t.item('03.12 10:00', sync.text, link)].join(
            '\n',
          ),
        },
      ]);

      telegram.calls.length = 0;
      await runAt(WED_LISBON_930);
      expect(digests()).toEqual([
        {
          chat: LISBON.id,
          text: [t.title('02.12'), '', t.syncsHeader, t.item('03.12 08:00', sync.text, link)].join(
            '\n',
          ),
        },
      ]);
    });

    it('субота й неділя – нічого', async () => {
      await reminder({ dueAt: new Date('2026-12-05T10:00:00Z') });
      await reminder({ assigneeId: BigInt(LISBON.id), dueAt: new Date('2026-12-06T12:00:00Z') });
      expect(await runAt(SAT_KYIV_930)).toEqual({ sent: 0, empty: 0, unreachable: 0 });
      expect(await runAt(SUN_LISBON_930)).toEqual({ sent: 0, empty: 0, unreachable: 0 });
      expect(digests()).toEqual([]);
    });

    it('off – нічого', async () => {
      await prisma.user.update({ where: { tgId: BigInt(KYIV.id) }, data: { digest: false } });
      await reminder({ dueAt: new Date('2026-12-02T10:00:00Z') });
      await runAt(WED_KYIV_930);
      expect(digests()).toEqual([]);
    });

    it('порожній – нічого', async () => {
      expect(await runAt(WED_KYIV_930)).toEqual({ sent: 0, empty: 1, unreachable: 0 });
      expect(digests()).toEqual([]);
    });

    it('повторний запуск job у ту саму дату – нічого', async () => {
      await reminder({ dueAt: new Date('2026-12-02T10:00:00Z') });
      await runAt(WED_KYIV_930);
      expect(await runAt(new Date('2026-12-02T07:40:00Z'))).toEqual({
        sent: 0,
        empty: 0,
        unreachable: 0,
      });
      expect(digests()).toHaveLength(1);
      // Наступного буднього дня – знову.
      await reminder({ dueAt: new Date('2026-12-03T10:00:00Z') });
      await runAt(new Date('2026-12-03T07:30:00Z'));
      expect(digests()).toHaveLength(2);
    });

    it('без /start – нічого й без помилок', async () => {
      await prisma.user.update({ where: { tgId: BigInt(KYIV.id) }, data: { dmStartedAt: null } });
      await reminder({ dueAt: new Date('2026-12-02T10:00:00Z') });
      await expect(runAt(WED_KYIV_930)).resolves.toEqual({ sent: 0, empty: 0, unreachable: 0 });
      expect(digests()).toEqual([]);
    });

    it('DM не дійшов (403) – позначку /start скинуто, дайджест не повторюємо', async () => {
      telegram.on('sendMessage', (p) => {
        if (p.chat_id === KYIV.id) {
          throw new FakeApiError(403, 'Forbidden: bot was blocked by the user');
        }
        return defaultSend(p);
      });
      await reminder({ dueAt: new Date('2026-12-02T10:00:00Z') });
      expect(await runAt(WED_KYIV_930)).toEqual({ sent: 0, empty: 0, unreachable: 1 });
      expect((await user(KYIV)).dmStartedAt).toBeNull();

      telegram.on('sendMessage', defaultSend);
      await prisma.user.update({
        where: { tgId: BigInt(KYIV.id) },
        data: { dmStartedAt: new Date() },
      });
      await runAt(new Date('2026-12-02T07:40:00Z'));
      expect(digests().map((d) => d.chat)).toEqual([KYIV.id]);
      expect(sent().filter((m) => m.chat === GROUP)).toEqual([]);
    });

    it('інша помилка Telegram – позначку дати знято, повтор job надсилає', async () => {
      let failing = true;
      telegram.on('sendMessage', (p) => {
        if (failing && p.chat_id === KYIV.id) {
          throw new FakeApiError(400, 'Bad Request: message is too long');
        }
        return defaultSend(p);
      });
      await reminder({ dueAt: new Date('2026-12-02T10:00:00Z') });
      await expect(runAt(WED_KYIV_930)).rejects.toThrow();
      expect((await user(KYIV)).digestSentOn).toBeNull();
      expect((await user(KYIV)).dmStartedAt).not.toBeNull();

      failing = false;
      expect(await runAt(new Date('2026-12-02T07:31:00Z'))).toEqual({
        sent: 1,
        empty: 0,
        unreachable: 0,
      });
    });

    it('топік прибрали з конфігу – його нагадувань у дайджесті немає', async () => {
      await reminder({ dueAt: new Date('2026-12-02T10:00:00Z'), threadId: BigInt(UNKNOWN_THREAD) });
      await reminder({
        dueAt: new Date('2026-12-03T10:00:00Z'),
        threadId: BigInt(UNKNOWN_THREAD),
        status: 'awaiting',
        partnerId: BigInt(PEER.id),
        awaitingFrom: BigInt(PEER.id),
      });
      expect(await runAt(WED_KYIV_930)).toEqual({ sent: 0, empty: 1, unreachable: 0 });
      expect(digests()).toEqual([]);
    });

    it('без /tz і без повідомлень – зона за замовчуванням Europe/Kyiv', async () => {
      await prisma.message.deleteMany({ where: { chatId: BigInt(GROUP) } });
      await reminder({ dueAt: new Date('2026-12-02T10:00:00Z') });
      await runAt(WED_LISBON_930);
      expect(digests()).toEqual([]);
      await runAt(WED_KYIV_930);
      expect(digests().map((d) => d.chat)).toEqual([KYIV.id]);
    });

    it('довгий список обрізано: «і ще N»', async () => {
      for (let i = 0; i < DIGEST_MAX_ITEMS + 3; i += 1) {
        await reminder({ dueAt: new Date('2026-12-02T10:00:00Z'), text: `Пункт ${i}` });
      }
      await runAt(WED_KYIV_930);
      const text = digests()[0]?.text ?? '';
      expect(text.split('\n').filter((line) => line.startsWith('• '))).toHaveLength(
        DIGEST_MAX_ITEMS,
      );
      expect(text.endsWith(uk.reminders.digest.more(3))).toBe(true);
    });

    it('нагадування з топіка поза конфігом у дайджест не потрапляють (їх немає в БД)', async () => {
      await send(command('/remind me сьогодні о 12:00 таємне', KYIV, UNKNOWN_THREAD));
      expect(await prisma.reminder.count({ where: { chatId: BigInt(GROUP) } })).toBe(0);
      expect(sent()).toEqual([]);
      expect(await runAt(WED_KYIV_930)).toEqual({ sent: 0, empty: 1, unreachable: 0 });
      expect(digests()).toEqual([]);
    });
  });
});
