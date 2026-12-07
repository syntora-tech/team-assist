// Мінімальний валідний topics.yaml для тестів; кожен тест ламає в ньому щось одне.
export interface YamlOptions {
  topics?: string;
  chats?: string;
}

export const VALID_TOPICS = `
  - key: general
    name: General
    description: Загальні розмови
    is_general: true
  - key: sales
    name: Продажі
    description: Ліди й клієнти
  - key: plans
    name: Плани й звіти
    description: Плани й підсумки
`;

export const VALID_CHATS = `
  - chat_id: -1001111111111
    title: Тестова
    threads:
      general: null
      sales: 2
      plans: 5
`;

export function topicsYaml({
  topics = VALID_TOPICS,
  chats = VALID_CHATS,
}: YamlOptions = {}): string {
  return `topics:${topics}\nchats:${chats}`;
}
