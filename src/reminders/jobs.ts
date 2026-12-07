import {
  type DynamicModule,
  Global,
  Inject,
  Injectable,
  Module,
  type OnApplicationShutdown,
  type OnModuleInit,
  Optional,
} from '@nestjs/common';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { PgBoss } from 'pg-boss';
import { z } from 'zod';

import type { Env } from '../config/env';
import { ENV } from '../config/env.module';

/** Доставка нагадування на `due_at`. */
export const REMINDER_FIRE = 'reminder.fire';
/** Автоскасування непідтвердженого нагадування. */
export const REMINDER_EXPIRE = 'reminder.expire';
/** Одне повторне нагадування через 24 год після доставки. */
export const REMINDER_REPEAT = 'reminder.repeat';

export const PGBOSS_SCHEMA = 'pgboss';

/** Інша схема pg-boss – лише для тестів: паралельні файли тестів не мають ділити одну чергу. */
export const PGBOSS_SCHEMA_OVERRIDE = Symbol('PGBOSS_SCHEMA_OVERRIDE');

@Global()
@Module({})
export class PgBossSchemaOverrideModule {
  static forRoot(schema: string | null): DynamicModule {
    return {
      module: PgBossSchemaOverrideModule,
      providers: [{ provide: PGBOSS_SCHEMA_OVERRIDE, useValue: schema }],
      exports: [PGBOSS_SCHEMA_OVERRIDE],
    };
  }
}

export const reminderJobSchema = z.object({ reminderId: z.uuid() });
export type ReminderJob = z.infer<typeof reminderJobSchema>;

export type ReminderJobHandler = (job: ReminderJob) => Promise<void>;

/**
 * `reminder.fire`: коли job поставили – щоб відрізнити запізнення від [Ок] після `due_at`.
 * Jobs, поставлені до T12, `scheduledAt` не мають – для них запізнення рахуємо від `due_at`.
 */
export const fireJobSchema = reminderJobSchema.extend({ scheduledAt: z.iso.datetime().optional() });
export interface FireJob {
  reminderId: string;
  /** id job у pg-boss – має збігатися з `reminders.job_id`. */
  jobId: string;
  /** null – job без `scheduledAt` (поставлений до T12). */
  scheduledAt: Date | null;
}
export type FireJobHandler = (job: FireJob) => Promise<void>;

/** `reminder.repeat`: повідомлення доставки, до якого належить повтор. */
export const repeatJobSchema = reminderJobSchema.extend({
  botMessageId: z.string().regex(/^\d+$/),
});
export interface RepeatJob {
  reminderId: string;
  botMessageId: bigint;
}
export type RepeatJobHandler = (job: RepeatJob) => Promise<void>;

/** Повтори для jobs, яким потрібен Telegram: обробник міг ще не зареєструватися або Telegram – впасти. */
const RETRY = { retryLimit: 10, retryDelay: 30, retryBackoff: true } as const;

export const REMINDER_JOBS = Symbol('REMINDER_JOBS');

/** Черга нагадувань. У тестах можна підмінити фейком. */
export interface ReminderJobs {
  /** Ставить `reminder.fire` на `dueAt`, повертає id job. */
  scheduleFire(reminderId: string, dueAt: Date): Promise<string>;
  /**
   * Скасовує ще не виконаний `reminder.fire` (T22). Уже виконаний чи невідомий job – без змін.
   * Доставка однаково звіряє `job_id`, тож це прибирання черги, а не гарантія.
   */
  cancelFire(jobId: string): Promise<void>;
  /** Ставить `reminder.expire` на `at`. */
  scheduleExpire(reminderId: string, at: Date): Promise<string>;
  /** Ставить `reminder.repeat` на `at` для повідомлення доставки `botMessageId`. */
  scheduleRepeat(reminderId: string, botMessageId: bigint, at: Date): Promise<string>;
  /** Реєструє обробник `reminder.expire`. */
  onExpire(handler: ReminderJobHandler): void;
  /** Реєструє обробник `reminder.fire`. */
  onFire(handler: FireJobHandler): void;
  /** Реєструє обробник `reminder.repeat`. */
  onRepeat(handler: RepeatJobHandler): void;
}

/**
 * pg-boss на тому ж Postgres. Стартує на onModuleInit; якщо БД недоступна, застосунок
 * однаково піднімається, а старт повторюється на наступній операції з чергою.
 */
@Injectable()
export class PgBossReminderJobs implements ReminderJobs, OnModuleInit, OnApplicationShutdown {
  private readonly boss: PgBoss;
  private starting: Promise<PgBoss> | undefined;
  private expireHandler: ReminderJobHandler | undefined;
  private fireHandler: FireJobHandler | undefined;
  private repeatHandler: RepeatJobHandler | undefined;
  private stopped = false;

  constructor(
    @Inject(ENV) env: Env,
    @InjectPinoLogger(PgBossReminderJobs.name) private readonly logger: PinoLogger,
    @Optional() @Inject(PGBOSS_SCHEMA_OVERRIDE) schemaOverride: string | null = null,
  ) {
    this.boss = new PgBoss({
      connectionString: env.DATABASE_URL,
      schema: schemaOverride ?? PGBOSS_SCHEMA,
      application_name: 'team-assist-jobs',
      max: 4,
    });
    this.boss.on('error', (error: unknown) => {
      this.logger.error({ code: errorName(error) }, 'pg-boss error');
    });
  }

