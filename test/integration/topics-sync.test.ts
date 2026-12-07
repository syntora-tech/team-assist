import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { TopicsLoader } from '../../src/config/topics.loader';
import { PrismaService } from '../../src/db/prisma.service';
import { createTestApp } from '../helpers/app';
import { topicsYaml, VALID_CHATS } from '../helpers/topics-yaml';

// Група з config/topics.example.yaml і окремий фіктивний чат для сценаріїв зміни конфігу.
const TEST_GROUP_ID = -1009876543210n;
const FAKE_CHAT_ID = -1001111111111n;

async function cleanup(prisma: PrismaService): Promise<void> {
  const ids = [TEST_GROUP_ID, FAKE_CHAT_ID];
  await prisma.topic.deleteMany({ where: { chatId: { in: ids } } });
  await prisma.chat.deleteMany({ where: { id: { in: ids } } });
}

async function startApp(): Promise<INestApplication> {
  const { app } = await createTestApp({ ALLOWED_CHAT_IDS: `${TEST_GROUP_ID},${FAKE_CHAT_ID}` });
  await app.init();
  return app;
}

describe('синхронізація топіків на старті', () => {
  let app: INestApplication;
  let prisma: PrismaService;

  beforeAll(async () => {
    app = await startApp();
    prisma = app.get(PrismaService);
  });

  afterAll(async () => {
    await cleanup(prisma);
    await app.close();
  });

  beforeEach(async () => {
    await cleanup(prisma);
  });

  it('повторний старт не дублює топіки', async () => {
    await app.get(TopicsLoader).onModuleInit();
    const second = await startApp();
    await second.close();

    const topics = await prisma.topic.findMany({
      where: { chatId: TEST_GROUP_ID },
      orderBy: { key: 'asc' },
      select: { key: true, threadId: true, isGeneral: true, llmExcluded: true },
    });
    expect(topics).toEqual([
      { key: 'general', threadId: null, isGeneral: true, llmExcluded: false },
      { key: 'marketing', threadId: 4n, isGeneral: false, llmExcluded: false },
      { key: 'people', threadId: 3n, isGeneral: false, llmExcluded: false },
      { key: 'plans', threadId: 5n, isGeneral: false, llmExcluded: false },
      { key: 'sales', threadId: 2n, isGeneral: false, llmExcluded: false },
    ]);
    expect(await prisma.chat.count({ where: { id: TEST_GROUP_ID } })).toBe(1);
  });

  it('оновлює thread_id і опис, але зберігає назву з Telegram', async () => {
    const loader = app.get(TopicsLoader);
    await loader.load(topicsYaml());
    // Так назву оновить подія forum_topic_edited (T03).
    await prisma.topic.updateMany({
      where: { chatId: FAKE_CHAT_ID, key: 'sales' },
      data: { name: 'Продажі 2027' },
    });

    // Обмін thread_id між топіками не впирається в unique (chat_id, thread_id).
    const swapped = VALID_CHATS.replace('sales: 2', 'sales: 5').replace('plans: 5', 'plans: 2');
    await loader.load(
      topicsYaml({ chats: swapped }).replace('Ліди й клієнти', 'Ліди, клієнти, рейти'),
    );

    const sales = await prisma.topic.findUniqueOrThrow({
      where: { chatId_key: { chatId: FAKE_CHAT_ID, key: 'sales' } },
    });
    expect(sales).toMatchObject({
      threadId: 5n,
      name: 'Продажі 2027',
      description: 'Ліди, клієнти, рейти',
    });
    expect(
      await prisma.topic.findUniqueOrThrow({
        where: { chatId_key: { chatId: FAKE_CHAT_ID, key: 'plans' } },
      }),
    ).toMatchObject({ threadId: 2n });
  });

  it('видаляє топік, якого більше немає в конфігу', async () => {
    const loader = app.get(TopicsLoader);
    await loader.load(topicsYaml());

    const withoutPlans = topicsYaml()
      .replace(/ {2}- key: plans\n(?: {4}.*\n)+/, '')
      .replace('      plans: 5\n', '');
    await loader.load(withoutPlans);

    const keys = await prisma.topic.findMany({
      where: { chatId: FAKE_CHAT_ID },
      select: { key: true },
      orderBy: { key: 'asc' },
    });
    expect(keys.map((topic) => topic.key)).toEqual(['general', 'sales']);
  });

  it('не чіпає чати, яких немає в ALLOWED_CHAT_IDS', async () => {
    const { app: other } = await createTestApp({ ALLOWED_CHAT_IDS: '-1009999999999' });
    await other.init();
    await other.get(TopicsLoader).load(topicsYaml());
    await other.close();

    expect(await prisma.chat.count({ where: { id: FAKE_CHAT_ID } })).toBe(0);
  });
});
