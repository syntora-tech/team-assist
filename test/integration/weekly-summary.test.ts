import type { INestApplication } from '@nestjs/common';
import type { User } from 'grammy/types';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { TopicsLoader } from '../../src/config/topics.loader';
import { PrismaService } from '../../src/db/prisma.service';
import type { Prisma } from '../../src/generated/prisma/client';
import { uk } from '../../src/i18n/uk';
import { WeeklySummary } from '../../src/summary/weekly-summary.service';
import { createTestApp } from '../helpers/app';
import { BOT_ID, BOT_USER, type FakeTelegram, groupMessage } from '../helpers/fake-telegram';

// Свої чати й користувачі (T26), щоб не заважати паралельним інтеграційним тестам.
// Throttler Bot API: 1 повідомлення/с на груповий чат – команди відповідають в окремому чаті.
const GROUP = -1002626262601;
const CMD_GROUP = -1002626262602;
const CHATS = [GROUP, CMD_GROUP];
const PLANS = 5;
const SALES = 2;
const PEOPLE = 3;
const OUTSIDE = 6;
const ADMIN: User = { id: 8601, is_bot: false, first_name: 'Адмін', username: 't26_admin' };
const MEMBER: User = { id: 8602, is_bot: false, first_name: 'Олена', username: 't26_olena' };
const IVAN: User = { id: 8603, is_bot: false, first_name: 'Іван' };
const USERS = [ADMIN, MEMBER, IVAN].map((u) => BigInt(u.id));

// Пт 04.12.2026 17:30 у Києві; тиждень – з пн 30.11 00:00 Києва = 29.11 22:00 UTC.
const NOW = new Date('2026-12-04T15:30:00Z');
const MONDAY = new Date('2026-11-29T22:00:00Z');
const TUESDAY = new Date('2026-12-01T09:00:00Z');

function topicsYaml(withPeople: boolean): string {
  return `
topics:
  - key: general
    name: General
    description: Загальні розмови
    is_general: true
  - key: sales
    name: Продажі
    description: Ліди й клієнти
${
  withPeople
    ? `  - key: people
    name: Люди й договори
    description: Найм і договори
`
    : ''
}  - key: plans
    name: Плани й звіти
    description: Плани і звіти
chats:
${CHATS.map(
  (id) => `  - chat_id: ${id}
    title: Тест T26
    threads:
      general: null
      sales: ${SALES}
${withPeople ? `      people: ${PEOPLE}\n` : ''}      plans: ${PLANS}`,
).join('\n')}
`;
}

function chatMember(p: Record<string, unknown>): unknown {
  if (p.user_id === BOT_ID) {
    return { status: 'administrator', user: BOT_USER, can_delete_messages: true };
  }
  const isAdmin = p.user_id === ADMIN.id;
  return { status: isAdmin ? 'administrator' : 'member', user: isAdmin ? ADMIN : MEMBER };
}

function command(text: string, from: User) {
  const name = text.split(' ')[0] ?? text;
  return groupMessage({
    chatId: CMD_GROUP,
    threadId: SALES,
    text,
    from,
    extra: { entities: [{ type: 'bot_command', offset: 0, length: name.length }] },
  });
}

let sourceIds = 26_000;

