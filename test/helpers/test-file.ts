import { join, relative } from 'node:path';

import { expect } from 'vitest';

import { TEST_PGBOSS_SCHEMA_PREFIX } from './pgboss-test-schema';

// Vitest запускає файли тестів паралельно на одній БД. Усе, що файли інакше ділили б
// між собою (черга pg-boss, Telegram id автора), береться звідси – окреме для кожного файлу.
// Значення рахуються від testPath, тож потребують ізоляції модулів між файлами (isolate у vitest,
// за замовчуванням увімкнено): інакше модуль з AUTHOR імпортувався б один раз на всі файли.

const TEST_DIR = join(__dirname, '..');

/** Шлях поточного файлу тестів відносно test/ без `.test.ts`, придатний для імені схеми Postgres. */
export function testFileKey(): string {
  const path = expect.getState().testPath;
  if (path === undefined) {
    throw new Error('testFileKey() викликано поза файлом тестів');
  }
  return relative(TEST_DIR, path)
    .replace(/\.test\.ts$/, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_');
}

/** Схема pg-boss поточного файлу тестів. */
export function testPgBossSchema(): string {
  return `${TEST_PGBOSS_SCHEMA_PREFIX}${testFileKey()}`.slice(0, 63);
}

/**
 * Стабільне число 0..999_999 для поточного файлу (FNV-1a від імені файлу).
 * Те саме між прогонами, різне для різних файлів.
 */
export function testFileSeed(): number {
  let hash = 0x811c9dc5;
  for (const char of testFileKey()) {
    hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193) >>> 0;
  }
  return hash % 1_000_000;
}
