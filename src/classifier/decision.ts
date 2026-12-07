import type { ClassifierTopic } from './classifier.types';

export interface ClassifyAnswer {
  topic_key: string;
  confidence: number;
}

/**
 * Таблиця рішень: `none` – нічого не робимо й не пишемо; `skipped` – лише запис для аналізу;
 * `pending` – пропозиція з кнопками.
 */
export type Decision =
  | { action: 'none'; why: 'current_topic' | 'general' | 'unknown_topic' }
  | { action: 'skipped' | 'pending'; topic: ClassifierTopic };

export function decide(
  answer: ClassifyAnswer,
  current: ClassifierTopic,
  topics: readonly ClassifierTopic[],
  threshold: number,
): Decision {
  if (answer.topic_key === current.key) {
    return { action: 'none', why: 'current_topic' };
  }
  const topic = topics.find((item) => item.key === answer.topic_key);
  if (!topic) {
    return { action: 'none', why: 'unknown_topic' };
  }
  // General – запасний топік, туди не переносимо автоматично.
  if (topic.isGeneral) {
    return { action: 'none', why: 'general' };
  }
  return answer.confidence >= threshold
    ? { action: 'pending', topic }
    : { action: 'skipped', topic };
}
