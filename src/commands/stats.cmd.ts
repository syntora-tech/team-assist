import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import type { Context } from 'grammy';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';

import { AdminRights } from '../admin/admin-rights.service';
import { isPrivateAdmin } from '../admin/private-admin';
import type { Env } from '../config/env';
import { ENV } from '../config/env.module';
import { PrismaService } from '../db/prisma.service';
import { collectMetrics, formatMetrics, STATS_DAYS } from '../maintenance/metrics';
import { ChatGate } from '../telegram/middlewares/chat-gate';
import { TopicGate } from '../telegram/middlewares/topic-gate';
import { uk } from '../i18n/uk';

/**
 * /stats – метрики за 7 днів, лише в приваті і лише адмінам: з ADMIN_TG_IDS або адмінам
 * групи з ALLOWED_CHAT_IDS. Решта отримує звичайну фразу привату.
 */
@Injectable()
export class StatsCommand implements OnModuleInit {
  /** Годинник; тести його підміняють. */
  now: () => Date = () => new Date();

  constructor(
    private readonly chatGate: ChatGate,
    private readonly topicGate: TopicGate,
    private readonly prisma: PrismaService,
    private readonly rights: AdminRights,
    @Inject(ENV) private readonly env: Env,
    @InjectPinoLogger(StatsCommand.name) private readonly logger: PinoLogger,
  ) {}

  onModuleInit(): void {
    this.chatGate.onPrivate((ctx) => this.handle(ctx));
  }

  private async handle(ctx: Context): Promise<boolean> {
    const from = ctx.from;
    if (!ctx.hasCommand('stats') || from === undefined || !(await this.isAdmin(from.id))) {
      return false;
    }
    const metrics = await collectMetrics(this.prisma, { until: this.now(), days: STATS_DAYS });
    // Лічильник TopicGate живе в пам'яті процесу: лише в /stats, не в report:metrics.
    const ignored = uk.metrics.ignoredUpdates(this.topicGate.ignoredCount);
    await ctx.reply(`${formatMetrics(metrics)}\n\n${ignored}`);
    this.logger.info({ by: from.id }, 'stats sent');
    return true;
  }

  private isAdmin(userId: number): Promise<boolean> {
    return isPrivateAdmin(this.rights, this.env, userId);
  }
}
