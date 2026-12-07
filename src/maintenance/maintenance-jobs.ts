import { Injectable, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import type { PgBoss } from 'pg-boss';

import { PgBossReminderJobs } from '../reminders/jobs';
import { WeeklySummary } from '../summary/weekly-summary.service';
import { BotService } from '../telegram/bot.service';
import { RetentionService } from './retention.service';

/** Нічне чищення: 03:00 UTC. */
export const RETENTION_CLEANUP = 'retention.cleanup';
export const RETENTION_CRON = '0 3 * * *';
/** Перевірка прав бота і has_protected_content: щогодини. */
export const CHATS_CHECK = 'chats.check';
export const CHATS_CHECK_CRON = '0 * * * *';
/**
 * Тижневий підсумок (T26): кожні 5 хвилин; сам сервіс вирішує за зоною чату, чи настала
 * п'ятниця 17:00, тож зони з півгодинним зсувом теж отримують підсумок вчасно.
 */
export const WEEKLY_SUMMARY = 'weekly.summary';
export const WEEKLY_SUMMARY_CRON = '*/5 * * * *';

const RETRY = { retryLimit: 5, retryDelay: 60, retryBackoff: true } as const;
/** Якщо БД недоступна на старті – нова спроба зареєструвати розклад. */
const START_RETRY_MS = 60_000;

/** Розклади pg-boss на спільному екземплярі з нагадуваннями. */
@Injectable()
export class MaintenanceJobs implements OnModuleInit, OnApplicationShutdown {
  private retryTimer: NodeJS.Timeout | undefined;
  private stopped = false;

  constructor(
    private readonly shared: PgBossReminderJobs,
    private readonly retention: RetentionService,
    private readonly bot: BotService,
    private readonly summary: WeeklySummary,
    @InjectPinoLogger(MaintenanceJobs.name) private readonly logger: PinoLogger,
  ) {}

  async onModuleInit(): Promise<void> {
    // Тести ділять одну БД: розклад з реальним годинником чистив би їхні фікстури.
    if (process.env.NODE_ENV === 'test') {
      return;
    }
    await this.tryStart();
  }

  onApplicationShutdown(): void {
    this.stopped = true;
    clearTimeout(this.retryTimer);
  }

  private async tryStart(): Promise<void> {
    if (this.stopped) {
      return;
    }
    try {
      await this.start(await this.shared.instance());
    } catch (error) {
      this.logger.error(
        { code: error instanceof Error ? error.name : typeof error },
        'maintenance schedules start failed, will retry',
      );
      this.retryTimer = setTimeout(() => void this.tryStart(), START_RETRY_MS);
      this.retryTimer.unref();
    }
  }

  private async start(boss: PgBoss): Promise<void> {
    await boss.createQueue(RETENTION_CLEANUP, RETRY);
    await boss.createQueue(CHATS_CHECK);
    await boss.createQueue(WEEKLY_SUMMARY);
    // Пропущене через простій нічне чищення виконується один раз після старту.
    await boss.schedule(RETENTION_CLEANUP, RETENTION_CRON, null, { tz: 'UTC', missed: 'once' });
    await boss.schedule(CHATS_CHECK, CHATS_CHECK_CRON, null, { tz: 'UTC' });
    await boss.schedule(WEEKLY_SUMMARY, WEEKLY_SUMMARY_CRON, null, { tz: 'UTC' });
    await boss.work(RETENTION_CLEANUP, async () => {
      const result = await this.retention.cleanup();
      this.logger.info(result, 'retention cleanup done');
    });
    await boss.work(CHATS_CHECK, async () => {
      await this.bot.recheckChats();
    });
    await boss.work(WEEKLY_SUMMARY, async () => {
      await this.summary.run();
    });
  }
}
