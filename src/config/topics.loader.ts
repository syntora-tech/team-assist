import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';

import { PrismaService } from '../db/prisma.service';
import type { Env } from './env';
import { DEFAULT_TIMEZONE, isValidTimezone } from './timezone';
import { ENV } from './env.module';
import { TopicAllowlist } from './topic-allowlist';

/** Шлях за замовчуванням; у застосунку його перекриває env TOPICS_CONFIG_PATH. */
export const TOPICS_CONFIG_PATH = resolve(process.cwd(), 'config/topics.yaml');

/** Приклад конфігу з репозиторію – стартова точка для власного `topics.yaml`. */
export const TOPICS_EXAMPLE_PATH = resolve(process.cwd(), 'config/topics.example.yaml');

const topicSchema = z.strictObject({
  key: z.string().regex(/^[a-z][a-z0-9_]*$/, 'key – латиниця в нижньому регістрі, цифри, _'),
  name: z.string().trim().min(1),
  description: z.string().trim().min(1),
  is_general: z.boolean().default(false),
  llm_excluded: z.boolean().default(false),
});

const threadIdSchema = z
  .number({ error: 'thread_id – ціле додатне число або null для General' })
  .int('thread_id – ціле додатне число')
  .positive('thread_id – ціле додатне число')
  .nullable();

const chatSchema = z.strictObject({
  chat_id: z
    .number()
    .int()
    .refine(Number.isSafeInteger, 'chat_id завеликий')
    .refine((id) => id < 0, 'chat_id групи від’ємний, вигляд -100<chat>'),
  title: z.string().trim().min(1),
  // T19: зона для учасників без /tz; /tz має пріоритет.
  timezone: z
    .string()
    .refine(isValidTimezone, 'timezone – IANA-зона, наприклад Europe/Kyiv')
    .default(DEFAULT_TIMEZONE),
  threads: z.record(z.string(), threadIdSchema),
});

const fileSchema = z
  .strictObject({
    topics: z.array(topicSchema).min(1),
    chats: z.array(chatSchema).min(1),
  })
  .superRefine((file, ctx) => {
    const generals = file.topics.filter((topic) => topic.is_general);
    if (generals.length !== 1) {
      ctx.addIssue({
        code: 'custom',
        path: ['topics'],
        message: `має бути рівно один топік з is_general: true, знайдено ${generals.length}`,
      });
    }

    const keys = new Set<string>();
    file.topics.forEach((topic, index) => {
      if (keys.has(topic.key)) {
        ctx.addIssue({
          code: 'custom',
          path: ['topics', index, 'key'],
          message: `дубль key «${topic.key}»`,
        });
      }
      keys.add(topic.key);
    });

    const chatIds = new Set<number>();
    file.chats.forEach((chat, chatIndex) => {
      const path = ['chats', chatIndex];
      if (chatIds.has(chat.chat_id)) {
        ctx.addIssue({ code: 'custom', path: [...path, 'chat_id'], message: 'дубль chat_id' });
      }
      chatIds.add(chat.chat_id);

      const seenThreads = new Set<number>();
      for (const topic of file.topics) {
        if (!(topic.key in chat.threads)) {
          ctx.addIssue({
            code: 'custom',
            path: [...path, 'threads'],
            message: `немає thread_id для «${topic.key}»`,
          });
          continue;
        }
        const threadId = chat.threads[topic.key];
        if (topic.is_general && threadId !== null) {
          ctx.addIssue({
            code: 'custom',
            path: [...path, 'threads', topic.key],
            message: 'у General thread_id: null',
          });
        }
        if (!topic.is_general && (threadId === null || threadId === undefined)) {
          ctx.addIssue({
            code: 'custom',
            path: [...path, 'threads', topic.key],
            message: 'null дозволено лише для General',
          });
        }
        if (typeof threadId === 'number') {
          if (seenThreads.has(threadId)) {
            ctx.addIssue({
              code: 'custom',
              path: [...path, 'threads', topic.key],
              message: `дубль thread_id ${threadId}`,
            });
          }
          seenThreads.add(threadId);
        }
      }
      for (const key of Object.keys(chat.threads)) {
        if (!keys.has(key)) {
          ctx.addIssue({
            code: 'custom',
            path: [...path, 'threads', key],
            message: `невідомий топік «${key}»`,
          });
        }
      }
    });
  });

export interface TopicConfig {
  key: string;
  name: string;
  description: string;
  isGeneral: boolean;
  llmExcluded: boolean;
  /** null – General. */
  threadId: bigint | null;
}

