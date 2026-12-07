import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  parseTopicsConfig,
  TOPICS_EXAMPLE_PATH,
  TopicsConfigError,
} from '../../src/config/topics.loader';
import { topicsYaml, VALID_CHATS, VALID_TOPICS } from '../helpers/topics-yaml';

function issuesOf(yamlText: string): readonly string[] {
  try {
    parseTopicsConfig(yamlText);
  } catch (error) {
    if (error instanceof TopicsConfigError) {
      return error.issues;
    }
    throw error;
  }
  throw new Error('очікувалась TopicsConfigError');
}

describe('parseTopicsConfig', () => {
  it('розбирає валідний YAML', () => {
    const [chat, ...rest] = parseTopicsConfig(topicsYaml());

    expect(rest).toHaveLength(0);
    expect(chat?.chatId).toBe(-1001111111111n);
    // Без поля timezone – Europe/Kyiv (T19).
    expect(chat?.timezone).toBe('Europe/Kyiv');
    expect(chat?.topics).toEqual([
      {
        key: 'general',
        name: 'General',
        description: 'Загальні розмови',
        isGeneral: true,
        llmExcluded: false,
        threadId: null,
      },
      {
        key: 'sales',
        name: 'Продажі',
        description: 'Ліди й клієнти',
        isGeneral: false,
        llmExcluded: false,
        threadId: 2n,
      },
      {
        key: 'plans',
        name: 'Плани й звіти',
        description: 'Плани й підсумки',
        isGeneral: false,
        llmExcluded: false,
        threadId: 5n,
      },
    ]);
  });

  it('config/topics.example.yaml з репозиторію валідний: 5 топіків з allowlist у кожному чаті', () => {
    const chats = parseTopicsConfig(readFileSync(TOPICS_EXAMPLE_PATH, 'utf8'));

    expect(chats.map((chat) => chat.chatId)).toEqual([-1009876543210n]);
    for (const chat of chats) {
      expect(chat.topics.map((topic) => topic.key).sort()).toEqual([
        'general',
        'marketing',
        'people',
        'plans',
        'sales',
      ]);
      expect(chat.topics.filter((topic) => topic.isGeneral)).toEqual([
        expect.objectContaining({ key: 'general', threadId: null }),
      ]);
      expect(chat.topics.every((topic) => !topic.llmExcluded)).toBe(true);
    }
  });

  it('timezone чату: валідна IANA-зона береться, невалідна зупиняє старт (T19)', () => {
    const withZone = (zone: string) =>
      topicsYaml().replace(/(title: [^\n]+\n)/, `$1    timezone: ${zone}\n`);
    expect(parseTopicsConfig(withZone('Europe/Lisbon'))[0]?.timezone).toBe('Europe/Lisbon');
    expect(issuesOf(withZone('Mars/Olympus'))).toEqual([
      'chats.0.timezone: timezone – IANA-зона, наприклад Europe/Kyiv',
    ]);
  });

  it('відхиляє два General', () => {
    const topics = `${VALID_TOPICS}
  - key: general2
    name: Ще General
    description: Другий
    is_general: true
`;
    const chats = VALID_CHATS.replace('plans: 5', 'plans: 5\n      general2: null');

    expect(issuesOf(topicsYaml({ topics, chats }))).toContainEqual(
      expect.stringContaining('рівно один топік з is_general: true, знайдено 2'),
    );
  });

  it('відхиляє конфіг без General', () => {
    const topics = VALID_TOPICS.replace('    is_general: true\n', '');

    expect(issuesOf(topicsYaml({ topics }))).toContainEqual(expect.stringContaining('знайдено 0'));
  });

  it('відхиляє дубль key', () => {
    const topics = `${VALID_TOPICS}
  - key: sales
    name: Продажі 2
    description: Дубль
`;

    expect(issuesOf(topicsYaml({ topics }))).toContainEqual(
      expect.stringContaining('дубль key «sales»'),
    );
  });

  it.each([
    ['рядок', '"abc"'],
    ['нуль', '0'],
    ['від’ємне число', '-3'],
    ['дробове число', '2.5'],
  ])('відхиляє невалідний thread_id: %s', (_, value) => {
    const chats = VALID_CHATS.replace('sales: 2', `sales: ${value}`);

    expect(issuesOf(topicsYaml({ chats }))).toContainEqual(
      expect.stringMatching(/^chats\.0\.threads\.sales: thread_id/),
    );
  });

  it('відхиляє thread_id: null не в General', () => {
    const chats = VALID_CHATS.replace('sales: 2', 'sales: null');

    expect(issuesOf(topicsYaml({ chats }))).toContainEqual(
      'chats.0.threads.sales: null дозволено лише для General',
    );
  });

  it('відхиляє thread_id у General', () => {
    const chats = VALID_CHATS.replace('general: null', 'general: 1');

    expect(issuesOf(topicsYaml({ chats }))).toContainEqual(
      'chats.0.threads.general: у General thread_id: null',
    );
  });

  it('відхиляє дубль thread_id у чаті', () => {
    const chats = VALID_CHATS.replace('plans: 5', 'plans: 2');

    expect(issuesOf(topicsYaml({ chats }))).toContainEqual(
      expect.stringContaining('дубль thread_id 2'),
    );
  });

  it('відхиляє топік без thread_id у чаті і thread_id невідомого топіка', () => {
    const chats = VALID_CHATS.replace('plans: 5', 'project_x: 6');

    expect(issuesOf(topicsYaml({ chats }))).toEqual(
      expect.arrayContaining([
        'chats.0.threads: немає thread_id для «plans»',
        'chats.0.threads.project_x: невідомий топік «project_x»',
      ]),
    );
  });

  it('відхиляє поле ignored: топіки поза конфігом бот і так не бачить', () => {
    const topics = VALID_TOPICS.replace(
      'description: Ліди й клієнти',
      'description: Ліди й клієнти\n    ignored: true',
    );

    expect(issuesOf(topicsYaml({ topics }))).toContainEqual(expect.stringContaining('topics.1'));
  });

  it('відхиляє зламаний YAML', () => {
    expect(issuesOf('topics: [')).toContainEqual(expect.stringContaining('YAML не розібрався'));
  });
});
