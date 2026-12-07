import type { INestApplication } from '@nestjs/common';
import type { Message, User } from 'grammy/types';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { MEMBER_COMMANDS } from '../../src/commands/bot-commands';
import { deliveryMessageOf, ReminderDelivery } from '../../src/commands/reminder-delivery';
import { TopicsLoader } from '../../src/config/topics.loader';
import { PrismaService } from '../../src/db/prisma.service';
import type { Reminder } from '../../src/generated/prisma/client';
import { uk } from '../../src/i18n/uk';
import { messageLink } from '../../src/reminders/format';
import { REMINDER_JOBS, type ReminderJobs } from '../../src/reminders/jobs';
import { createTestApp } from '../helpers/app';
import {
  BOT_USER,
  FakeApiError,
  type FakeTelegram,
  groupMessage,
  supergroup,
} from '../helpers/fake-telegram';

// T23: нагадування в особисті. Окремі чат і користувачі, щоб не заважати паралельним тестам.
const GROUP = -1005555552301;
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
    title: Тест T23
    threads:
      general: null
      sales: ${SALES}
`;
const IVAN: User = { id: 8231, is_bot: false, first_name: 'Іван', username: 't23_ivan' };
const MARTA: User = { id: 8232, is_bot: false, first_name: 'Марта', username: 't23_marta' };
const STRANGER: User = { id: 8233, is_bot: false, first_name: 'Гість', username: 't23_guest' };
/** Людина, якої бот ніколи не бачив у групі. */
const UNKNOWN: User = { id: 8234, is_bot: false, first_name: 'Хтось', username: 't23_unknown' };
const USERS = [IVAN, MARTA, STRANGER, UNKNOWN].map((user) => BigInt(user.id));
const SOURCE_MESSAGE = 900;
const BOT = BOT_USER.username;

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

describe('T23: нагадування в особисті', () => {
  let app: INestApplication;
  let telegram: FakeTelegram;
  let prisma: PrismaService;
  let delivery: ReminderDelivery;
  let jobs: ReminderJobs;
  let nextCallbackId = 1;
  let nextJob = 1;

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

  function lastSent(): Record<string, unknown> {
    const call = telegram.callsOf('sendMessage').at(-1);
    if (!call) {
      throw new Error('бот нічого не надіслав');
    }
    return call.payload;
  }

  function buttons(payload: Record<string, unknown>): string[] {
    const markup = payload.reply_markup as
      { inline_keyboard: { callback_data: string }[][] } | undefined;
    return markup?.inline_keyboard.flat().map((button) => button.callback_data) ?? [];
  }

  async function user(id: number) {
    return prisma.user.findUniqueOrThrow({ where: { tgId: BigInt(id) } });
  }

  async function setUser(
    who: User,
    data: { delivery?: 'dm' | 'topic'; dmStartedAt?: Date | null; dmHintShownAt?: Date | null },
  ) {
    await prisma.user.update({ where: { tgId: BigInt(who.id) }, data });
  }

  async function reload(id: string): Promise<Reminder> {
    return prisma.reminder.findUniqueOrThrow({ where: { id } });
  }

  /** Нагадування від Івана для Марти в Продажах, одразу доставлене через reminder.fire. */
  async function fired(overrides: Partial<Omit<Reminder, 'id'>> = {}): Promise<Reminder> {
    const jobId = `t23-job-${nextJob++}`;
    const reminder = await prisma.reminder.create({
      data: {
        chatId: BigInt(GROUP),
        threadId: BigInt(SALES),
        sourceMessageId: BigInt(SOURCE_MESSAGE),
        creatorId: BigInt(IVAN.id),
        assigneeId: BigInt(MARTA.id),
        text: 'Звіт <клієнту>',
        dueAt: new Date(Date.now() - 1_000),
        status: 'scheduled',
        origin: 'command',
        jobId,
        ...overrides,
      },
    });
    await delivery.handleFire({ reminderId: reminder.id, jobId, scheduledAt: reminder.dueAt });
    return reload(reminder.id);
  }

  async function pressInPrivate(data: string, messageId: number, from: User): Promise<void> {
    telegram.push({
      callback_query: {
        id: `t23-${nextCallbackId++}`,
        from,
        chat_instance: '1',
        data,
        message: {
          message_id: messageId,
          date: Math.floor(Date.now() / 1000),
          chat: { id: from.id, type: 'private', first_name: from.first_name },
          text: 'нагадування',
        },
      },
    });
    await telegram.drain();
  }

  function lastToast(): string {
    return String(telegram.callsOf('answerCallbackQuery').at(-1)?.payload.text);
  }

  const dmText = (kind: 'dm' | 'dmRepeat' = 'dm') =>
    uk.reminders.delivery[kind](
      'Звіт &lt;клієнту&gt;',
      '@t23_ivan',
      messageLink(BigInt(GROUP), BigInt(SALES), BigInt(SOURCE_MESSAGE)),
    );

  beforeAll(async () => {
    ({ app, telegram } = await createTestApp({ ALLOWED_CHAT_IDS: String(GROUP) }));
    await app.init();
    prisma = app.get(PrismaService);
    delivery = app.get(ReminderDelivery);
    jobs = app.get<ReminderJobs>(REMINDER_JOBS);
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
    // Іван і Марта – учасники групи, бот їх уже бачив.
    await prisma.user.createMany({
      data: [
        { tgId: BigInt(IVAN.id), username: IVAN.username ?? null, displayName: 'Іван' },
        { tgId: BigInt(MARTA.id), username: MARTA.username ?? null, displayName: 'Марта' },
        { tgId: BigInt(STRANGER.id), username: STRANGER.username ?? null, displayName: 'Гість' },
      ],
    });
  });

  afterAll(async () => {
    await cleanup();
    await app.close();
  });

  let nextMessageId = 50_000;
  function defaultSend(p: Record<string, unknown>) {
    return {
      message_id: nextMessageId++,
      date: Math.floor(Date.now() / 1000),
      chat: { id: p.chat_id, type: Number(p.chat_id) > 0 ? 'private' : 'supergroup' },
      text: p.text,
    };
  }

  describe('/delivery', () => {
    it('за замовчуванням – topic; /delivery без аргументу показує поточне', async () => {
      await send(command('/delivery', MARTA));
      expect(sent()).toEqual([{ chat: GROUP, text: uk.commands.delivery.current(false) }]);
      expect((await user(MARTA.id)).delivery).toBe('topic');
    });

    it('/delivery dm без /start – зберігає і просить написати /start', async () => {
      await send(command('/delivery dm', MARTA), command('/delivery', MARTA));
      const texts = uk.commands.delivery;
      expect(sent().map((m) => m.text)).toEqual([
        `${texts.setDm}\n${texts.needStart(BOT)}`,
        `${texts.current(true)}\n${texts.needStart(BOT)}`,
      ]);
      expect((await user(MARTA.id)).delivery).toBe('dm');
    });

    it('/delivery dm після /start – без підказки; /delivery topic повертає топік', async () => {
      await setUser(MARTA, { dmStartedAt: new Date() });
      await send(
        command('/delivery dm', MARTA),
        command('/delivery', MARTA),
        command('/delivery topic', MARTA),
      );
      const texts = uk.commands.delivery;
      expect(sent().map((m) => m.text)).toEqual([texts.setDm, texts.current(true), texts.setTopic]);
      expect((await user(MARTA.id)).delivery).toBe('topic');
    });

    it('невалідний аргумент – формат, налаштування не змінюється', async () => {
      await setUser(MARTA, { delivery: 'dm' });
      await send(command('/delivery email', MARTA));
      expect(sent().map((m) => m.text)).toEqual([uk.commands.delivery.usage]);
      expect((await user(MARTA.id)).delivery).toBe('dm');
    });

    it('людина, якої ще немає в users, – запис створюється з вибором', async () => {
      await prisma.user.delete({ where: { tgId: BigInt(MARTA.id) } });
      await send(command('/delivery DM', MARTA));
      expect((await user(MARTA.id)).delivery).toBe('dm');
    });

    it('у приваті: відома людина – зберігає; невідома – звичайна фраза, нічого в БД', async () => {
      await send(privateCommand(MARTA, '/delivery dm'), privateCommand(UNKNOWN, '/delivery dm'));
      const texts = uk.commands.delivery;
      expect(sent()).toEqual([
        { chat: MARTA.id, text: `${texts.setDm}\n${texts.needStart(BOT)}` },
        { chat: UNKNOWN.id, text: uk.privateOnly },
      ]);
      expect((await user(MARTA.id)).delivery).toBe('dm');
      expect(await prisma.user.findUnique({ where: { tgId: BigInt(UNKNOWN.id) } })).toBeNull();
    });

    it('у топіку поза конфігом – нічого: ні відповіді, ні запису в БД', async () => {
      await send(command('/delivery dm', MARTA, UNKNOWN_THREAD));
      expect(telegram.callsOf('sendMessage')).toHaveLength(0);
      expect((await user(MARTA.id)).delivery).toBe('topic');
    });

    it('є в меню команд', () => {
      expect(MEMBER_COMMANDS.map((c) => c.command)).toContain('delivery');
    });
  });

  describe('/start у приваті', () => {
    it('від відомої людини – позначка і короткий текст', async () => {
      await send(privateCommand(MARTA, '/start'));
      expect(sent()).toEqual([{ chat: MARTA.id, text: uk.commands.start }]);
      expect((await user(MARTA.id)).dmStartedAt).not.toBeNull();
    });

    it('від невідомої – як раніше, звичайна фраза, нічого в БД', async () => {
      await send(privateCommand(UNKNOWN, '/start'));
      expect(sent()).toEqual([{ chat: UNKNOWN.id, text: uk.privateOnly }]);
      expect(await prisma.user.findUnique({ where: { tgId: BigInt(UNKNOWN.id) } })).toBeNull();
    });
  });

  describe('доставка', () => {
    it('dm + /start – в особисті: текст, хто поставив, посилання, кнопки; у топік нічого', async () => {
      const scheduleRepeat = vi.spyOn(jobs, 'scheduleRepeat');
      await setUser(MARTA, { delivery: 'dm', dmStartedAt: new Date() });
      const reminder = await fired();

      expect(telegram.callsOf('sendMessage')).toHaveLength(1);
      const payload = lastSent();
      expect(payload).toMatchObject({ chat_id: MARTA.id, parse_mode: 'HTML', text: dmText() });
      expect(payload).not.toHaveProperty('message_thread_id');
      expect(buttons(payload)[0]).toBe(`rm:done:${reminder.id}`);
      expect(buttons(payload)).toContain(`rm:sn:15m:${reminder.id}`);
      expect(reminder.status).toBe('sent');
      expect(reminder.deliveryChatId).toBe(BigInt(MARTA.id));
      expect(scheduleRepeat).toHaveBeenCalledWith(
        reminder.id,
        reminder.botMessageId,
        expect.any(Date),
      );
      scheduleRepeat.mockRestore();
    });

    it('виконавець без assignee – автор: йому в особисті', async () => {
      await setUser(IVAN, { delivery: 'dm', dmStartedAt: new Date() });
      const reminder = await fired({ assigneeId: null });
      expect(lastSent().chat_id).toBe(IVAN.id);
      expect(reminder.deliveryChatId).toBe(BigInt(IVAN.id));
    });

    it('topic (за замовчуванням) – у топік, без підказки', async () => {
      await setUser(MARTA, { dmStartedAt: new Date() });
      await fired();
      const payload = lastSent();
      expect(payload).toMatchObject({ chat_id: GROUP, message_thread_id: SALES });
      expect(String(payload.text)).not.toContain('/start');
    });

    it('dm без /start – у топік з підказкою один раз на людину', async () => {
      await setUser(MARTA, { delivery: 'dm' });
      const first = await fired();
      const hint = uk.reminders.delivery.dmHint(BOT);
      expect(lastSent()).toMatchObject({ chat_id: GROUP, message_thread_id: SALES });
      expect(String(lastSent().text)).toBe(
        `${uk.reminders.delivery.text('@t23_marta', 'Звіт &lt;клієнту&gt;')}\n\n${hint}`,
      );
      expect(first.deliveryChatId).toBeNull();
      expect((await user(MARTA.id)).dmHintShownAt).not.toBeNull();

      await fired();
      expect(lastSent().chat_id).toBe(GROUP);
      expect(String(lastSent().text)).not.toContain(hint);
    });

    it('DM не дійшов (403) – у топік, позначку /start скинуто', async () => {
      await setUser(MARTA, { delivery: 'dm', dmStartedAt: new Date(), dmHintShownAt: new Date() });
      telegram.on('sendMessage', (p) => {
        if (p.chat_id === MARTA.id) {
          throw new FakeApiError(403, 'Forbidden: bot was blocked by the user');
        }
        return defaultSend(p);
      });
      const reminder = await fired();
      expect(sent().map((m) => m.chat)).toEqual([MARTA.id, GROUP]);
      expect(lastSent()).toMatchObject({ message_thread_id: SALES });
      expect(reminder.status).toBe('sent');
      expect(reminder.deliveryChatId).toBeNull();
      const after = await user(MARTA.id);
      expect(after.dmStartedAt).toBeNull();
      expect(after.delivery).toBe('dm');
    });

    it('DM недоступний (400 chat not found) – так само у топік, позначку /start скинуто', async () => {
      await setUser(MARTA, { delivery: 'dm', dmStartedAt: new Date(), dmHintShownAt: new Date() });
      telegram.on('sendMessage', (p) => {
        if (p.chat_id === MARTA.id) {
          throw new FakeApiError(400, 'Bad Request: chat not found');
        }
        return defaultSend(p);
      });
      const reminder = await fired();
      expect(sent().map((m) => m.chat)).toEqual([MARTA.id, GROUP]);
      expect(reminder.status).toBe('sent');
      expect((await user(MARTA.id)).dmStartedAt).toBeNull();
    });

    it('домовленість двох (T19.2) – у топік, навіть якщо виконавець обрав dm', async () => {
      await setUser(MARTA, { delivery: 'dm', dmStartedAt: new Date() });
      await fired({ partnerId: BigInt(IVAN.id) });
      expect(lastSent()).toMatchObject({ chat_id: GROUP, message_thread_id: SALES });
    });

    it('повтор через 24 год – тим самим каналом, старі кнопки прибрано в особистих', async () => {
      await setUser(MARTA, { delivery: 'dm', dmStartedAt: new Date() });
      const reminder = await fired();
      const firstMessage = reminder.botMessageId ?? 0n;
      // Навіть якщо людина потім перемкнулася на топік.
      await setUser(MARTA, { delivery: 'topic' });
      await delivery.handleRepeat({ reminderId: reminder.id, botMessageId: firstMessage });
      expect(lastSent()).toMatchObject({ chat_id: MARTA.id, text: dmText('dmRepeat') });
      expect(telegram.callsOf('editMessageReplyMarkup').at(-1)?.payload).toMatchObject({
        chat_id: MARTA.id,
        message_id: Number(firstMessage),
      });
      const after = await reload(reminder.id);
      expect(after.deliveryChatId).toBe(BigInt(MARTA.id));
      expect(after.botMessageId).not.toBe(firstMessage);
    });

    it('повтор у топіку для нагадування, доставленого в топік', async () => {
      const reminder = await fired();
      await setUser(MARTA, { delivery: 'dm', dmStartedAt: new Date() });
      await delivery.handleRepeat({
        reminderId: reminder.id,
        botMessageId: reminder.botMessageId ?? 0n,
      });
      expect(lastSent()).toMatchObject({ chat_id: GROUP, message_thread_id: SALES });
    });
  });

  describe('кнопки в особистих', () => {
    async function dmReminder(): Promise<{ reminder: Reminder; messageId: number }> {
      await setUser(MARTA, { delivery: 'dm', dmStartedAt: new Date() });
      const reminder = await fired();
      return { reminder, messageId: Number(reminder.botMessageId) };
    }

    it('[Готово] – done, повідомлення в особистих редагується', async () => {
      const { reminder, messageId } = await dmReminder();
      await pressInPrivate(`rm:done:${reminder.id}`, messageId, MARTA);
      expect((await reload(reminder.id)).status).toBe('done');
      expect(lastToast()).toBe(uk.reminders.delivery.toasts.done);
      expect(telegram.callsOf('editMessageText').at(-1)?.payload).toMatchObject({
        chat_id: MARTA.id,
        message_id: messageId,
        text: uk.reminders.delivery.done(dmText()),
      });
    });

    it('[+1 год] – scheduled з новим часом', async () => {
      const { reminder, messageId } = await dmReminder();
      const before = Date.now();
      await pressInPrivate(`rm:sn:1h:${reminder.id}`, messageId, MARTA);
      const after = await reload(reminder.id);
      expect(after.status).toBe('scheduled');
      expect(after.dueAt.getTime()).toBeGreaterThanOrEqual(before + 3_600_000 - 1_000);
      expect(telegram.callsOf('editMessageText').at(-1)?.payload).toMatchObject({
        chat_id: MARTA.id,
      });
    });

    it('стороння людина – тост без змін', async () => {
      const { reminder, messageId } = await dmReminder();
      await pressInPrivate(`rm:done:${reminder.id}`, messageId, STRANGER);
      expect(lastToast()).toBe(uk.reminders.delivery.toasts.notAllowed);
      expect((await reload(reminder.id)).status).toBe('sent');
    });

    it('невідома кнопка в приваті – порожня відповідь, нічого не змінюється', async () => {
      await pressInPrivate('zz:unknown', 1, MARTA);
      expect(telegram.callsOf('answerCallbackQuery')).toHaveLength(1);
      expect(telegram.callsOf('sendMessage')).toHaveLength(0);
    });

    it('/todo [✓] редагує повідомлення доставки в особистих, а не в групі', async () => {
      const { reminder, messageId } = await dmReminder();
      expect(deliveryMessageOf(reminder)).toEqual({ chatId: MARTA.id, messageId });
      const outcome = await delivery.act(
        reminder.id,
        GROUP,
        MARTA.id,
        { kind: 'done' },
        {
          from: ['scheduled', 'sent'],
          messageToEdit: (before) => (before.status === 'sent' ? deliveryMessageOf(before) : null),
        },
      );
      expect(outcome.ok).toBe(true);
      expect(telegram.callsOf('editMessageText').at(-1)?.payload).toMatchObject({
        chat_id: MARTA.id,
        message_id: messageId,
      });
    });

    it('реплай у групі на повідомлення з тим самим id, що й DM, нагадування не чіпає', async () => {
      const { reminder, messageId } = await dmReminder();
      await send(
        groupMessage({
          chatId: GROUP,
          threadId: SALES,
          from: MARTA,
          text: 'через годину',
          extra: {
            reply_to_message: {
              message_id: messageId,
              date: 1,
              chat: supergroup(GROUP),
              from: BOT_USER,
              is_topic_message: true,
              message_thread_id: SALES,
              text: 'щось інше',
            } as unknown as Message['reply_to_message'],
          },
        }),
      );
      expect((await reload(reminder.id)).status).toBe('sent');
    });
  });
});
