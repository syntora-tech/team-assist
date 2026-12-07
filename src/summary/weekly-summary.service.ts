import { Inject, Injectable } from '@nestjs/common';
import type { Bot } from 'grammy';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';

import type { Env } from '../config/env';
import { ENV } from '../config/env.module';
import { TopicAllowlist } from '../config/topic-allowlist';
import { PrismaService } from '../db/prisma.service';
import { TELEGRAM_BOT } from '../telegram/bot.tokens';
import { errorCode } from '../telegram/errors';
import { renderSummary, type SummaryReminder, summaryWindow } from './weekly-summary';

/** Топік, куди йде підсумок: «Плани й звіти». */
/** Топік для тижневого підсумку за замовчуванням; перекривається env SUMMARY_TOPIC_KEY. */
export const SUMMARY_TOPIC_KEY = 'plans';
/** Транзакція тримає з'єднання, поки throttler і Bot API відповідають – як у вступі T20.1. */
export const SUMMARY_TX_TIMEOUT_MS = 60_000;

export type SummaryOutcome = 'sent' | 'empty' | 'skipped';

/**
 * Тижневий підсумок (T26). pg-boss викликає run() кожні 5 хвилин; для кожного чату з
 * ALLOWED_CHAT_IDS, де підсумок увімкнений і немає паузи, у п'ятницю від 17:00 у зоні чату
 * бере автонагадування тижня з топіків конфігу й пише їх у «Плани й звіти».
 *
 * Позначка тижня `chats.summary_week` ставиться в тій самій транзакції, що й відправка:
 * рестарт і повторний запуск підсумок не дублюють. Порожній тиждень теж ставить позначку –
 * нагадування, створене пізніше того ж вечора, підсумку вже не викликає.
 */
@Injectable()
export class WeeklySummary {
  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(TELEGRAM_BOT) private readonly bot: Pick<Bot, 'api'>,
    private readonly prisma: PrismaService,
    private readonly allowlist: TopicAllowlist,
    @InjectPinoLogger(WeeklySummary.name) private readonly logger: PinoLogger,
  ) {}

  async run(now = new Date()): Promise<void> {
    for (const chatId of this.env.ALLOWED_CHAT_IDS) {
      try {
        await this.runChat(chatId, now);
      } catch (error) {
        this.logger.warn({ chatId, code: errorCode(error) }, 'weekly summary failed');
      }
    }
  }

  /** Підсумок одного чату; результат – для тестів і логів. */
  async runChat(chatId: number, now = new Date()): Promise<SummaryOutcome> {
    const id = BigInt(chatId);
    const chat = await this.prisma.chat.findUnique({ where: { id } });
    if (!chat || !chat.isAllowed || !chat.summaryEnabled || chat.paused) {
      return 'skipped';
    }
    const window = summaryWindow(now, chat.timezone);
    if (!window.due || (chat.summaryWeek !== null && chat.summaryWeek >= window.weekStart)) {
      return 'skipped';
    }
    const plans = await this.prisma.topic.findUnique({
      where: { chatId_key: { chatId: id, key: this.env.SUMMARY_TOPIC_KEY } },
      select: { threadId: true },
    });
    if (!plans || !this.allowlist.allows(chatId, thread(plans.threadId))) {
      this.logger.warn({ chatId }, 'weekly summary: no plans topic in config');
      return 'skipped';
    }

    const text = renderSummary(
      await this.weekReminders(chatId, window.weekStart, now),
      window,
      chat.timezone,
    );
    const outcome = await this.prisma.$transaction(
      async (tx): Promise<SummaryOutcome> => {
        const { count } = await tx.chat.updateMany({
          where: {
            id,
            OR: [{ summaryWeek: null }, { summaryWeek: { lt: window.weekStart } }],
          },
          data: { summaryWeek: window.weekStart },
        });
        if (count === 0) {
          return 'skipped';
        }
        if (text === null) {
          return 'empty';
        }
        await this.bot.api.sendMessage(chatId, text, {
          ...(plans.threadId === null ? {} : { message_thread_id: Number(plans.threadId) }),
          link_preview_options: { is_disabled: true },
        });
        return 'sent';
      },
      { timeout: SUMMARY_TX_TIMEOUT_MS },
    );
    if (outcome !== 'skipped') {
      this.logger.info({ chatId, outcome }, 'weekly summary');
    }
    return outcome;
  }

  /**
   * Автонагадування (`origin = auto`), створені з понеділка 00:00 до `now` і підтверджені:
   * `done`, `scheduled`, `sent`. Нагадування з топіків, яких зараз немає в конфігу, пропускаються.
   */
  private async weekReminders(
    chatId: number,
    weekStart: Date,
    now: Date,
  ): Promise<SummaryReminder[]> {
    const reminders = await this.prisma.reminder.findMany({
      where: {
        chatId: BigInt(chatId),
        origin: 'auto',
        status: { in: ['done', 'scheduled', 'sent'] },
        createdAt: { gte: weekStart, lte: now },
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    const visible = reminders.filter((r) => this.allowlist.allows(chatId, thread(r.threadId)));
    const ids = [...new Set(visible.map((r) => r.assigneeId ?? r.creatorId))];
    const users = new Map(
      (await this.prisma.user.findMany({ where: { tgId: { in: ids } } })).map((u) => [u.tgId, u]),
    );
    return visible.map((r) => {
      const tgId = r.assigneeId ?? r.creatorId;
      const user = users.get(tgId);
      return {
        chatId: r.chatId,
        threadId: r.threadId,
        sourceMessageId: r.sourceMessageId,
        text: r.text,
        status: r.status as SummaryReminder['status'],
        who: {
          tgId,
          username: user?.username ?? null,
          displayName: user?.displayName ?? null,
        },
      };
    });
  }
}

function thread(threadId: bigint | null): number | null {
  return threadId === null ? null : Number(threadId);
}
