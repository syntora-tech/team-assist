import type { INestApplication } from '@nestjs/common';
import type { Message, User } from 'grammy/types';
import { DateTime } from 'luxon';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  type MockInstance,
  vi,
} from 'vitest';

import { RemindCommand } from '../../src/commands/remind.cmd';
import { TopicsLoader } from '../../src/config/topics.loader';
import { PrismaService } from '../../src/db/prisma.service';
import { uk } from '../../src/i18n/uk';
import { LlmService } from '../../src/llm/llm.service';
import { formatWhen } from '../../src/reminders/format';
import {
  PgBossReminderJobs,
  REMINDER_EXPIRE,
  REMINDER_FIRE,
  REMINDER_JOBS,
  type ReminderJobs,
} from '../../src/reminders/jobs';
import type { ParseReminderToolInput } from '../../src/reminders/parser';
import { PROPOSAL_TTL_MS } from '../../src/reminders/reminders.service';
import { createTestApp } from '../helpers/app';
import { type FakeTelegram, groupMessage, supergroup } from '../helpers/fake-telegram';

// Окремі чати й користувачі, щоб не заважати паралельним тестам. Кожен блок тестів –
// у своєму чаті: throttler Bot API пропускає лише 20 повідомлень на хвилину в одну групу.
const GROUPS = [
  -1004444444401, -1004444444402, -1004444444403, -1004444444404, -1004444444405,
] as const;
let GROUP: number = GROUPS[0];
const CHAT_IDS = GROUPS.map((id) => BigInt(id));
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
${GROUPS.map(
  (id) => `  - chat_id: ${id}
    title: Тест нагадувань
    threads:
      general: null
      sales: ${SALES}`,
).join('\n')}
`;
const IVAN: User = { id: 7101, is_bot: false, first_name: 'Іван', username: 't11_ivan' };
const MARTA: User = { id: 7102, is_bot: false, first_name: 'Марта', username: 't11_marta' };
const MAX: User = { id: 7103, is_bot: false, first_name: 'Сашко', username: 't11_max' };
const USERS = [IVAN, MARTA, MAX].map((user) => BigInt(user.id));

function first<T>(items: readonly T[]): T {
  const [item] = items;
  if (item === undefined) {
    throw new Error('порожній список');
  }
  return item;
}

describe('/remind і /todo', () => {
  let app: INestApplication;
  let telegram: FakeTelegram;
  let prisma: PrismaService;
  let llmCall: MockInstance<LlmService['call']>;
  let nextMessageId = 500_000;
  let nextCallbackId = 1;

  async function cleanup(): Promise<void> {
    await prisma.reminder.deleteMany({ where: { chatId: { in: CHAT_IDS } } });
    await prisma.message.deleteMany({ where: { chatId: { in: CHAT_IDS } } });
    await prisma.user.deleteMany({ where: { tgId: { in: USERS } } });
  }

  function command(
    text: string,
    options: { from?: User; threadId?: number | undefined; replyTo?: Message } = {},
  ): Message {
    const { from = IVAN, threadId = SALES, replyTo } = options;
    const name = text.split(/\s/, 1)[0] ?? text;
    const message = groupMessage({
      chatId: GROUP,
      threadId,
      text,
      from,
      messageId: nextMessageId++,
      extra: { entities: [{ type: 'bot_command', offset: 0, length: name.length }] },
    });
    if (replyTo) {
      message.reply_to_message = replyTo as Message['reply_to_message'];
    }
    return message;
  }

  async function send(...messages: Message[]): Promise<void> {
    telegram.push(...messages.map((message) => ({ message })));
    await telegram.drain();
  }

  async function press(data: string, botMessageId: number, from: User = IVAN): Promise<void> {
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
          is_topic_message: true,
          message_thread_id: SALES,
          text: 'підтвердження',
        },
      },
    });
    await telegram.drain();
  }

  function lastSent(): { text: string; payload: Record<string, unknown> } {
    const call = telegram.callsOf('sendMessage').at(-1);
    if (!call) {
      throw new Error('бот нічого не надіслав');
    }
    return { text: String(call.payload.text), payload: call.payload };
  }

  function lastToast(): string {
    return String(telegram.callsOf('answerCallbackQuery').at(-1)?.payload.text);
  }

  async function onlyReminder() {
    const reminders = await prisma.reminder.findMany({ where: { chatId: BigInt(GROUP) } });
    expect(reminders).toHaveLength(1);
    return first(reminders);
  }

  async function boss() {
    return app.get(PgBossReminderJobs).instance();
  }

  /** Створює нагадування через /remind і повертає його разом з id повідомлення бота. */
  async function propose(text = '/remind me +2m Звіт') {
    await send(command(text));
    const reminder = await onlyReminder();
    return { reminder, botMessageId: Number(reminder.botMessageId) };
  }

  beforeAll(async () => {
    ({ app, telegram } = await createTestApp({ ALLOWED_CHAT_IDS: GROUPS.join(',') }));
    // Мок LlmService: тести ніколи не звертаються до Anthropic.
    llmCall = vi.spyOn(app.get(LlmService), 'call').mockResolvedValue(null);
    await app.init();
    prisma = app.get(PrismaService);
    await app.get(TopicsLoader).load(TOPICS_YAML);
    await telegram.waitForPolling();
  });

  beforeEach(async () => {
    await cleanup();
    telegram.calls.length = 0;
    llmCall.mockReset().mockResolvedValue(null);
    // Марта й Сашко писали в чат – тож їх знає парсер; зона Марти – Лісабон.
    await send(
      groupMessage({ chatId: GROUP, threadId: SALES, from: MARTA, text: 'привіт' }),
      groupMessage({ chatId: GROUP, threadId: SALES, from: MAX, text: 'привіт' }),
    );
    await prisma.user.update({
      where: { tgId: BigInt(MARTA.id) },
      data: { timezone: 'Europe/Lisbon' },
    });
    telegram.calls.length = 0;
  });

  afterAll(async () => {
    await cleanup();
    await app.close();
  });

  describe('синтаксис /remind <@user|me> <коли> <що>', () => {
    it('me +2m: нагадування proposed, підтвердження з кнопками в тому ж топіку', async () => {
      const before = Date.now();
      const cmd = command('/remind me +2m Звіт клієнту');
      await send(cmd);

      const reminder = await onlyReminder();
      expect(reminder).toMatchObject({
        status: 'proposed',
        origin: 'command',
        threadId: BigInt(SALES),
        creatorId: BigInt(IVAN.id),
        assigneeId: BigInt(IVAN.id),
        sourceMessageId: BigInt(cmd.message_id),
        text: 'Звіт клієнту',
      });
      const due = reminder.dueAt.getTime();
      expect(due).toBeGreaterThanOrEqual(before + 2 * 60_000 - 1_000);
      expect(due).toBeLessThanOrEqual(Date.now() + 2 * 60_000);

      const { text, payload } = lastSent();
      expect(text).toBe(
        uk.reminders.confirm(
          '@t11_ivan',
          formatWhen(reminder.dueAt, 'Europe/Kyiv'),
          'Europe/Kyiv',
          'Звіт клієнту',
        ),
      );
      expect(payload.message_thread_id).toBe(SALES);
      expect(payload.reply_markup).toEqual({
        inline_keyboard: [
          [
            { text: 'Ок', callback_data: `rm:ok:${reminder.id}` },
            { text: 'Скасувати', callback_data: `rm:cancel:${reminder.id}` },
          ],
        ],
      });
      expect(reminder.botMessageId).not.toBeNull();
      expect(llmCall).not.toHaveBeenCalled();
    });

    it('@user: виконавець – Марта, дата в її зоні', async () => {
      const day = DateTime.now().setZone('Europe/Kyiv').plus({ days: 30 });
      await send(command(`/remind @t11_marta ${day.toFormat('dd.MM.yyyy')} 10:00 зустріч з NOVAX`));

      const reminder = await onlyReminder();
      expect(reminder.assigneeId).toBe(BigInt(MARTA.id));
      expect(reminder.text).toBe('зустріч з NOVAX');
      // 10:00 у зоні автора (Київ) – 08:00 у Лісабоні.
      expect(reminder.dueAt.getTime()).toBe(
        day.set({ hour: 10, minute: 0, second: 0, millisecond: 0 }).toMillis(),
      );
      expect(lastSent().text).toBe(
        uk.reminders.confirm(
          '@t11_marta',
          formatWhen(reminder.dueAt, 'Europe/Lisbon'),
          'Europe/Lisbon',
          'зустріч з NOVAX',
        ),
      );
      expect(lastSent().text).toContain('08:00 (Europe/Lisbon)');
    });

    it('без аргументів або без тексту – підказка, нічого не створює', async () => {
      await send(command('/remind'));
      expect(lastSent().text).toBe(uk.reminders.usage);
      await send(command('/remind me +2m'));
      expect(lastSent().text).toBe(uk.reminders.usage);
      expect(await prisma.reminder.count({ where: { chatId: BigInt(GROUP) } })).toBe(0);
    });

    it('невідомий username і час у минулому – помилка парсера, нічого не створює', async () => {
      await send(command('/remind @t11_nobody +2m звіт'));
      expect(lastSent().text).toBe(uk.reminders.unknownUser('t11_nobody'));
      await send(command('/remind me 01.01.2020 10:00 звіт'));
      expect(lastSent().text).toBe(uk.reminders.past);
      expect(await prisma.reminder.count({ where: { chatId: BigInt(GROUP) } })).toBe(0);
    });

    it('LLM: відповідь нижче порогу confidence – «не зміг розібрати», вище – нагадування', async () => {
      const tomorrow = DateTime.now().setZone('Europe/Kyiv').plus({ days: 1 });
      const answer: Omit<ParseReminderToolInput, 'confidence'> = {
        due_at_local: tomorrow.toFormat("yyyy-MM-dd'T'10:00"),
        assignee: 'me',
        text: 'звіт',
      };
      const answer5: ParseReminderToolInput = { ...answer, confidence: 0.5 };
      // LlmService.call узагальнений за типом tool – мок повертає вже типізовану відповідь.
      llmCall.mockResolvedValueOnce(answer5 as never);
      await send(command('/remind me завтра о 10 звіт'));
      expect(lastSent().text).toBe(uk.reminders.unparsed);
      expect(await prisma.reminder.count({ where: { chatId: BigInt(GROUP) } })).toBe(0);

      const answer9: ParseReminderToolInput = { ...answer, confidence: 0.9 };
      // LlmService.call узагальнений за типом tool – мок повертає вже типізовану відповідь.
      llmCall.mockResolvedValueOnce(answer9 as never);
      await send(command('/remind me завтра о 10 звіт'));
      const reminder = await onlyReminder();
      expect(reminder.text).toBe('звіт');
      expect(llmCall).toHaveBeenCalledTimes(2);
    });
  });

  describe('синтаксис реплаєм /remind <коли>', () => {
    beforeAll(() => {
      GROUP = GROUPS[1];
    });

    it('text – перші 100 символів повідомлення, source_message_id – його id', async () => {
      const long = 'Підготувати комерційну пропозицію для клієнта '.repeat(5);
      const source = groupMessage({ chatId: GROUP, threadId: SALES, from: MARTA, text: long });
      await send(source);
      await send(command('/remind +30m', { replyTo: source }));

      const reminder = await onlyReminder();
      expect(reminder.text).toBe(Array.from(long).slice(0, 100).join('').trim());
      expect(reminder.text.length).toBeLessThanOrEqual(100);
      expect(reminder.sourceMessageId).toBe(BigInt(source.message_id));
      expect(reminder.assigneeId).toBe(BigInt(IVAN.id));
    });

    it('реплаєм з @user – виконавець з команди, текст з повідомлення', async () => {
      const source = groupMessage({ chatId: GROUP, threadId: SALES, from: IVAN, text: 'Рахунок' });
      await send(source);
      await send(command('/remind @t11_max +1h', { replyTo: source }));
      const reminder = await onlyReminder();
      expect(reminder).toMatchObject({ assigneeId: BigInt(MAX.id), text: 'Рахунок' });
    });
  });

  describe('кнопки підтвердження', () => {
    beforeAll(() => {
      GROUP = GROUPS[2];
    });

    it('[Ок] від автора: scheduled, job reminder.fire на due_at, кнопки прибрано', async () => {
      const { reminder, botMessageId } = await propose();
      await press(`rm:ok:${reminder.id}`, botMessageId);

      const after = await onlyReminder();
      expect(after.status).toBe('scheduled');
      expect(after.jobId).not.toBeNull();
      const [job] = await (await boss()).findJobs(REMINDER_FIRE, { id: after.jobId ?? '' });
      expect(job?.data).toEqual({
        reminderId: reminder.id,
        scheduledAt: expect.any(String) as unknown,
      });
      expect(job?.startAfter.getTime()).toBe(reminder.dueAt.getTime());

      expect(lastToast()).toBe(uk.reminders.toasts.scheduled);
      const edit = telegram.callsOf('editMessageText').at(-1)?.payload;
      expect(edit).toMatchObject({ chat_id: GROUP, message_id: botMessageId });
      expect(String(edit?.text)).toContain('✓ Заплановано');
      expect(edit?.reply_markup).toBeUndefined();

      // Повторне натискання нічого не змінює.
      await press(`rm:ok:${reminder.id}`, botMessageId);
      expect(lastToast()).toBe(uk.reminders.toasts.alreadyHandled);
    });

    it('[Ок] від іншого учасника – відмова, нагадування лишається proposed', async () => {
      const { reminder, botMessageId } = await propose();
      await press(`rm:ok:${reminder.id}`, botMessageId, MARTA);
      expect(lastToast()).toBe(uk.reminders.toasts.notAllowed);
      expect((await onlyReminder()).status).toBe('proposed');
    });

    it('[Скасувати]: cancelled, job fire не ставиться', async () => {
      const { reminder, botMessageId } = await propose();
      await press(`rm:cancel:${reminder.id}`, botMessageId);

      const after = await onlyReminder();
      expect(after).toMatchObject({ status: 'cancelled', jobId: null });
      expect(lastToast()).toBe(uk.reminders.toasts.cancelled);
      expect(String(telegram.callsOf('editMessageText').at(-1)?.payload.text)).toContain(
        '✗ Скасовано',
      );
      await press(`rm:ok:${reminder.id}`, botMessageId);
      expect(lastToast()).toBe(uk.reminders.toasts.alreadyHandled);
    });
  });

  describe('автоскасування через 10 хв', () => {
    beforeAll(() => {
      GROUP = GROUPS[3];
    });

    it('ставить job reminder.expire на момент створення + 10 хв', async () => {
      const before = Date.now();
      const { reminder } = await propose();
      const jobs = await (
        await boss()
      ).findJobs(REMINDER_EXPIRE, {
        data: { reminderId: reminder.id },
      });
      expect(jobs).toHaveLength(1);
      const startAfter = first(jobs).startAfter.getTime();
      expect(startAfter).toBeGreaterThanOrEqual(before + PROPOSAL_TTL_MS - 1_000);
      expect(startAfter).toBeLessThanOrEqual(Date.now() + PROPOSAL_TTL_MS);
    });

    it('спрацьований job: справжній worker pg-boss переводить proposed → cancelled', async () => {
      const { reminder } = await propose();
      // Той самий job, але на «зараз». Схема pg-boss спільна для тестових застосунків,
      // тож job може взяти worker іншого файлу – перевіряємо лише статус у БД.
      await app.get<ReminderJobs>(REMINDER_JOBS).scheduleExpire(reminder.id, new Date());
      await vi.waitFor(
        async () => {
          expect((await onlyReminder()).status).toBe('cancelled');
        },
        { timeout: 15_000, interval: 200 },
      );
    });

    it('обробник автоскасування: підтвердження без кнопок з позначкою', async () => {
      const { reminder, botMessageId } = await propose();
      await app.get(RemindCommand).handleExpire({ reminderId: reminder.id });
      expect((await onlyReminder()).status).toBe('cancelled');
      const edit = telegram.callsOf('editMessageText').at(-1)?.payload;
      expect(edit).toMatchObject({ chat_id: GROUP, message_id: botMessageId });
      expect(String(edit?.text)).toContain('не підтверджено за 10 хв');
      expect(edit?.reply_markup).toBeUndefined();
    });

    it('підтверджене нагадування автоскасування не чіпає', async () => {
      const { reminder, botMessageId } = await propose();
      await press(`rm:ok:${reminder.id}`, botMessageId);
      const edits = telegram.callsOf('editMessageText').length;
      await app.get(RemindCommand).handleExpire({ reminderId: reminder.id });
      expect((await onlyReminder()).status).toBe('scheduled');
      expect(telegram.callsOf('editMessageText')).toHaveLength(edits);
    });
  }, 30_000);

  describe('/todo', () => {
    beforeAll(() => {
      GROUP = GROUPS[4];
    });

    const internal = () => String(GROUP).slice(4);

    async function seed(): Promise<void> {
      const base = { chatId: BigInt(GROUP), threadId: BigInt(SALES), origin: 'command' as const };
      const due = (hours: number) => new Date(Date.UTC(2030, 0, 10, hours));
      await prisma.reminder.createMany({
        data: [
          // Івана: автор і виконавець.
          {
            ...base,
            creatorId: 7101n,
            assigneeId: 7101n,
            text: 'мій звіт',
            dueAt: due(9),
            status: 'scheduled',
            sourceMessageId: 900n,
          },
          // Іван призначив Марті – теж «своє» для Івана.
          {
            ...base,
            creatorId: 7101n,
            assigneeId: 7102n,
            text: 'договір',
            dueAt: due(8),
            status: 'sent',
            sourceMessageId: 901n,
          },
          // Чуже: Сашко собі.
          {
            ...base,
            creatorId: 7103n,
            assigneeId: 7103n,
            text: 'дизайн',
            dueAt: due(10),
            status: 'scheduled',
            threadId: null,
            sourceMessageId: 902n,
          },
          // Закриті й непідтверджені не показуються.
          {
            ...base,
            creatorId: 7101n,
            assigneeId: 7101n,
            text: 'готове',
            dueAt: due(7),
            status: 'done',
          },
          {
            ...base,
            creatorId: 7101n,
            assigneeId: 7101n,
            text: 'скасоване',
            dueAt: due(7),
            status: 'cancelled',
          },
          {
            ...base,
            creatorId: 7101n,
            assigneeId: 7101n,
            text: 'чернетка',
            dueAt: due(7),
            status: 'proposed',
          },
        ],
      });
    }

    it('/todo – відкриті нагадування автора команди, дата в його зоні', async () => {
      await seed();
      await send(command('/todo'));
      const zone = 'Europe/Kyiv';
      expect(lastSent().text).toBe(
        [
          uk.todo.headerMine,
          uk.todo.line(
            1,
            formatWhen(new Date(Date.UTC(2030, 0, 10, 8)), zone),
            '@t11_marta',
            'договір',
            `https://t.me/c/${internal()}/2/901`,
          ),
          uk.todo.line(
            2,
            formatWhen(new Date(Date.UTC(2030, 0, 10, 9)), zone),
            '@t11_ivan',
            'мій звіт',
            `https://t.me/c/${internal()}/2/900`,
          ),
        ].join('\n'),
      );
      expect(lastSent().payload.message_thread_id).toBe(SALES);
    });

    it('/todo all – усіх, у зоні того, хто дивиться', async () => {
      await seed();
      await send(command('/todo all', { from: MARTA }));
      const text = lastSent().text;
      expect(text.split('\n')[0]).toBe(uk.todo.headerAll);
      expect(text).toContain('договір');
      expect(text).toContain('мій звіт');
      expect(text).toContain('дизайн');
      // General – посилання без thread_id.
      expect(text).toContain(`https://t.me/c/${internal()}/902`);
      expect(text).not.toMatch(/готове|скасоване|чернетка/);
      // 08:00 UTC у Лісабоні взимку – 08:00.
      expect(text).toContain(formatWhen(new Date(Date.UTC(2030, 0, 10, 8)), 'Europe/Lisbon'));
      expect(text).toContain('08:00');
    });

    it('порожній список', async () => {
      await send(command('/todo', { from: MAX }));
      expect(lastSent().text).toBe(uk.todo.emptyMine);
      await send(command('/todo all'));
      expect(lastSent().text).toBe(uk.todo.emptyAll);
    });
  });

  it('у топіку поза конфігом команди не працюють і нічого не створюють', async () => {
    await send(command('/remind me +2m секрет', { threadId: UNKNOWN_THREAD }));
    await send(command('/todo', { threadId: UNKNOWN_THREAD }));
    expect(telegram.callsOf('sendMessage')).toHaveLength(0);
    expect(await prisma.reminder.count({ where: { chatId: BigInt(GROUP) } })).toBe(0);
    expect(llmCall).not.toHaveBeenCalled();
  });
});
