import { z } from 'zod';

import type { LlmTool } from '../llm.types';
import { commitmentSchema } from './classify-message';

/** Tool `detect_commitment` (T19): лише обіцянка, для повідомлень поза фільтром перенесення. */
export const detectCommitmentSchema = z.object({
  commitment: commitmentSchema
    .nullable()
    .describe('Обіцянка зробити щось у конкретний час, або null')
    .catch(null),
});

export type DetectCommitmentResult = z.infer<typeof detectCommitmentSchema>;

export const detectCommitmentTool: LlmTool<DetectCommitmentResult> = {
  name: 'detect_commitment',
  description: 'Повертає обіцянку автора зробити щось у конкретний час, або null.',
  schema: detectCommitmentSchema,
};