describe('тижневий підсумок (T26)', { timeout: 30_000 }, () => {
  let app: INestApplication;
  let telegram: FakeTelegram;
  let prisma: PrismaService;
  let summary: WeeklySummary;

  function summaries(): { chat: unknown; thread: unknown; text: string }[] {
    return telegram
      .callsOf('sendMessage')
      .filter((call) => call.payload.chat_id === GROUP)
      .map((call) => ({
        chat: call.payload.chat_id,
        thread: call.payload.message_thread_id,
        text: String(call.payload.text),
      }));
  }

  async function reminder(
    text: string,
    data: Partial<Prisma.ReminderUncheckedCreateInput> = {},
  ): Promise<void> {
    await prisma.reminder.create({
      data: {
        chatId: BigInt(GROUP),
        threadId: BigInt(SALES),
        sourceMessageId: BigInt(sourceIds++),
        creatorId: BigInt(MEMBER.id),
        assigneeId: BigInt(MEMBER.id),
        text,
        dueAt: new Date('2026-12-10T08:00:00Z'),
        status: 'scheduled',
        origin: 'auto',
        createdAt: TUESDAY,
        ...data,
      },
    });
  }

  async function chat(data: Prisma.ChatUpdateInput, chatId = GROUP): Promise<void> {
    await prisma.chat.update({ where: { id: BigInt(chatId) }, data });
  }

  async function cleanup(): Promise<void> {
    const chatIds = CHATS.map(BigInt);
    await prisma.reminder.deleteMany({ where: { chatId: { in: chatIds } } });
    await prisma.message.deleteMany({ where: { chatId: { in: chatIds } } });
    await prisma.user.deleteMany({ where: { tgId: { in: USERS } } });
  }

  beforeAll(async () => {
    ({ app, telegram } = await createTestApp({ ALLOWED_CHAT_IDS: CHATS.join(',') }));
    telegram.on('getChatMember', chatMember);
    await app.init();
    prisma = app.get(PrismaService);
    summary = app.get(WeeklySummary);
    await app.get(TopicsLoader).load(topicsYaml(true));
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
    await app.get(TopicsLoader).load(topicsYaml(true));
    for (const id of CHATS) {
      await chat({ paused: false, summaryEnabled: true, summaryWeek: null }, id);
    }
    await prisma.user.createMany({
      data: [
        { tgId: BigInt(MEMBER.id), username: MEMBER.username, displayName: 'Олена' },
        { tgId: BigInt(IVAN.id), username: null, displayName: 'Іван' },
      ],
    });
    telegram.calls.length = 0;
  });

  it('у п’ятницю о 17:00 пише в «Плани й звіти» лише підтверджені auto-нагадування тижня', async () => {
    await reminder('виконана обіцянка', { status: 'done' });
    await reminder('запланована обіцянка', { status: 'scheduled', createdAt: MONDAY });
    await reminder('доставлений синк', {
      status: 'sent',
      threadId: null,
      assigneeId: BigInt(IVAN.id),
    });
    await reminder('пропозиція без відповіді', { status: 'proposed' });
    await reminder('скасована', { status: 'cancelled' });
    await reminder('чекає згоди', { status: 'awaiting' });
    await reminder('з команди', { origin: 'command' });
    await reminder('минулого тижня', { createdAt: new Date(MONDAY.getTime() - 60_000) });
    await reminder('після підсумку', { createdAt: new Date(NOW.getTime() + 60_000) });
    await reminder('з топіка поза конфігом', { threadId: BigInt(OUTSIDE) });

    expect(await summary.runChat(GROUP, NOW)).toBe('sent');

    const sent = summaries();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.thread).toBe(PLANS);
    const lines = sent[0]?.text.split('\n') ?? [];
    expect(lines[0]).toBe(uk.summary.header('30.11', '04.12'));
    const done = lines.indexOf(uk.summary.done(1));
    const open = lines.indexOf(uk.summary.open(2));
    expect(done).toBeGreaterThan(0);
    expect(open).toBeGreaterThan(done);
    expect(lines[done + 1]).toMatch(/^• @t26_olena – виконана обіцянка – https:\/\/t\.me\/c\//);
    expect(lines.slice(open + 1)).toEqual([
      expect.stringMatching(/^• @t26_olena – запланована обіцянка – /),
      expect.stringMatching(/^• Іван – доставлений синк – https:\/\/t\.me\/c\/2626262601\/\d+$/),
    ]);
    for (const hidden of [
      'пропозиція без відповіді',
      'скасована',
      'чекає згоди',
      'з команди',
      'минулого тижня',
      'після підсумку',
      'з топіка поза конфігом',
    ]) {
      expect(sent[0]?.text).not.toContain(hidden);
    }
  });

  it('повторний запуск і рестарт не дублюють підсумок: позначка тижня в БД', async () => {
    await reminder('обіцянка');
    expect(await summary.runChat(GROUP, NOW)).toBe('sent');
    expect(await summary.runChat(GROUP, new Date(NOW.getTime() + 5 * 60_000))).toBe('skipped');
    await summary.run(new Date(NOW.getTime() + 60 * 60_000));
    expect(summaries()).toHaveLength(1);
    const row = await prisma.chat.findUniqueOrThrow({ where: { id: BigInt(GROUP) } });
    expect(row.summaryWeek).toEqual(MONDAY);

    // Наступного тижня – знову підсумок.
    await reminder('нова обіцянка', { createdAt: new Date('2026-12-08T09:00:00Z') });
    expect(await summary.runChat(GROUP, new Date('2026-12-11T15:00:00Z'))).toBe('sent');
    expect(summaries()).toHaveLength(2);
    expect(summaries()[1]?.text).toContain('нова обіцянка');
    expect(summaries()[1]?.text).not.toContain('• @t26_olena – обіцянка');
  });

  it('порожній тиждень – нічого не надсилає', async () => {
    await reminder('лише пропозиція', { status: 'proposed' });
    expect(await summary.runChat(GROUP, NOW)).toBe('empty');
    expect(summaries()).toHaveLength(0);
  });

  it('до 17:00 і не в п’ятницю – нічого', async () => {
    await reminder('обіцянка');
    expect(await summary.runChat(GROUP, new Date('2026-12-04T14:59:00Z'))).toBe('skipped');
    expect(await summary.runChat(GROUP, new Date('2026-12-03T15:30:00Z'))).toBe('skipped');
    expect(summaries()).toHaveLength(0);
  });

  it('топік прибрали з конфігу – його нагадувань у підсумку немає', async () => {
    await reminder('з людей', { threadId: BigInt(PEOPLE) });
    await reminder('з продажів');
    await app.get(TopicsLoader).load(topicsYaml(false));

    expect(await summary.runChat(GROUP, NOW)).toBe('sent');
    const text = summaries()[0]?.text ?? '';
    expect(text).toContain('з продажів');
    expect(text).not.toContain('з людей');
  });

  it('лише нагадування з топіка, якого вже немає, – порожній тиждень', async () => {
    await reminder('з людей', { threadId: BigInt(PEOPLE) });
    await app.get(TopicsLoader).load(topicsYaml(false));
    expect(await summary.runChat(GROUP, NOW)).toBe('empty');
    expect(summaries()).toHaveLength(0);
  });

  it('/bot summary off – нічого; пауза – нічого; позначка тижня не ставиться', async () => {
    await reminder('обіцянка');
    await chat({ summaryEnabled: false });
    expect(await summary.runChat(GROUP, NOW)).toBe('skipped');
    await chat({ summaryEnabled: true, paused: true });
    expect(await summary.runChat(GROUP, NOW)).toBe('skipped');
    expect(summaries()).toHaveLength(0);
    const row = await prisma.chat.findUniqueOrThrow({ where: { id: BigInt(GROUP) } });
    expect(row.summaryWeek).toBeNull();
  });

  describe('/bot summary off|on', () => {
    async function send(...messages: ReturnType<typeof command>[]): Promise<void> {
      telegram.push(...messages.map((message) => ({ message })));
      await telegram.drain();
    }

    async function enabled(): Promise<boolean> {
      const row = await prisma.chat.findUniqueOrThrow({ where: { id: BigInt(CMD_GROUP) } });
      return row.summaryEnabled;
    }

    function replies(): unknown[] {
      return telegram
        .callsOf('sendMessage')
        .filter((call) => call.payload.chat_id === CMD_GROUP)
        .map((call) => call.payload.text);
    }

    it('за замовчуванням увімкнено; адмін вимикає й вмикає', async () => {
      expect(await enabled()).toBe(true);
      await send(command('/bot summary off', ADMIN));
      expect(await enabled()).toBe(false);
      await send(command('/bot summary on', ADMIN));
      expect(await enabled()).toBe(true);
      expect(replies()).toEqual([uk.commands.bot.summaryOff, uk.commands.bot.summaryOn]);
    });

    it('не-адмін – відмова, налаштування не змінюється', async () => {
      await send(command('/bot summary off', MEMBER));
      expect(replies()).toEqual([uk.commands.adminOnly]);
      expect(await enabled()).toBe(true);
    });

    it('/bot summary без on|off – підказка', async () => {
      await send(command('/bot summary', ADMIN));
      expect(replies()).toEqual([uk.commands.bot.usage]);
      expect(await enabled()).toBe(true);
    });
  });
});
