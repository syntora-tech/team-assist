/**
 * Оцінка класифікатора на golden set справжньою моделлю. У CI не запускається.
 *
 *   ANTHROPIC_API_KEY=… pnpm eval:classifier [шлях до json]
 *
 * Формат test/fixtures/classifier-golden.json – масив:
 *   { "text": "…", "current_topic": "general", "expected": "sales", "context": ["…"] }
 * expected – топік, де повідомлення має бути; context – необов'язкові попередні повідомлення.
 * Описи топіків – з config/topics.yaml (перший чат). Пише лише в stdout, без БД і Telegram.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import type { PinoLogger } from 'nestjs-pino';
import { z } from 'zod';

import type { ClassifierTopic } from '../src/classifier/classifier.types';
import { classifyWithLlm } from '../src/classifier/classify';
import { decide } from '../src/classifier/decision';
import { loadEnv } from '../src/config/env';
import {
  parseTopicsConfig,
  TOPICS_CONFIG_PATH,
  TOPICS_EXAMPLE_PATH,
} from '../src/config/topics.loader';
import { createAnthropicClient } from '../src/llm/llm-client';
import type { LlmCallRecord, LlmCallsRepository } from '../src/llm/llm-calls.repository';
import { LlmService } from '../src/llm/llm.service';

const DEFAULT_GOLDEN = 'test/fixtures/classifier-golden.json';
const TARGET_ACCURACY = 0.8;

const goldenSchema = z
  .array(
    z.strictObject({
      text: z.string().trim().min(1),
      current_topic: z.string(),
      expected: z.string(),
      context: z.array(z.string()).default([]),
    }),
  )
  .min(1);

class MemoryCalls implements LlmCallsRepository {
  readonly rows: LlmCallRecord[] = [];
  record(call: LlmCallRecord): Promise<void> {
    this.rows.push(call);
    return Promise.resolve();
  }
  sumInputTokensSince(): Promise<number> {
    return Promise.resolve(0);
  }
}

const consoleLogger = {
  warn: (fields: object, message: string) => {
    console.error(message, fields);
  },
  error: (fields: object, message: string) => {
    console.error(message, fields);
  },
  info: () => undefined,
  debug: () => undefined,
} as unknown as PinoLogger;

function loadTopics(): ClassifierTopic[] {
  // Власний конфіг, а якщо його немає – приклад з репозиторію (golden set написаний під нього).
  const path =
    process.env.TOPICS_CONFIG_PATH ??
    (existsSync(TOPICS_CONFIG_PATH) ? TOPICS_CONFIG_PATH : TOPICS_EXAMPLE_PATH);
  const [chat] = parseTopicsConfig(readFileSync(path, 'utf8'));
  if (!chat) {
    throw new Error(`${path}: немає жодного чату`);
  }
  return chat.topics.map((topic, index) => ({
    id: index + 1,
    key: topic.key,
    name: topic.name,
    description: topic.description,
    threadId: topic.threadId === null ? null : Number(topic.threadId),
    isGeneral: topic.isGeneral,
    llmExcluded: topic.llmExcluded,
  }));
}

function percent(part: number, total: number): string {
  return total === 0 ? '–' : `${((part / total) * 100).toFixed(1)}%`;
}

async function main(): Promise<void> {
  const env = loadEnv({
    // Боту й БД скрипт не звертається: заглушки лише для валідації env.
    TELEGRAM_BOT_TOKEN: 'eval-not-used',
    DATABASE_URL: 'postgresql://eval@localhost:5432/not_used',
    ALLOWED_CHAT_IDS: '-1',
    ...process.env,
  });
  const file = resolve(process.cwd(), process.argv[2] ?? DEFAULT_GOLDEN);
  const golden = goldenSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
  const topics = loadTopics();
  const keys = new Set(topics.map((topic) => topic.key));
  golden.forEach((item, index) => {
    for (const key of [item.current_topic, item.expected]) {
      if (!keys.has(key)) {
        throw new Error(`#${index + 1}: невідомий топік «${key}»`);
      }
    }
  });

  const calls = new MemoryCalls();
  const llm = new LlmService(
    env,
    createAnthropicClient(env.ANTHROPIC_API_KEY),
    calls,
    { budgetExceeded: () => Promise.resolve() },
    consoleLogger,
  );

  let correct = 0;
  let failed = 0;
  let suggestions = 0;
  let rightSuggestions = 0;
  console.log(`Модель: ${llm.modelFor('classify')}, поріг: ${env.MOVE_CONFIDENCE_THRESHOLD}`);
  console.log('#   поточний   очікується  модель      впевн.  підказка');
  for (const [index, item] of golden.entries()) {
    const current = topics.find((topic) => topic.key === item.current_topic);
    if (!current) {
      continue;
    }
    const answer = await classifyWithLlm(llm, {
      topics,
      current,
      text: item.text,
      context: item.context,
      negatives: [],
    });
    if (!answer) {
      failed += 1;
      console.log(`${String(index + 1).padEnd(3)} помилка LLM`);
      continue;
    }
    const ok = answer.topic_key === item.expected;
    correct += ok ? 1 : 0;
    const decision = decide(answer, current, topics, env.MOVE_CONFIDENCE_THRESHOLD);
    const suggested = decision.action === 'pending';
    if (suggested) {
      suggestions += 1;
      rightSuggestions += decision.topic.key === item.expected ? 1 : 0;
    }
    console.log(
      [
        String(index + 1).padEnd(3),
        item.current_topic.padEnd(10),
        item.expected.padEnd(11),
        `${answer.topic_key.padEnd(10)}${ok ? ' ' : '✗'}`,
        answer.confidence.toFixed(2).padEnd(7),
        suggested ? `→ ${decision.topic.key}` : '–',
      ].join(' '),
    );
  }

  const total = golden.length;
  const inputTokens = calls.rows.reduce((sum, row) => sum + row.inputTokens, 0);
  const cacheTokens = calls.rows.reduce((sum, row) => sum + row.cacheReadTokens, 0);
  console.log('');
  console.log(
    `Точність: ${correct}/${total} = ${percent(correct, total)} (ціль ≥ ${TARGET_ACCURACY * 100}%)`,
  );
  console.log(`Частка підказок: ${suggestions}/${total} = ${percent(suggestions, total)}`);
  console.log(
    `Правильних серед підказок: ${rightSuggestions}/${suggestions} = ${percent(rightSuggestions, suggestions)}`,
  );
  console.log(`Помилок LLM: ${failed}; токенів на вході: ${inputTokens}, з кешу: ${cacheTokens}`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
