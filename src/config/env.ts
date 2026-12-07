import { z } from 'zod';

export type RawEnv = Record<string, string | undefined>;

// Порожній рядок у .env вважаємо відсутнім значенням, щоб спрацювали required і дефолти.
const blankToUndefined = (value: unknown): unknown =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;

const requiredString = z.preprocess(blankToUndefined, z.string({ error: 'обов’язкова змінна' }));

const idList = (required: boolean) =>
  z.preprocess(
    blankToUndefined,
    (required ? z.string({ error: 'обов’язкова змінна' }) : z.string().default(''))
      .transform((value) =>
        value
          .split(',')
          .map((part) => part.trim())
          .filter((part) => part !== ''),
      )
      .pipe(
        z
          .array(z.string().regex(/^-?\d+$/, 'очікується список цілих id через кому'))
          .min(required ? 1 : 0, 'потрібен хоча б один id'),
      )
      .transform((ids) => ids.map(Number))
      .pipe(z.array(z.number().refine(Number.isSafeInteger, 'id завеликий'))),
  );

const number = (schema: z.ZodNumber, fallback: number) =>
  z.preprocess(blankToUndefined, z.coerce.number().pipe(schema).default(fallback));

export const envSchema = z.object({
  TELEGRAM_BOT_TOKEN: requiredString,
  ANTHROPIC_API_KEY: requiredString,
  DATABASE_URL: z.preprocess(
    blankToUndefined,
    z.url({
      protocol: /^postgres(ql)?$/,
      error: (issue) =>
        issue.input === undefined ? 'обов’язкова змінна' : 'очікується postgresql://… URL',
    }),
  ),
  ALLOWED_CHAT_IDS: idList(true),
  ADMIN_TG_IDS: idList(false),
  MOVE_CONFIDENCE_THRESHOLD: number(z.number().min(0).max(1), 0.75),
  SUGGESTION_TTL_MIN: number(z.number().int().positive(), 30),
  // Пауза між пропозиціями перенесення одному автору, хв; 0 – без паузи. Обіцянок не стосується.
  SUGGESTION_COOLDOWN_MIN: number(z.number().int().min(0).max(60), 10),
  LLM_MODEL_FAST: z.preprocess(blankToUndefined, z.string().default('claude-haiku-5-5')),
  LLM_MODEL_SMART: z.preprocess(blankToUndefined, z.string().default('claude-sonnet-5-5')),
  LLM_DAILY_TOKEN_BUDGET: number(z.number().int().positive(), 2_000_000),
  MESSAGE_RETENTION_DAYS: number(z.number().int().positive(), 180),
  // T24: локальний час ранкового дайджесту (HH:MM); інше значення – лише для ручної перевірки.
  DIGEST_TIME: z.preprocess(
    blankToUndefined,
    z
      .string()
      .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'очікується HH:MM')
      .default('09:30'),
  ),
  // Брендинг: як бот називає себе і чия це група (для текстів бота й промптів).
  BOT_NAME: z.preprocess(blankToUndefined, z.string().trim().min(1).default('TeamAssist')),
  ORG_NAME: z.preprocess(blankToUndefined, z.string().trim().min(1).optional()),
  ORG_DESCRIPTION: z.preprocess(
    blankToUndefined,
    z.string().trim().min(1).default('невеликої компанії'),
  ),
  // Шлях до конфігу топіків і чатів; відносний – від робочої теки процесу.
  TOPICS_CONFIG_PATH: z.preprocess(
    blankToUndefined,
    z.string().trim().min(1).default('config/topics.yaml'),
  ),
  // Ключ топіка з конфігу, куди йде тижневий підсумок.
  SUMMARY_TOPIC_KEY: z.preprocess(blankToUndefined, z.string().trim().min(1).default('plans')),
  LOG_LEVEL: z.preprocess(
    blankToUndefined,
    z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  ),
});

export type Env = z.infer<typeof envSchema>;

export class EnvValidationError extends Error {
  constructor(readonly issues: readonly string[]) {
    super(`Невалідні змінні середовища:\n${issues.map((issue) => `  - ${issue}`).join('\n')}`);
    this.name = 'EnvValidationError';
  }
}

/**
 * Валідує змінні середовища. Текст помилки містить лише назви змінних і причину,
 * без значень, щоб секрети не потрапили в логи.
 */
export function loadEnv(raw: RawEnv): Env {
  const result = envSchema.safeParse(raw);
  if (result.success) {
    return result.data;
  }
  throw new EnvValidationError(
    result.error.issues.map((issue) => `${issue.path.join('.') || '(env)'}: ${issue.message}`),
  );
}
