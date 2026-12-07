import type { INestApplication } from '@nestjs/common';
import type { User } from 'grammy/types';
import { DateTime } from 'luxon';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { ClassifierRunner } from '../../src/classifier/classifier.runner';
import {
  SuggestionEvents,
  type SuggestionCreatedEvent,
} from '../../src/classifier/suggestion-events';
import { RemindCommand, remindButton } from '../../src/commands/remind.cmd';
import { TopicsLoader } from '../../src/config/topics.loader';
import { PrismaService } from '../../src/db/prisma.service';
import { uk } from '../../src/i18n/uk';
import { AutoRemindersService } from '../../src/reminders/auto-reminders.service';
import { formatShort } from '../../src/reminders/format';
import { PgBossReminderJobs, REMINDER_EXPIRE } from '../../src/reminders/jobs';
import { AUTO_PROPOSAL_TTL_MS, RemindersService } from '../../src/reminders/reminders.service';
import { createTestApp } from '../helpers/app';
import type { FakeLlm } from '../helpers/fake-llm';
import { type FakeTelegram, groupMessage, supergroup } from '../helpers/fake-telegram';

// Окремі чати для блоків: throttler Bot API пропускає лише 20 повідомлень на хвилину в групу.
const GROUPS = [-1006161616101, -1006161616102, -1006161616103, -1006161616104] as const;
const CHAT_IDS = GROUPS.map((id) => BigInt(id));
let GROUP: number = GROUPS[0];
const SALES = 2;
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
    title: Тест автодетекту
    threads:
      general: null
      sales: ${SALES}`,
).join('\n')}
`;
const MAX: User = { id: 7801, is_bot: false, first_name: 'Сашко', username: 't13_max' };
const MARTA: User = { id: 7802, is_bot: false, first_name: 'Марта', username: 't13_marta' };
const NAZAR: User = { id: 7803, is_bot: false, first_name: 'Назар', username: 't19_nazar' };
const USERS = [MAX, MARTA, NAZAR].map((user) => BigInt(user.id));
const KYIV = 'Europe/Kyiv';
const PROMISE = 'Завтра о 10 напишу QA Harbour щодо тестувальників на проєкт, домовились';

function classifyAnswer(
  topicKey: string,
  confidence: number,
  commitment: { who: string; what: string; when: string } | null,
) {
  return { topic_key: topicKey, confidence, reason: 'тест', commitment };
}

function parseAnswer(dueAtLocal: string, confidence = 0.9) {
  return { due_at_local: dueAtLocal, assignee: 'me', text: '', confidence };
}