  async onModuleInit(): Promise<void> {
    try {
      await this.started();
    } catch (error) {
      this.logger.error({ code: errorName(error) }, 'pg-boss start failed, will retry on use');
    }
  }

  async onApplicationShutdown(): Promise<void> {
    this.stopped = true;
    if (this.starting) {
      await this.starting.catch(() => undefined);
      await this.boss.stop({ graceful: true, timeout: 5_000 });
    }
  }

  /** Сам pg-boss – для тестів і обробника T12. */
  async instance(): Promise<PgBoss> {
    return this.started();
  }

  async scheduleFire(reminderId: string, dueAt: Date): Promise<string> {
    const data: Required<z.infer<typeof fireJobSchema>> = {
      reminderId,
      scheduledAt: new Date().toISOString(),
    };
    return this.send(REMINDER_FIRE, data, { startAfter: dueAt, ...RETRY });
  }

  async cancelFire(jobId: string): Promise<void> {
    const boss = await this.started();
    await boss.cancel(REMINDER_FIRE, jobId);
  }

  async scheduleExpire(reminderId: string, at: Date): Promise<string> {
    const data: ReminderJob = { reminderId };
    return this.send(REMINDER_EXPIRE, data, { startAfter: at });
  }

  async scheduleRepeat(reminderId: string, botMessageId: bigint, at: Date): Promise<string> {
    const data: z.infer<typeof repeatJobSchema> = {
      reminderId,
      botMessageId: String(botMessageId),
    };
    return this.send(REMINDER_REPEAT, data, { startAfter: at, ...RETRY });
  }

  onExpire(handler: ReminderJobHandler): void {
    this.expireHandler = handler;
  }

  onFire(handler: FireJobHandler): void {
    this.fireHandler = handler;
  }

  onRepeat(handler: RepeatJobHandler): void {
    this.repeatHandler = handler;
  }

  private async send(
    queue: string,
    data: object,
    options: { startAfter: Date; retryLimit?: number; retryDelay?: number; retryBackoff?: boolean },
  ): Promise<string> {
    const boss = await this.started();
    const id = await boss.send(queue, data, options);
    if (id === null) {
      throw new Error(`pg-boss не створив job ${queue}`);
    }
    return id;
  }

  private started(): Promise<PgBoss> {
    if (this.stopped) {
      return Promise.reject(new Error('pg-boss зупинено'));
    }
    this.starting ??= this.start().catch((error: unknown) => {
      this.starting = undefined;
      throw error;
    });
    return this.starting;
  }

  private async start(): Promise<PgBoss> {
    await this.boss.start();
    await this.boss.createQueue(REMINDER_FIRE, RETRY);
    await this.boss.createQueue(REMINDER_REPEAT, RETRY);
    // Обробник реєструє модуль команд трохи пізніше за старт worker – повтори це покривають.
    await this.boss.createQueue(REMINDER_EXPIRE, {
      retryLimit: 10,
      retryDelay: 30,
      retryBackoff: true,
    });
    await this.boss.work<unknown>(REMINDER_EXPIRE, async (jobs) => {
      for (const job of jobs) {
        const parsed = reminderJobSchema.safeParse(job.data);
        if (!parsed.success) {
          this.logger.warn({ jobId: job.id }, 'invalid reminder.expire payload');
          continue;
        }
        if (!this.expireHandler) {
          // Job повториться пізніше, коли обробник уже буде зареєстровано.
          throw new Error('немає обробника reminder.expire');
        }
        await this.expireHandler(parsed.data);
      }
    });
    // Jobs, час яких минув, поки застосунок не працював, pg-boss видає одразу після старту.
    await this.boss.work<unknown>(REMINDER_FIRE, async (jobs) => {
      for (const job of jobs) {
        const parsed = fireJobSchema.safeParse(job.data);
        if (!parsed.success) {
          this.logger.warn({ jobId: job.id }, 'invalid reminder.fire payload');
          continue;
        }
        if (!this.fireHandler) {
          throw new Error('немає обробника reminder.fire');
        }
        await this.fireHandler({
          reminderId: parsed.data.reminderId,
          jobId: job.id,
          scheduledAt:
            parsed.data.scheduledAt === undefined ? null : new Date(parsed.data.scheduledAt),
        });
      }
    });
    await this.boss.work<unknown>(REMINDER_REPEAT, async (jobs) => {
      for (const job of jobs) {
        const parsed = repeatJobSchema.safeParse(job.data);
        if (!parsed.success) {
          this.logger.warn({ jobId: job.id }, 'invalid reminder.repeat payload');
          continue;
        }
        if (!this.repeatHandler) {
          throw new Error('немає обробника reminder.repeat');
        }
        await this.repeatHandler({
          reminderId: parsed.data.reminderId,
          botMessageId: BigInt(parsed.data.botMessageId),
        });
      }
    });
    return this.boss;
  }
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}
