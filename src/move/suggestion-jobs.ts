import { Injectable, type OnModuleInit } from '@nestjs/common';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import type { PgBoss } from 'pg-boss';
import { z } from 'zod';

import { PgBossReminderJobs } from '../reminders/jobs';

/** Пропозиція не вибрана за `expires_at` → `expired`, повідомлення бота видаляється. */
export const SUGGESTION_EXPIRE = 'suggestion.expire';

export const suggestionJobSchema = z.object({ suggestionId: z.uuid() });
export type SuggestionJob = z.infer<typeof suggestionJobSchema>;
export type SuggestionJobHandler = (job: SuggestionJob) => Promise<void>;

/** Повтори: обробник міг ще не зареєструватися або Telegram – впасти. */
const RETRY = { retryLimit: 10, retryDelay: 30, retryBackoff: true } as const;

export const SUGGESTION_JOBS = Symbol('SUGGESTION_JOBS');

/** Черга пропозицій. У тестах можна підмінити фейком. */
export interface SuggestionJobs {
  /** Ставить `suggestion.expire` на `at`, повертає id job. */
  scheduleExpire(suggestionId: string, at: Date): Promise<string>;
  onExpire(handler: SuggestionJobHandler): void;
}

/**
 * `suggestion.expire` на спільному екземплярі pg-boss із нагадуваннями. Якщо БД недоступна
 * на старті, реєстрація черги повторюється на наступному scheduleExpire.
 */
@Injectable()
export class PgBossSuggestionJobs implements SuggestionJobs, OnModuleInit {
  private ready: Promise<PgBoss> | undefined;
  private handler: SuggestionJobHandler | undefined;

  constructor(
    private readonly shared: PgBossReminderJobs,
    @InjectPinoLogger(PgBossSuggestionJobs.name) private readonly logger: PinoLogger,
  ) {}

  async onModuleInit(): Promise<void> {
    try {
      await this.started();
    } catch (error) {
      this.logger.error(
        { code: error instanceof Error ? error.name : typeof error },
        'suggestion queue start failed, will retry on use',
      );
    }
  }

  async scheduleExpire(suggestionId: string, at: Date): Promise<string> {
    const boss = await this.started();
    const data: SuggestionJob = { suggestionId };
    const id = await boss.send(SUGGESTION_EXPIRE, data, { startAfter: at, ...RETRY });
    if (id === null) {
      throw new Error(`pg-boss не створив job ${SUGGESTION_EXPIRE}`);
    }
    return id;
  }

  onExpire(handler: SuggestionJobHandler): void {
    this.handler = handler;
  }

  private started(): Promise<PgBoss> {
    this.ready ??= this.start().catch((error: unknown) => {
      this.ready = undefined;
      throw error;
    });
    return this.ready;
  }

  private async start(): Promise<PgBoss> {
    const boss = await this.shared.instance();
    await boss.createQueue(SUGGESTION_EXPIRE, RETRY);
    // Jobs, час яких минув, поки застосунок не працював, pg-boss видає одразу після старту.
    await boss.work<unknown>(SUGGESTION_EXPIRE, async (jobs) => {
      for (const job of jobs) {
        const parsed = suggestionJobSchema.safeParse(job.data);
        if (!parsed.success) {
          this.logger.warn({ jobId: job.id }, 'invalid suggestion.expire payload');
          continue;
        }
        if (!this.handler) {
          // Job повториться пізніше, коли обробник уже буде зареєстровано.
          throw new Error('немає обробника suggestion.expire');
        }
        await this.handler(parsed.data);
      }
    });
    return boss;
  }
}