describe('Автодетект обіцянок (T13)', () => {
  let app: INestApplication;
  let telegram: FakeTelegram;
  let llm: FakeLlm;
  let prisma: PrismaService;
  let runner: ClassifierRunner;
  let nextCallbackId = 1;
  const events: SuggestionCreatedEvent[] = [];

  async function cleanup(): Promise<void> {
    await prisma.reminder.deleteMany({ where: { chatId: { in: CHAT_IDS } } });
    await prisma.moveSuggestion.deleteMany({ where: { chatId: { in: CHAT_IDS } } });
    await prisma.message.deleteMany({ where: { chatId: { in: CHAT_IDS } } });
  }

  async function send(text: string, from: User = MAX, threadId?: number) {
    const message = groupMessage({ chatId: GROUP, threadId, text, from });
    telegram.push({ message });
    await telegram.drain();
    await runner.idle();
    return message;
  }

  async function press(data: string, botMessageId: number, from: User = MAX): Promise<void> {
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
          text: 'пропозиція',
        },
      },
    });
    await telegram.drain();
  }

  function tomorrowAt10(): DateTime {
    return DateTime.now()
      .setZone('Europe/Kyiv')
      .plus({ days: 1 })
      .set({ hour: 10, minute: 0, second: 0, millisecond: 0 });
  }

  async function reminders() {
    return prisma.reminder.findMany({ where: { chatId: BigInt(GROUP) } });
  }

  beforeAll(async () => {
    ({ app, telegram, llm } = await createTestApp({ ALLOWED_CHAT_IDS: GROUPS.join(',') }));
    await app.init();
    prisma = app.get(PrismaService);
    runner = app.get(ClassifierRunner);
    app.get(SuggestionEvents).onCreated((event) => {
      events.push(event);
    });
    await app.get(TopicsLoader).load(TOPICS_YAML);
    await telegram.waitForPolling();
  });

  beforeEach(async () => {
    await cleanup();
    await prisma.user.deleteMany({ where: { tgId: { in: USERS } } });
    events.length = 0;
    llm.requests.length = 0;
    // Марта писала в чат – тож її знає парсер.
    await send('привіт', MARTA);
    await prisma.moveSuggestion.deleteMany({ where: { chatId: { in: CHAT_IDS } } });
    telegram.calls.length = 0;
  });

  afterAll(async () => {
    await cleanup();
    await prisma.user.deleteMany({ where: { tgId: { in: USERS } } });
    await app.close();
  });

  describe('пропозиція окремим повідомленням', () => {
    it('обіцянка з датою: proposed, origin auto, «⏰ Нагадати …?» з [Так] [Ні]', async () => {
      const due = tomorrowAt10();
      llm.answer(
        classifyAnswer('general', 0.9, {
          who: 'me',
          what: 'написати QA Harbour',
          when: 'завтра о 10',
        }),
      );

      const source = await send(PROMISE);
      // «завтра о 10» розбирає детермінований парсер T19: без parse_reminder.
      expect(llm.requests).toHaveLength(1);

      const [reminder, ...rest] = await reminders();
      expect(rest).toEqual([]);
      expect(reminder).toMatchObject({
        status: 'proposed',
        origin: 'auto',
        threadId: null,
        sourceMessageId: BigInt(source.message_id),
        creatorId: BigInt(MAX.id),
        assigneeId: BigInt(MAX.id),
        text: 'написати QA Harbour',
      });
      expect(reminder?.dueAt.getTime()).toBe(due.toMillis());

      const sent = telegram.callsOf('sendMessage');
      expect(sent).toHaveLength(1);
      expect(sent[0]?.payload).toMatchObject({
        chat_id: GROUP,
        // Автор без /tz – зона й підказка (T19).
        text: uk.autoReminders.proposeWithZone(
          '@t13_max',
          due.toFormat('dd.MM HH:mm'),
          KYIV,
          'написати QA Harbour',
        ),
        reply_parameters: { message_id: source.message_id },
        disable_notification: true,
        reply_markup: {
          inline_keyboard: [
            [
              { text: 'Так', callback_data: `rm:ok:${reminder?.id}` },
              { text: 'Ні', callback_data: `rm:cancel:${reminder?.id}` },
            ],
          ],
        },
      });
      expect(reminder?.botMessageId).not.toBeNull();

      // Автоскасування через 2 год.
      const boss = await app.get(PgBossReminderJobs).instance();
      const jobs = await boss.findJobs(REMINDER_EXPIRE, { data: { reminderId: reminder?.id } });
      expect(jobs).toHaveLength(1);
      const startAfter = new Date(jobs[0]?.startAfter ?? 0).getTime();
      expect(startAfter).toBeGreaterThan(Date.now() + AUTO_PROPOSAL_TTL_MS - 60_000);
    });

    it('обіцянка без дати (низька впевненість парсера) → нічого', async () => {
      llm
        .answer(classifyAnswer('general', 0.9, { who: 'me', what: 'подивитись', when: 'колись' }))
        .answer(parseAnswer(tomorrowAt10().toFormat("yyyy-MM-dd'T'HH:mm"), 0.2));

      await send(PROMISE);

      expect(await reminders()).toEqual([]);
      expect(telegram.callsOf('sendMessage')).toEqual([]);
      // Обидві відповіді спожито: класифікатор і парсер часу.
      expect(llm.requests).toHaveLength(2);

      // Порожній when – без виклику парсера.
      llm.answer(classifyAnswer('general', 0.9, { who: 'me', what: 'подивитись', when: '' }));
      await send(`${PROMISE} ще раз`);
      expect(await reminders()).toEqual([]);
      expect(llm.requests).toHaveLength(3);
    });

    it('дата в минулому → нічого, без другого виклику LLM', async () => {
      llm.answer(
        classifyAnswer('general', 0.9, { who: 'me', what: 'звіт', when: '01.01.2020 10:00' }),
      );

      await send(PROMISE);

      expect(await reminders()).toEqual([]);
      expect(telegram.callsOf('sendMessage')).toEqual([]);
      expect(llm.requests).toHaveLength(1);
    });

    it('виконавець: @username учасника чи його first_name – він; невідомий – автор (T19)', async () => {
      const day = DateTime.now().setZone('Europe/Kyiv').plus({ days: 3 });
      const when = `${day.toFormat('dd.MM.yyyy')} 12:00`;
      const assignees = async (who: string) => {
        await cleanup();
        await send('привіт', MARTA);
        llm.answer(classifyAnswer('general', 0.9, { who, what: 'рахунок', when }));
        await send(PROMISE);
        return (await reminders()).map((reminder) => reminder.assigneeId);
      };

      expect(await assignees('@t13_marta')).toEqual([BigInt(MARTA.id)]);
      // Причина (б) з T19: ім'я замість @username давало null і жодної пропозиції.
      expect(await assignees('Марта')).toEqual([BigInt(MARTA.id)]);
      expect(await assignees('марта')).toEqual([BigInt(MARTA.id)]);
      expect(await assignees('@t13_nobody')).toEqual([BigInt(MAX.id)]);
      expect(await assignees('Марко')).toEqual([BigInt(MAX.id)]);
      // П'ять пропозицій в одну групу: throttler Bot API пропускає не частіше ніж раз на секунду,
      // тож тест ішов ~4,9 с з лімітом 5 с і падав на повільному CI.
    }, 15_000);

    it('кілька учасників з тим самим first_name → автор', async () => {
      const twin: User = { ...NAZAR, first_name: 'Марта' };
      await send('я теж тут', twin);
      const when = `${DateTime.now().setZone(KYIV).plus({ days: 3 }).toFormat('dd.MM.yyyy')} 12:00`;
      llm.answer(classifyAnswer('general', 0.9, { who: 'Марта', what: 'рахунок', when }));
      await send(PROMISE);
      expect((await reminders()).map((reminder) => reminder.assigneeId)).toEqual([BigInt(MAX.id)]);
    });

    it('commitment: null → нічого', async () => {
      llm.answer(classifyAnswer('general', 0.9, null));
      await send(PROMISE);
      expect(await reminders()).toEqual([]);
    });

    it('пауза чату → без LLM і без пропозиції', async () => {
      await prisma.chat.update({ where: { id: BigInt(GROUP) }, data: { paused: true } });
      try {
        await send(PROMISE);
        expect(llm.requests).toEqual([]);
        expect(await reminders()).toEqual([]);
      } finally {
        await prisma.chat.update({ where: { id: BigInt(GROUP) }, data: { paused: false } });
      }
    });
  });

  describe('кнопки і автоскасування', () => {
    beforeAll(() => {
      GROUP = GROUPS[1];
    });

    async function proposed() {
      llm.answer(classifyAnswer('general', 0.9, { who: 'me', what: 'звіт', when: '+2h' }));
      await send(PROMISE);
      const [reminder] = await reminders();
      if (!reminder?.botMessageId) {
        throw new Error('немає пропозиції');
      }
      return { reminder, botMessageId: Number(reminder.botMessageId) };
    }

    it('[Так] від автора → scheduled', async () => {
      const { reminder, botMessageId } = await proposed();
      await press(`rm:ok:${reminder.id}`, botMessageId);
      expect((await reminders())[0]?.status).toBe('scheduled');
      const edit = telegram.callsOf('editMessageText').at(-1);
      expect(String(edit?.payload.text)).toMatch(
        /^⏰ Нагадати @t13_max .* \(Europe\/Kyiv\): звіт\?\nІнша таймзона – \/tz Europe\/…\n✓ Заплановано$/,
      );
    });

    it('[Ні] → cancelled', async () => {
      const { reminder, botMessageId } = await proposed();
      await press(`rm:cancel:${reminder.id}`, botMessageId);
      expect((await reminders())[0]?.status).toBe('cancelled');
    });

    it('2 год без відповіді → cancelled, кнопки прибрано (повідомлення не видаляємо)', async () => {
      const { reminder, botMessageId } = await proposed();
      telegram.calls.length = 0;

      await app.get(RemindCommand).handleExpire({ reminderId: reminder.id });

      expect((await reminders())[0]?.status).toBe('cancelled');
      const edit = telegram.callsOf('editMessageText').at(-1);
      expect(edit?.payload).toMatchObject({
        message_id: botMessageId,
        text: uk.autoReminders.expired(
          uk.autoReminders.proposeWithZone(
            '@t13_max',
            formatShort(reminder.dueAt, KYIV),
            KYIV,
            'звіт',
          ),
        ),
      });
      expect(edit?.payload.reply_markup).toBeUndefined();
      expect(telegram.callsOf('deleteMessage')).toEqual([]);
    });

    it('перенесення + обіцянка → reminderId у suggestion.created, другого повідомлення немає', async () => {
      llm.answer(classifyAnswer('sales', 0.9, { who: 'me', what: 'звіт', when: '+2h' }));
      await send(PROMISE);

      const [reminder] = await reminders();
      expect(reminder).toMatchObject({ status: 'proposed', origin: 'auto', botMessageId: null });
      expect(events).toMatchObject([{ topicKey: 'sales', reminderId: reminder?.id }]);
      // Одне повідомлення – пропозиція перенесення (T06) з кнопкою [⏰ Нагадати] в останньому рядку.
      const sent = telegram.callsOf('sendMessage');
      expect(sent).toHaveLength(1);
      const markup = sent[0]?.payload.reply_markup as {
        inline_keyboard: { text: string; callback_data: string }[][];
      };
      expect(markup.inline_keyboard.at(-1)).toEqual([remindButton(reminder?.id ?? '')]);
      expect(remindButton(reminder?.id ?? '')).toEqual({
        text: '⏰ Нагадати',
        callback_data: `rm:ok:${reminder?.id}`,
      });
      expect(Buffer.byteLength(`rm:ok:${reminder?.id}`)).toBeLessThanOrEqual(64);

      // [⏰ Нагадати] – те саме [Так].
      await press(`rm:ok:${reminder?.id}`, 999_999);
      expect((await reminders())[0]?.status).toBe('scheduled');

      // Після перенесення (T07) нагадування стосується цільового топіка й нового повідомлення.
      const moved = await app
        .get(RemindersService)
        .retargetAfterMove(
          BigInt(GROUP),
          [reminder?.sourceMessageId ?? 0n],
          BigInt(SALES),
          777_777n,
        );
      expect(moved).toBe(1);
      expect((await reminders())[0]).toMatchObject({
        threadId: BigInt(SALES),
        sourceMessageId: 777_777n,
      });
    });
  });

  describe('автонагадування з фраз (T19)', () => {
    const BERLIN = 'Клієнту з Берліна завтра о 13:00 відпишу щодо оцінки DeFi-протоколу';

    beforeAll(() => {
      GROUP = GROUPS[2];
    });

    afterEach(async () => {
      await prisma.user.updateMany({ where: { tgId: { in: USERS } }, data: { timezone: null } });
      await prisma.chat.update({ where: { id: BigInt(GROUP) }, data: { timezone: KYIV } });
    });

    function detectAnswer(what: string, when: string, who = 'me', timezone: string | null = null) {
      return { commitment: { who, what, when, timezone } };
    }

    function tomorrowAt(hour: number, zone = KYIV): DateTime {
      return DateTime.now()
        .setZone(zone)
        .plus({ days: 1 })
        .set({ hour, minute: 0, second: 0, millisecond: 0 });
    }

    async function reply(text: string, to: { message_id: number }, from: User = MAX) {
      const message = groupMessage({
        chatId: GROUP,
        text,
        from,
        extra: { reply_to_message: to as never },
      });
      telegram.push({ message });
      await telegram.drain();
      await runner.idle();
      return message;
    }

    function toolOf(index: number): string | undefined {
      const choice = llm.requests[index]?.tool_choice;
      return choice?.type === 'tool' ? choice.name : undefined;
    }

    it('причина (а): cooldown перенесення не блокує обіцянку; «завтра о 13:00» – без parse_reminder', async () => {
      // Автор щойно отримав пропозицію перенесення.
      await prisma.moveSuggestion.create({
        data: {
          chatId: BigInt(GROUP),
          messageIds: [1n],
          authorId: BigInt(MAX.id),
          confidence: 0.9,
          reason: 'тест',
          status: 'pending',
        },
      });
      llm.answer(detectAnswer('відписати клієнту з Берліна щодо оцінки', 'завтра о 13:00'));

      const source = await send(BERLIN);

      expect(llm.requests).toHaveLength(1);
      expect(toolOf(0)).toBe('detect_commitment');
      const [reminder, ...rest] = await reminders();
      expect(rest).toEqual([]);
      expect(reminder).toMatchObject({
        status: 'proposed',
        origin: 'auto',
        sourceMessageId: BigInt(source.message_id),
        assigneeId: BigInt(MAX.id),
      });
      expect(reminder?.dueAt.getTime()).toBe(tomorrowAt(13).toMillis());
      expect(telegram.callsOf('sendMessage').at(-1)?.payload.text).toBe(
        uk.autoReminders.proposeWithZone(
          '@t13_max',
          tomorrowAt(13).toFormat('dd.MM HH:mm'),
          KYIV,
          'відписати клієнту з Берліна щодо оцінки',
        ),
      );
    });

    it('ручний /move не запускає паузу перенесення; пропозиція бота – запускає', async () => {
      const suggestion = (reason: string) =>
        prisma.moveSuggestion.create({
          data: {
            chatId: BigInt(GROUP),
            messageIds: [1n],
            authorId: BigInt(MAX.id),
            confidence: null,
            reason,
            status: 'moved',
          },
        });
      const LEAD =
        'Написали з агенції Northbound, хочуть двох сеньйорів на React, рейт до 45 $/год';

      await suggestion('manual');
      llm.answer(classifyAnswer('sales', 0.9, null));
      await send(LEAD);
      expect(llm.requests).toHaveLength(1);
      expect(
        await prisma.moveSuggestion.count({ where: { chatId: BigInt(GROUP), status: 'pending' } }),
      ).toBe(1);

      await cleanup();
      await suggestion('тест');
      await send(LEAD);
      expect(llm.requests).toHaveLength(1);
    });

    it('smoke 02.12: та сама фраза пройшла класифікацію (sales, 0.9) – обіцянка не губиться', async () => {
      llm.answer(
        classifyAnswer('sales', 0.9, {
          who: 'Іван',
          what: 'відписати клієнту з Берліна щодо оцінки DeFi-протоколу',
          when: 'завтра о 13:00',
        }),
      );

      await send(BERLIN);

      // Один виклик: when розбирає детермінований парсер, невідоме ім'я – автор.
      expect(llm.requests).toHaveLength(1);
      const [reminder, ...rest] = await reminders();
      expect(rest).toEqual([]);
      expect(reminder).toMatchObject({
        status: 'proposed',
        origin: 'auto',
        assigneeId: BigInt(MAX.id),
        botMessageId: null,
      });
      expect(reminder?.dueAt.getTime()).toBe(tomorrowAt(13).toMillis());
      // Кнопка [⏰ Нагадати] у пропозиції перенесення.
      const markup = telegram.callsOf('sendMessage').at(-1)?.payload.reply_markup as {
        inline_keyboard: { callback_data: string }[][];
      };
      expect(markup.inline_keyboard.at(-1)?.[0]?.callback_data).toBe(`rm:ok:${reminder?.id}`);
    });

    it('реплай і короткий текст з маркером часу – пропозиція нагадування, без перенесення', async () => {
      const question = await send('Коли буде оцінка по DeFi?', MARTA);
      llm.answer(detectAnswer('скинути оцінку', 'завтра вранці'));

      await reply('Завтра вранці скину', question);

      expect(llm.requests.map((_, index) => toolOf(index))).toEqual(['detect_commitment']);
      const [reminder] = await reminders();
      expect(reminder?.dueAt.getTime()).toBe(tomorrowAt(10).toMillis());
      expect(await prisma.moveSuggestion.count({ where: { chatId: BigInt(GROUP) } })).toBe(0);
    });

    it('без маркера часу LLM не викликається', async () => {
      await send('ок, дякую');
      await send('Подивлюсь кейс Northbound і скажу, що думаю, по ньому багато питань', MAX);
      // Друге повідомлення пройшло фільтр перенесення: лише classify, без обіцянки.
      expect(llm.requests.map((_, index) => toolOf(index))).toEqual(['classify_message']);
      expect(await reminders()).toEqual([]);
    });

    it('друга пропозиція на те саме повідомлення не створюється', async () => {
      llm.answer(detectAnswer('відписати', 'завтра о 13:00'));
      const source = await reply('завтра о 13:00 відпишу', { message_id: 1 });
      expect(await reminders()).toHaveLength(1);

      const second = await app.get(AutoRemindersService).prepare({
        chatId: GROUP,
        threadId: null,
        messageId: source.message_id,
        authorId: MAX.id,
        llmExcluded: false,
        commitment: { who: 'me', what: 'відписати', when: 'завтра о 13:00' },
        sync: null,
        now: new Date(),
      });
      expect(second).toBeNull();
      expect(await reminders()).toHaveLength(1);
    });

    it('топік поза конфігом – нічого: ні LLM, ні БД', async () => {
      await send('завтра о 13:00 відпишу клієнту щодо конфіденційного проєкту', MAX, 99);
      expect(llm.requests).toEqual([]);
      expect(await reminders()).toEqual([]);
      expect(await prisma.message.count({ where: { chatId: BigInt(GROUP), threadId: 99n } })).toBe(
        0,
      );
    });

    it('синк реплаєм – «синк з @автор» автору фрази', async () => {
      const question = await send('Треба обговорити рейт для Northbound', MARTA);
      llm.answer(detectAnswer('синк', 'завтра о 15'));

      await reply('завтра о 15 сінканемося', question);

      const [reminder] = await reminders();
      expect(reminder).toMatchObject({
        text: uk.autoReminders.sync('@t13_marta'),
        assigneeId: BigInt(MAX.id),
      });
      expect(reminder?.text).toBe('синк з @t13_marta');
      expect(reminder?.dueAt.getTime()).toBe(tomorrowAt(15).toMillis());
    });

    it('T19.1: «@olena_design давай сінканемося через 5 хв» – синк автору на now + 5 хв', async () => {
      const text = '@olena_design давай сінканемося через 5 хв';
      llm.answer(
        classifyAnswer('general', 0.2, { who: '@olena_design', what: 'синк', when: 'через 5 хв' }),
      );

      const before = Date.now();
      const source = await send(text);
      const after = Date.now();

      // Один виклик LLM: «через 5 хв» розбирає детермінований парсер, без parse_reminder.
      expect(llm.requests.map((_, index) => toolOf(index))).toEqual(['classify_message']);
      const [reminder, ...rest] = await reminders();
      expect(rest).toEqual([]);
      expect(reminder).toMatchObject({
        status: 'proposed',
        origin: 'auto',
        sourceMessageId: BigInt(source.message_id),
        creatorId: BigInt(MAX.id),
        assigneeId: BigInt(MAX.id),
        text: uk.autoReminders.sync('@olena_design'),
      });
      const due = reminder?.dueAt.getTime() ?? 0;
      expect(due).toBeGreaterThanOrEqual(before + 5 * 60 * 1_000);
      expect(due).toBeLessThanOrEqual(after + 5 * 60 * 1_000);
      const proposal = telegram.callsOf('sendMessage').at(-1)?.payload;
      expect(proposal?.text).toContain('синк з @olena_design');
      expect(proposal?.reply_parameters).toMatchObject({ message_id: source.message_id });
    });

    it('синк з @username у тексті', async () => {
      llm.answer(detectAnswer('синк', 'в обід', '@t13_marta'));
      await send('в обід созвонимося з @t13_marta');
      const [reminder] = await reminders();
      expect(reminder).toMatchObject({ text: 'синк з @t13_marta', assigneeId: BigInt(MAX.id) });
    });

    it('зона чату з конфігу замість DEFAULT_TIMEZONE; /tz автора має пріоритет', async () => {
      await prisma.chat.update({
        where: { id: BigInt(GROUP) },
        data: { timezone: 'Europe/Lisbon' },
      });
      llm.answer(detectAnswer('відписати', 'завтра о 13:00'));
      await reply('завтра о 13:00 відпишу', { message_id: 1 });
      expect((await reminders())[0]?.dueAt.getTime()).toBe(
        tomorrowAt(13, 'Europe/Lisbon').toMillis(),
      );
      expect(String(telegram.callsOf('sendMessage').at(-1)?.payload.text)).toContain(
        '(Europe/Lisbon)',
      );

      await cleanup();
      await send('привіт', MARTA);
      await prisma.user.update({ where: { tgId: BigInt(MAX.id) }, data: { timezone: KYIV } });
      llm.answer(detectAnswer('відписати', 'завтра о 13:00'));
      await reply('завтра о 13:00 відпишу', { message_id: 1 });
      expect((await reminders())[0]?.dueAt.getTime()).toBe(tomorrowAt(13).toMillis());
      // Автор із /tz – без зони й підказки.
      expect(telegram.callsOf('sendMessage').at(-1)?.payload.text).toBe(
        uk.autoReminders.propose('@t13_max', tomorrowAt(13).toFormat('dd.MM HH:mm'), 'відписати'),
      );
    });

    it('автор у Києві, виконавець у Лісабоні: час рахуємо в Києві, показуємо в Лісабоні', async () => {
      await prisma.user.update({
        where: { tgId: BigInt(MARTA.id) },
        data: { timezone: 'Europe/Lisbon' },
      });
      llm.answer(detectAnswer('надіслати рахунок', 'завтра о 13:00', '@t13_marta'));

      await reply('@t13_marta завтра о 13:00 надішле рахунок', { message_id: 1 });

      const [reminder] = await reminders();
      expect(reminder?.assigneeId).toBe(BigInt(MARTA.id));
      expect(reminder?.dueAt.getTime()).toBe(tomorrowAt(13).toMillis());
      const lisbon = DateTime.fromMillis(tomorrowAt(13).toMillis(), { zone: 'Europe/Lisbon' });
      expect(telegram.callsOf('sendMessage').at(-1)?.payload.text).toBe(
        uk.autoReminders.proposeWithZone(
          '@t13_marta',
          lisbon.toFormat('dd.MM HH:mm'),
          'Europe/Lisbon',
          'надіслати рахунок',
        ),
      );
    });

    it('явна зона у фразі: «о 13 за Берліном» – 13:00 у Берліні; невалідна зона – зона автора', async () => {
      llm.answer(detectAnswer('відписати клієнту', 'завтра о 13', 'me', 'Europe/Berlin'));
      await reply('Завтра о 13 за Берліном відпишу клієнту', { message_id: 1 });
      expect((await reminders())[0]?.dueAt.getTime()).toBe(
        tomorrowAt(13, 'Europe/Berlin').toMillis(),
      );

      await cleanup();
      llm.answer(detectAnswer('відписати клієнту', 'завтра о 13', 'me', 'Mars/Olympus'));
      await reply('Завтра о 13 за Берліном відпишу клієнту', { message_id: 1 });
      expect((await reminders())[0]?.dueAt.getTime()).toBe(tomorrowAt(13).toMillis());
    });

    it('«з Берліна» – не зона, навіть якщо модель її повернула', async () => {
      llm.answer(detectAnswer('відписати', 'завтра о 13:00', 'me', 'Europe/Berlin'));
      await reply(BERLIN, { message_id: 1 });
      expect((await reminders())[0]?.dueAt.getTime()).toBe(tomorrowAt(13).toMillis());
    });
  });

  describe('«нагадай …» як /remind (T19)', () => {
    beforeAll(() => {
      GROUP = GROUPS[3];
    });

    it('«нагадай мені …» – одразу підтвердження як у /remind, без пропозиції', async () => {
      const due = tomorrowAt10();
      llm.answer({
        due_at_local: due.toFormat("yyyy-MM-dd'T'HH:mm"),
        assignee: 'me',
        text: 'написати звіт',
        confidence: 0.9,
      });

      await send('Нагадай мені завтра о 10 написати звіт');

      const [reminder, ...rest] = await reminders();
      expect(rest).toEqual([]);
      expect(reminder).toMatchObject({
        origin: 'command',
        status: 'proposed',
        assigneeId: BigInt(MAX.id),
        text: 'написати звіт',
      });
      // Лише parse_reminder: класифікатор і автодетект таке повідомлення не беруть.
      expect(llm.requests).toHaveLength(1);
      const sent = telegram.callsOf('sendMessage').at(-1);
      expect(String(sent?.payload.text)).toMatch(
        /^Нагадаю @t13_max .*\(Europe\/Kyiv\): написати звіт$/,
      );
      expect(sent?.payload.reply_markup).toEqual({
        inline_keyboard: [
          [
            { text: 'Ок', callback_data: `rm:ok:${reminder?.id}` },
            { text: 'Скасувати', callback_data: `rm:cancel:${reminder?.id}` },
          ],
        ],
      });
    });

    it('«нагадай @user …» з детермінованим часом – без LLM', async () => {
      await send('нагадай @t13_marta 10:00 надіслати рахунок');
      expect(llm.requests).toEqual([]);
      expect((await reminders())[0]).toMatchObject({
        assigneeId: BigInt(MARTA.id),
        text: 'надіслати рахунок',
        origin: 'command',
      });
    });

    it('«нагадай» не на початку – звичайна пропозиція автодетекту, не підтвердження /remind', async () => {
      llm.answer(
        classifyAnswer('general', 0.9, {
          who: 'me',
          what: 'написати Northbound про рейт',
          when: 'завтра о 10',
        }),
      );
      await send('Треба нагадай мені завтра о 10 написати Northbound про рейт');
      expect((await reminders())[0]).toMatchObject({ origin: 'auto', status: 'proposed' });
      expect(String(telegram.callsOf('sendMessage').at(-1)?.payload.text)).toMatch(/^⏰ Нагадати/);
    });

    it('нерозібраний час – та сама відповідь, що й у /remind', async () => {
      llm.answer({
        due_at_local: tomorrowAt10().toFormat("yyyy-MM-dd'T'HH:mm"),
        assignee: 'me',
        text: 'про це',
        confidence: 0.1,
      });
      await send('нагадай мені колись про це');
      expect(await reminders()).toEqual([]);
      expect(telegram.callsOf('sendMessage').at(-1)?.payload.text).toBe(uk.reminders.unparsed);
    });
  });
});
