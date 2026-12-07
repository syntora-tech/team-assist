import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { ClassifierRunner } from '../../src/classifier/classifier.runner';
import { PrismaClassifierRepository } from '../../src/classifier/prisma-classifier.repository';
import {
  SuggestionEvents,
  type SuggestionCreatedEvent,
} from '../../src/classifier/suggestion-events';
import { TopicsLoader } from '../../src/config/topics.loader';
import { PrismaService } from '../../src/db/prisma.service';
import { createTestApp } from '../helpers/app';
import type { FakeLlm } from '../helpers/fake-llm';
import { AUTHOR, type FakeTelegram, groupMessage } from '../helpers/fake-telegram';

// Окремий чат: general – null, sales – 2, people – 3; thread 6 – проєктний топік поза конфігом.
const GROUP = -1005050505050;
const UNKNOWN_THREAD = 6;
const LEAD = 'Написали з агенції Northbound, хочуть двох сеньйорів на React, рейт до 45 $/год';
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
  - chat_id: ${GROUP}
    title: Тест класифікатора
    threads:
      general: null
      sales: 2
      people: 3
`;

describe('Класифікатор у застосунку', () => {
  let app: INestApplication;
  let telegram: FakeTelegram;
  let llm: FakeLlm;
  let prisma: PrismaService;
  let runner: ClassifierRunner;
  const events: SuggestionCreatedEvent[] = [];

  async function cleanup(): Promise<void> {
    await prisma.moveSuggestion.deleteMany({ where: { chatId: BigInt(GROUP) } });
    await prisma.message.deleteMany({ where: { chatId: BigInt(GROUP) } });
  }

  async function send(...messages: ReturnType<typeof groupMessage>[]): Promise<void> {
    telegram.push(...messages.map((message) => ({ message })));
    await telegram.drain();
    await runner.idle();
  }

  beforeAll(async () => {
    ({ app, telegram, llm } = await createTestApp({ ALLOWED_CHAT_IDS: String(GROUP) }));
    await app.init();
    prisma = app.get(PrismaService);
    runner = app.get(ClassifierRunner);
    app.get(SuggestionEvents).onCreated((event) => {
      events.push(event);
    });
    await app.get(TopicsLoader).load(TOPICS_YAML);
    await telegram.waitForPolling();
  });

  afterAll(async () => {
    await cleanup();
    await prisma.topic.deleteMany({ where: { chatId: BigInt(GROUP) } });
    await prisma.chat.deleteMany({ where: { id: BigInt(GROUP) } });
    await app.close();
  });

  beforeEach(async () => {
    await cleanup();
    events.length = 0;
    llm.requests.length = 0;
  });

  it('лід у General → pending у move_suggestions і подія suggestion.created', async () => {
    llm.answer({
      topic_key: 'sales',
      confidence: 0.86,
      reason: 'агенція і рейт',
      commitment: null,
    });
    const lead = groupMessage({ chatId: GROUP, text: LEAD });

    await send(lead);

    const rows = await prisma.moveSuggestion.findMany({ where: { chatId: BigInt(GROUP) } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      status: 'pending',
      sourceThreadId: null,
      messageIds: [BigInt(lead.message_id)],
      authorId: BigInt(AUTHOR.id),
      confidence: 0.86,
      reason: 'агенція і рейт',
    });
    expect(rows[0]?.expiresAt).not.toBeNull();
    expect(events).toMatchObject([{ suggestionId: rows[0]?.id, topicKey: 'sales' }]);
    expect(llm.requests).toHaveLength(1);
  });

  it('cooldown: друге повідомлення того ж автора за 10 хв не йде в LLM', async () => {
    llm.answer({ topic_key: 'sales', confidence: 0.9, reason: 'лід', commitment: null });

    await send(groupMessage({ chatId: GROUP, text: LEAD }));
    await send(groupMessage({ chatId: GROUP, text: `${LEAD} – і ще один` }));

    expect(llm.requests).toHaveLength(1);
    expect(events).toHaveLength(1);
  });

  it('помилка Claude API → нічого в move_suggestions, бот працює далі', async () => {
    // Черга відповідей порожня: FakeLlm кидає помилку, LlmService повертає null.
    await send(groupMessage({ chatId: GROUP, text: LEAD }));

    expect(await prisma.moveSuggestion.count({ where: { chatId: BigInt(GROUP) } })).toBe(0);
    expect(events).toEqual([]);
  });

  it('повідомлення з топіка поза конфігом не доходить до класифікатора', async () => {
    await send(groupMessage({ chatId: GROUP, threadId: UNKNOWN_THREAD, text: LEAD }));

    expect(llm.requests).toEqual([]);
    expect(await prisma.moveSuggestion.count({ where: { chatId: BigInt(GROUP) } })).toBe(0);
  });

  it('альбом: одна пропозиція з усіма message_ids', async () => {
    llm.answer({ topic_key: 'sales', confidence: 0.8, reason: 'КП', commitment: null });
    const photo = { photo: [{ file_id: 'f', file_unique_id: 'u', width: 1, height: 1 }] };
    const parts = [
      groupMessage({
        chatId: GROUP,
        text: null,
        extra: { ...photo, media_group_id: 'alb1', caption: 'КП для Northbound' },
      }),
      groupMessage({ chatId: GROUP, text: null, extra: { ...photo, media_group_id: 'alb1' } }),
    ];

    await send(...parts);
    // Буфер альбому чекає 1,5 с тиші.
    await new Promise((resolve) => setTimeout(resolve, 1_700));
    await runner.idle();

    const rows = await prisma.moveSuggestion.findMany({ where: { chatId: BigInt(GROUP) } });
    expect(rows.map((row) => row.messageIds)).toEqual([
      parts.map((part) => BigInt(part.message_id)),
    ]);
    expect(llm.requests).toHaveLength(1);
  });
});

describe('PrismaClassifierRepository', () => {
  const CHAT = -1005050505051;
  let app: INestApplication;
  let prisma: PrismaService;
  let repo: PrismaClassifierRepository;

  beforeAll(async () => {
    ({ app } = await createTestApp({ ALLOWED_CHAT_IDS: String(CHAT) }));
    prisma = app.get(PrismaService);
    repo = new PrismaClassifierRepository(prisma);
    await prisma.moveSuggestion.deleteMany({ where: { chatId: BigInt(CHAT) } });
    await prisma.message.deleteMany({ where: { chatId: BigInt(CHAT) } });
    await prisma.topic.deleteMany({ where: { chatId: BigInt(CHAT) } });
    await prisma.chat.deleteMany({ where: { id: BigInt(CHAT) } });
    await prisma.chat.create({ data: { id: BigInt(CHAT), paused: true } });
    await prisma.topic.createMany({
      data: [
        {
          chatId: BigInt(CHAT),
          threadId: null,
          key: 'general',
          name: 'General',
          description: 'g',
          isGeneral: true,
        },
        { chatId: BigInt(CHAT), threadId: 2n, key: 'sales', name: 'Продажі', description: 's' },
      ],
    });
    const sentAt = new Date();
    await prisma.message.createMany({
      data: [
        { chatId: BigInt(CHAT), messageId: 1n, threadId: null, sentAt, text: 'перше' },
        { chatId: BigInt(CHAT), messageId: 2n, threadId: 2n, sentAt, text: 'з іншого топіка' },
        { chatId: BigInt(CHAT), messageId: 3n, threadId: null, sentAt, text: null, hasMedia: true },
        {
          chatId: BigInt(CHAT),
          messageId: 4n,
          threadId: null,
          sentAt,
          text: 'видалене',
          deletedAt: sentAt,
        },
        { chatId: BigInt(CHAT), messageId: 5n, threadId: null, sentAt, text: 'друге' },
        { chatId: BigInt(CHAT), messageId: 6n, threadId: null, sentAt, text: 'поточне' },
      ],
    });
  });

  afterAll(async () => {
    await prisma.moveSuggestion.deleteMany({ where: { chatId: BigInt(CHAT) } });
    await prisma.message.deleteMany({ where: { chatId: BigInt(CHAT) } });
    await prisma.topic.deleteMany({ where: { chatId: BigInt(CHAT) } });
    await prisma.chat.deleteMany({ where: { id: BigInt(CHAT) } });
    await app.close();
  });

  it('isPaused читає chats.paused; невідомий чат – false', async () => {
    expect(await repo.isPaused(CHAT)).toBe(true);
    expect(await repo.isPaused(-1005050505099)).toBe(false);
  });

  it('recentTexts: лише цей топік, з текстом, не видалені, до поточного, від старших', async () => {
    expect(await repo.recentTexts(CHAT, null, 6, 5)).toEqual(['перше', 'друге']);
    expect(await repo.recentTexts(CHAT, null, 6, 1)).toEqual(['друге']);
  });

  it('createSuggestion, lastSuggestionAt без skipped, negativeExamples з dismissed', async () => {
    const topics = await repo.topics(CHAT);
    const sales = topics.find((topic) => topic.key === 'sales');
    expect(sales).toMatchObject({ threadId: 2, isGeneral: false });
    const base = {
      chatId: CHAT,
      sourceThreadId: null,
      authorId: AUTHOR.id,
      predictedTopicId: sales?.id ?? 0,
      confidence: 0.5,
      reason: 'r',
      expiresAt: null,
    };

    await repo.createSuggestion({ ...base, messageIds: [1], status: 'skipped' });
    expect(await repo.lastSuggestionAt(CHAT, AUTHOR.id)).toBeNull();

    const id = await repo.createSuggestion({ ...base, messageIds: [5], status: 'pending' });
    expect(await repo.lastSuggestionAt(CHAT, AUTHOR.id)).toBeInstanceOf(Date);
    expect(await repo.negativeExamples(CHAT, 10)).toEqual([]);

    await prisma.moveSuggestion.update({ where: { id }, data: { status: 'dismissed' } });
    expect(await repo.negativeExamples(CHAT, 10)).toEqual([{ text: 'друге', topicKey: 'sales' }]);
  });
});
