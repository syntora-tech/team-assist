import type { INestApplication } from '@nestjs/common';
import type { User } from 'grammy/types';
import { DateTime } from 'luxon';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { ClassifierRunner } from '../../src/classifier/classifier.runner';
import { RemindCommand } from '../../src/commands/remind.cmd';
import { ReminderDelivery } from '../../src/commands/reminder-delivery';
import { TopicsLoader } from '../../src/config/topics.loader';
import { PrismaService } from '../../src/db/prisma.service';
import { uk } from '../../src/i18n/uk';
import { PgBossReminderJobs, REMINDER_EXPIRE, REMINDER_FIRE } from '../../src/reminders/jobs';
import { AUTO_PROPOSAL_TTL_MS } from '../../src/reminders/reminders.service';
import { TopicGate } from '../../src/telegram/middlewares/topic-gate';
import { createTestApp } from '../helpers/app';
import type { FakeLlm } from '../helpers/fake-llm';
import { type FakeTelegram, groupMessage, supergroup } from '../helpers/fake-telegram';

// Окремі чати для блоків: throttler Bot API пропускає лише 20 повідомлень на хвилину в групу.
const GROUPS = [-1006192192101, -1006192192102, -1006192192103] as const;
const CHAT_IDS = GROUPS.map((id) => BigInt(id));
let GROUP: number = GROUPS[0];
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
    title: Тест згоди
    threads:
      general: null
      sales: 2`,
).join('\n')}
`;
const MAX: User = { id: 7921, is_bot: false, first_name: 'Сашко', username: 't192_max' };
const MARTA: User = { id: 7922, is_bot: false, first_name: 'Марта', username: 't192_marta' };
const NAZAR: User = { id: 7923, is_bot: false, first_name: 'Назар', username: 't192_nazar' };
const USERS = [MAX, MARTA, NAZAR].map((user) => BigInt(user.id));
const KYIV = 'Europe/Kyiv';
const PROPOSAL = '@t192_marta созвонимося завтра о 10?';

function detectAnswer(what: string, when: string, who = 'me') {
  return { commitment: { who, what, when, timezone: null } };
}

function tomorrowAt(hour: number): DateTime {
  return DateTime.now()
    .setZone(KYIV)
    .plus({ days: 1 })
    .set({ hour, minute: 0, second: 0, millisecond: 0 });
}