export interface ChatTopicsConfig {
  chatId: bigint;
  title: string;
  /** IANA-зона чату: дефолт для учасників без /tz. */
  timezone: string;
  topics: TopicConfig[];
}

export class TopicsConfigError extends Error {
  constructor(readonly issues: readonly string[]) {
    super(`Невалідний config/topics.yaml:\n${issues.map((issue) => `  - ${issue}`).join('\n')}`);
    this.name = 'TopicsConfigError';
  }
}

/** Розбирає й валідує вміст topics.yaml. Помилка → TopicsConfigError з усіма проблемами. */
export function parseTopicsConfig(yamlText: string): ChatTopicsConfig[] {
  let raw: unknown;
  try {
    raw = parseYaml(yamlText);
  } catch (error) {
    throw new TopicsConfigError([
      `YAML не розібрався: ${error instanceof Error ? error.message : String(error)}`,
    ]);
  }

  const result = fileSchema.safeParse(raw);
  if (!result.success) {
    throw new TopicsConfigError(
      result.error.issues.map((issue) => `${issue.path.join('.') || '(файл)'}: ${issue.message}`),
    );
  }

  return result.data.chats.map((chat) => ({
    chatId: BigInt(chat.chat_id),
    title: chat.title,
    timezone: chat.timezone,
    topics: result.data.topics.map((topic) => {
      const threadId = chat.threads[topic.key];
      return {
        key: topic.key,
        name: topic.name,
        description: topic.description,
        isGeneral: topic.is_general,
        llmExcluded: topic.llm_excluded,
        threadId: typeof threadId === 'number' ? BigInt(threadId) : null,
      };
    }),
  }));
}

/**
 * Приводить `chats` і `topics` у БД до конфігу. Ідемпотентна: повторний виклик нічого не дублює.
 * Назву топіка пише лише при створенні – далі її оновлюють події Telegram (T03).
 * Топіки чату, яких немає в конфігу, видаляє: allowlist топіків = конфіг.
 */
export async function syncTopics(prisma: PrismaService, chat: ChatTopicsConfig): Promise<void> {
  const keys = chat.topics.map((topic) => topic.key);
  await prisma.$transaction(async (tx) => {
    await tx.chat.upsert({
      where: { id: chat.chatId },
      create: { id: chat.chatId, title: chat.title, timezone: chat.timezone },
      update: { timezone: chat.timezone },
    });
    await tx.topic.deleteMany({ where: { chatId: chat.chatId, key: { notIn: keys } } });
    // Спершу знімаємо thread_id, щоб обмін thread_id між топіками не зламав unique (chat_id, thread_id).
    await tx.topic.updateMany({ where: { chatId: chat.chatId }, data: { threadId: null } });
    for (const topic of chat.topics) {
      const data = {
        threadId: topic.threadId,
        description: topic.description,
        isGeneral: topic.isGeneral,
        llmExcluded: topic.llmExcluded,
      };
      await tx.topic.upsert({
        where: { chatId_key: { chatId: chat.chatId, key: topic.key } },
        create: { chatId: chat.chatId, key: topic.key, name: topic.name, ...data },
        update: data,
      });
    }
  });
}

/**
 * На старті читає конфіг топіків (env TOPICS_CONFIG_PATH), синхронізує топіки чатів з ALLOWED_CHAT_IDS
 * і заповнює TopicAllowlist для middleware.
 */
@Injectable()
export class TopicsLoader implements OnModuleInit {
  constructor(
    @Inject(ENV) private readonly env: Env,
    private readonly prisma: PrismaService,
    private readonly allowlist: TopicAllowlist,
    @InjectPinoLogger(TopicsLoader.name) private readonly logger: PinoLogger,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.load(readFileSync(resolve(process.cwd(), this.env.TOPICS_CONFIG_PATH), 'utf8'));
  }

  async load(yamlText: string): Promise<void> {
    const chats = parseTopicsConfig(yamlText);
    for (const chatId of this.env.ALLOWED_CHAT_IDS) {
      const chat = chats.find((candidate) => candidate.chatId === BigInt(chatId));
      if (!chat) {
        this.logger.warn({ chatId }, 'allowed chat has no topics in config');
        continue;
      }
      await syncTopics(this.prisma, chat);
      this.allowlist.set(chat);
      this.logger.info({ chatId, topics: chat.topics.length }, 'topics synced');
    }
  }
}
