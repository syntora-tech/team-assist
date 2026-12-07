import { z } from 'zod';

import type { LlmTool } from '../llm.types';

export const CLASSIFY_REASON_MAX = 80;

/** Обіцянка з повідомлення: з неї автодетект (T13, T19) пропонує нагадування. */
export const commitmentSchema = z.object({
  who: z
    .string()
    .describe('Хто пообіцяв: «me» для автора, @username або ім’я в називному відмінку'),
  what: z.string().describe('Що саме зробити'),
  when: z.string().describe('Коли, як у тексті, без назви зони'),
  // Невалідна зона не має ламати обіцянку: тоді зона автора.
  timezone: z
    .string()
    .nullable()
    .optional()
    .describe('IANA-зона, лише якщо в тексті явно названо зону («за Берліном», «CET»), інакше null')
    .catch(null),
});

export function classifyMessageSchema(keys: readonly [string, ...string[]]) {
  return z.object({
    topic_key: z.enum(keys).describe('Ключ топіка, якому найкраще відповідає повідомлення'),
    confidence: z.number().min(0).max(1).describe('Впевненість від 0 до 1'),
    // Довшу причину обрізаємо, а не відкидаємо всю відповідь.
    reason: z
      .string()
      .describe(`Коротка причина, до ${CLASSIFY_REASON_MAX} символів`)
      .transform((reason) => reason.trim().slice(0, CLASSIFY_REASON_MAX)),
    // Невалідна обіцянка не має ламати класифікацію: тоді просто null.
    commitment: commitmentSchema
      .nullable()
      .describe('Обіцянка зробити щось у конкретний час, або null')
      .catch(null),
  });
}

export type ClassifyMessageResult = z.infer<ReturnType<typeof classifyMessageSchema>>;

/** Tool `classify_message` з enum ключів топіків цього чату. */
export function classifyMessageTool(
  keys: readonly [string, ...string[]],
): LlmTool<ClassifyMessageResult> {
  return {
    name: 'classify_message',
    description: 'Повертає топік, до якого належить повідомлення, і впевненість.',
    schema: classifyMessageSchema(keys),
  };
}