describe('Згода другої людини на синк чи обіцянку (T19.2)', () => {
  let app: INestApplication;
  let telegram: FakeTelegram;
  let llm: FakeLlm;
  let prisma: PrismaService;
  let runner: ClassifierRunner;
  let nextCallbackId = 1;

  async function cleanup(): Promise<void> {
    await prisma.reminder.deleteMany({ where: { chatId: { in: CHAT_IDS } } });
    await prisma.moveSuggestion.deleteMany({ where: { chatId: { in: CHAT_IDS } } });
    await prisma.message.deleteMany({ where: { chatId: { in: CHAT_IDS } } });
  }

  async function send(
    text: string,
    from: User = MAX,
    options: { threadId?: number; replyTo?: { message_id: number } } = {},
  ) {
    const message = groupMessage({
      chatId: GROUP,
      threadId: options.threadId,
      text,
      from,
      extra: options.replyTo ? { reply_to_message: options.replyTo as never } : {},
    });
    telegram.push({ message });
    await telegram.drain();
    await runner.idle();
    return message;
  }

  async function react(messageId: number, from: User, emoji = '👍'): Promise<void> {
    telegram.push({
      message_reaction: {
        chat: supergroup(GROUP),
        message_id: messageId,
        user: from,
        date: Math.floor(Date.now() / 1000),
        old_reaction: [],
        new_reaction: [{ type: 'emoji', emoji }],
      },
    });
    await telegram.drain();
  }

  async function press(data: string, botMessageId: number, from: User): Promise<void> {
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
          text: 'домовленість',
        },
      },
    });
    await telegram.drain();
  }

  async function reminders() {
    return prisma.reminder.findMany({ where: { chatId: BigInt(GROUP) } });
  }

  async function only() {
    const [reminder, ...rest] = await reminders();
    expect(rest).toEqual([]);
    return reminder;
  }

  /** MAX пропонує Марті синк завтра о 10 – бот мовчить і чекає її згоди. */
  async function propose(text = PROPOSAL) {
    llm.answer(detectAnswer('синк', 'завтра о 10'));
    const source = await send(text);
    return source;
  }

  function agreedText(when: DateTime): string {
    return uk.autoReminders.agreed('@t192_max і @t192_marta', when.toFormat('dd.MM HH:mm'), 'синк');
  }

  beforeAll(async () => {
    ({ app, telegram, llm } = await createTestApp({ ALLOWED_CHAT_IDS: GROUPS.join(',') }));
    await app.init();
    prisma = app.get(PrismaService);
    runner = app.get(ClassifierRunner);
    await app.get(TopicsLoader).load(TOPICS_YAML);
    await telegram.waitForPolling();
  });

  beforeEach(async () => {
    await cleanup();
    await prisma.user.deleteMany({ where: { tgId: { in: USERS } } });
    llm.requests.length = 0;
    // Марта й Назар писали в чат – отже, учасники.
    await send('привіт', MARTA);
    await send('привіт', NAZAR);
    telegram.calls.length = 0;
  });

  afterAll(async () => {
    await cleanup();
    await prisma.user.deleteMany({ where: { tgId: { in: USERS } } });
    await app.close();
  });

  describe('очікування і згода', () => {
    beforeAll(() => {
      GROUP = GROUPS[0];
    });

    it('пропозиція відомому учаснику: бот мовчить, awaiting від адресата, expire через 2 год', async () => {
      const before = Date.now();
      const source = await propose();

      expect(telegram.callsOf('sendMessage')).toEqual([]);
      const reminder = await only();
      expect(reminder).toMatchObject({
        status: 'awaiting',
        origin: 'auto',
        creatorId: BigInt(MAX.id),
        assigneeId: BigInt(MAX.id),
        partnerId: BigInt(MARTA.id),
        awaitingFrom: BigInt(MARTA.id),
        consentMessageId: BigInt(source.message_id),
        sourceMessageId: BigInt(source.message_id),
        text: 'синк',
        botMessageId: null,
      });
      expect(reminder?.dueAt.getTime()).toBe(tomorrowAt(10).toMillis());

      const boss = await app.get(PgBossReminderJobs).instance();
      const [job] = await boss.findJobs(REMINDER_EXPIRE, { data: { reminderId: reminder?.id } });
      const startAfter = job?.startAfter.getTime() ?? 0;
      expect(startAfter).toBeGreaterThanOrEqual(before + AUTO_PROPOSAL_TTL_MS - 1_000);
      expect(startAfter).toBeLessThanOrEqual(Date.now() + AUTO_PROPOSAL_TTL_MS);
    });

    it('згода реплаєм: scheduled, «⏰ Нагадаю @a і @b …» з [Скасувати], job reminder.fire', async () => {
      const source = await propose();

      await send('ок', MARTA, { replyTo: source });

      const reminder = await only();
      expect(reminder).toMatchObject({ status: 'scheduled', awaitingFrom: null });
      expect(reminder?.jobId).not.toBeNull();
      const boss = await app.get(PgBossReminderJobs).instance();
      expect(await boss.findJobs(REMINDER_FIRE, { id: reminder?.jobId ?? '' })).toHaveLength(1);

      const sent = telegram.callsOf('sendMessage');
      expect(sent).toHaveLength(1);
      expect(sent[0]?.payload).toMatchObject({
        chat_id: GROUP,
        text: agreedText(tomorrowAt(10)),
        reply_parameters: { message_id: source.message_id },
        reply_markup: {
          inline_keyboard: [[{ text: 'Скасувати', callback_data: `rm:drop:${reminder?.id}` }]],
        },
      });
      expect(String(sent[0]?.payload.text)).toBe(
        `⏰ Нагадаю @t192_max і @t192_marta ${tomorrowAt(10).toFormat('dd.MM HH:mm')}: синк`,
      );
      expect(reminder?.botMessageId).not.toBeNull();
      // Відповідь «ок» далі в класифікатор не пішла.
      expect(llm.requests).toHaveLength(1);
    });

    it('згода наступним повідомленням у тому ж топіку протягом 30 хв', async () => {
      await propose();

      await send('добре', MARTA);

      expect((await only())?.status).toBe('scheduled');
      expect(telegram.callsOf('sendMessage')).toHaveLength(1);
    });

    it('наступне повідомлення через 30 хв, в іншому топіку чи реплаєм на інше – не згода', async () => {
      const source = await propose();

      await send('ок', MARTA, { threadId: 2 });
      await send('ок', MARTA, { replyTo: { message_id: 1 } });
      expect((await only())?.status).toBe('awaiting');

      await prisma.reminder.updateMany({
        where: { chatId: BigInt(GROUP) },
        data: { consentAskedAt: new Date(Date.now() - 31 * 60 * 1_000) },
      });
      await send('ок', MARTA);
      expect((await only())?.status).toBe('awaiting');

      // Реплай саме на пропозицію рахується й після 30 хв.
      await send('ок', MARTA, { replyTo: source });
      expect((await only())?.status).toBe('scheduled');
    });

    it('не перше повідомлення адресата після пропозиції – не згода (лише реплаєм)', async () => {
      const source = await propose();

      await send('привіт усім', MARTA);
      await send('ок', MARTA);
      expect((await only())?.status).toBe('awaiting');

      await send('ок', MARTA, { replyTo: source });
      expect((await only())?.status).toBe('scheduled');
    });

    it('згода реакцією адресата на пропозицію', async () => {
      const source = await propose();

      await react(source.message_id, MARTA, '🤝');

      expect((await only())?.status).toBe('scheduled');
      expect(telegram.callsOf('sendMessage').at(-1)?.payload.text).toBe(agreedText(tomorrowAt(10)));
    });

    it('реакція стороннього, автора чи не зі списку – не згода; текст автора – теж', async () => {
      const source = await propose();

      await react(source.message_id, NAZAR);
      await react(source.message_id, MAX);
      await react(source.message_id, MARTA, '👎');
      await send('ок', NAZAR, { replyTo: source });
      await send('ок', MAX);

      expect((await only())?.status).toBe('awaiting');
      expect(telegram.callsOf('sendMessage')).toEqual([]);
    });
  });

  describe('відмова, контрпропозиція, таймаут, скасування', () => {
    beforeAll(() => {
      GROUP = GROUPS[1];
    });

    it('відмова – cancelled, бот нічого не пише', async () => {
      const source = await propose();

      await send('ні, не можу', MARTA, { replyTo: source });

      expect((await only())?.status).toBe('cancelled');
      expect(telegram.callsOf('sendMessage')).toEqual([]);
      expect(llm.requests).toHaveLength(1);
    });

    it('відмова наступним повідомленням; «ні, завтра о 10 не можу» – відмова, не контрпропозиція', async () => {
      await propose();
      await send('нет', MARTA);
      expect((await only())?.status).toBe('cancelled');

      await cleanup();
      await send('привіт', MARTA);
      const source = await propose();
      await send('ні, завтра о 10 не можу', MARTA, { replyTo: source });
      expect((await only())?.status).toBe('cancelled');
      expect(llm.requests).toHaveLength(2);
    });

    it('контрпропозиція з тим самим часом – згода', async () => {
      const source = await propose();
      await send('ок, завтра о 10', MARTA, { replyTo: source });
      expect((await only())?.status).toBe('scheduled');
    });

    it('контрпропозиція: новий час і чекаємо згоди автора; згода автора реплаєм на неї', async () => {
      const source = await propose();
      llm.answer({
        due_at_local: tomorrowAt(15).toFormat("yyyy-MM-dd'T'HH:mm"),
        assignee: 'me',
        text: '',
        confidence: 0.9,
      });

      const counter = await send('давай краще завтра о 15', MARTA, { replyTo: source });

      const waiting = await only();
      expect(waiting).toMatchObject({
        status: 'awaiting',
        awaitingFrom: BigInt(MAX.id),
        consentMessageId: BigInt(counter.message_id),
      });
      expect(waiting?.dueAt.getTime()).toBe(tomorrowAt(15).toMillis());
      expect(telegram.callsOf('sendMessage')).toEqual([]);
      // Марта сама вже не може погодитися за автора.
      await react(counter.message_id, MARTA);
      expect((await only())?.status).toBe('awaiting');

      await send('ок', MAX, { replyTo: counter });

      expect((await only())?.status).toBe('scheduled');
      expect(telegram.callsOf('sendMessage').at(-1)?.payload.text).toBe(agreedText(tomorrowAt(15)));
      // detect_commitment для пропозиції і parse_reminder для контрпропозиції – і все.
      expect(llm.requests).toHaveLength(2);
    });

    it('контрпропозиція – згода автора реакцією на неї', async () => {
      const source = await propose();
      llm.answer({
        due_at_local: tomorrowAt(16).toFormat("yyyy-MM-dd'T'HH:mm"),
        assignee: 'me',
        text: '',
        confidence: 0.9,
      });
      const counter = await send('може завтра о 16?', MARTA, { replyTo: source });

      await react(counter.message_id, MAX, '❤');

      const reminder = await only();
      expect(reminder?.status).toBe('scheduled');
      expect(reminder?.dueAt.getTime()).toBe(tomorrowAt(16).toMillis());
    });

    it('2 год без згоди – cancelled тихо: нічого не пишемо й не редагуємо', async () => {
      await propose();
      const reminder = await only();

      await app.get(RemindCommand).handleExpire({ reminderId: reminder?.id ?? '' });

      expect((await only())?.status).toBe('cancelled');
      expect(telegram.callsOf('sendMessage')).toEqual([]);
      expect(telegram.callsOf('editMessageText')).toEqual([]);
      // Пізня згода вже нічого не змінює.
      await send('ок', MARTA);
      expect((await only())?.status).toBe('cancelled');
    });

    it('[Скасувати]: сторонній – ні; другий учасник – cancelled, кнопку прибрано', async () => {
      const source = await propose();
      await send('ок', MARTA, { replyTo: source });
      const reminder = await only();
      const botMessageId = Number(reminder?.botMessageId);

      await press(`rm:drop:${reminder?.id}`, botMessageId, NAZAR);
      expect((await only())?.status).toBe('scheduled');
      expect(telegram.callsOf('answerCallbackQuery').at(-1)?.payload.text).toBe(
        uk.autoReminders.agreedToasts.notAllowed,
      );

      await press(`rm:drop:${reminder?.id}`, botMessageId, MARTA);
      expect((await only())?.status).toBe('cancelled');
      const edit = telegram.callsOf('editMessageText').at(-1)?.payload;
      expect(edit).toMatchObject({
        message_id: botMessageId,
        text: uk.reminders.cancelled(agreedText(tomorrowAt(10))),
      });
      expect(edit?.reply_markup).toBeUndefined();
    });

    it('доставка згадує обох учасників', async () => {
      const source = await propose();
      await send('го', MARTA, { replyTo: source });
      const reminder = await only();

      await app.get(ReminderDelivery).handleFire({
        reminderId: reminder?.id ?? '',
        jobId: reminder?.jobId ?? '',
        scheduledAt: null,
      });

      expect(telegram.callsOf('sendMessage').at(-1)?.payload.text).toBe(
        uk.reminders.delivery.text('@t192_max і @t192_marta', 'синк'),
      );
      expect((await only())?.status).toBe('sent');

      // [Готово] може натиснути й другий учасник.
      const delivered = Number((await only())?.botMessageId);
      await press(`rm:done:${reminder?.id}`, delivered, MARTA);
      expect((await only())?.status).toBe('done');
    });
  });

  describe('поведінка T19 і allowlist', () => {
    beforeAll(() => {
      GROUP = GROUPS[2];
    });

    it('адресат невідомий – пропозиція T19 автору одразу', async () => {
      await propose('@t192_ghost созвонимося завтра о 10?');

      const reminder = await only();
      expect(reminder).toMatchObject({ status: 'proposed', partnerId: null, awaitingFrom: null });
      expect(String(telegram.callsOf('sendMessage').at(-1)?.payload.text)).toMatch(/^⏰ Нагадати/);
    });

    it('не пропозиція («завтра о 15 сінканемося» реплаєм) – поведінка T19', async () => {
      const question = await send('Треба обговорити рейт', MARTA);
      llm.answer(detectAnswer('синк', 'завтра о 15'));

      await send('завтра о 15 сінканемося', MAX, { replyTo: question });

      expect(await only()).toMatchObject({ status: 'proposed', text: 'синк з @t192_marta' });
    });

    it('реакція на повідомлення з топіка поза конфігом – нічого в БД, лише лічильник', async () => {
      const gate = app.get(TopicGate);
      const outside = await send('завтра о 10 созвонимося?', MAX, { threadId: 99 });
      const ignoredBefore = gate.ignoredCount;

      await react(outside.message_id, MARTA);
      await react(987_654, MARTA);

      expect(gate.ignoredCount - ignoredBefore).toBe(2);
      expect(await reminders()).toEqual([]);
      expect(await prisma.message.count({ where: { chatId: BigInt(GROUP), threadId: 99n } })).toBe(
        0,
      );
      expect(llm.requests).toEqual([]);
      expect(telegram.callsOf('sendMessage')).toEqual([]);
    });
  });
});
