import { Inject, Injectable, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import type { Bot } from 'grammy';
import { DateTime } from 'luxon';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import type { PgBoss } from 'pg-boss';

import type { Env } from '../config/env';
import { ENV } from '../config/env.module';
import { DEFAULT_TIMEZONE, isValidTimezone } from '../config/timezone';
import { TopicAllowlist } from '../config/topic-allowlist';
import { PrismaService } from '../db/prisma.service';
import type { Reminder } from '../generated/prisma/client';
import { uk } from '../i18n/uk';
import { formatShort, messageLink, topicLink } from '../reminders/format';
import { PgBossReminderJobs } from '../reminders/jobs';
import { chatZone } from '../reminders/zones';
import { TELEGRAM_BOT } from '../telegram/bot.tokens';
import { errorCode } from '../telegram/errors';
import { dmUnreachable, escapeHtml } from './reminder-delivery';

/** Раз на 15 хв: вибрати людей, у яких зараз час дайджесту за їхньою зоною. */
export const DIGEST_SEND = 'digest.send';
export const DIGEST_CRON = '*/15 * * * *';
/** Вікно після `DIGEST_TIME`, у яке дайджест ще надсилаємо, – крок cron. */
export const DIGEST_WINDOW_MIN = 15;

/** Повтори вкладаються у вікно: cron спрацьовує на його початку, 3 × 60 с < 15 хв. */
const RETRY = { retryLimit: 3, retryDelay: 60 } as const;
/** Скільки пунктів у блоці; решта – «і ще N», щоб не впертися в ліміт 4096 символів. */
export const DIGEST_MAX_ITEMS = 20;
const MAX_ITEMS = DIGEST_MAX_ITEMS;
/** Якщо БД недоступна на старті – нова спроба зареєструвати розклад. */
const START_RETRY_MS = 60_000;

/**
 * Локальна дата (`yyyy-MM-dd`), якщо в зоні `zone` зараз будній день і час у вікні
 * [`time`, `time` + 15 хв); інакше null.
 */
export function digestDate(now: Date, zone: string, time: string): string | null {
  const local = DateTime.fromJSDate(now, { zone });
  if (local.weekday > 5) {
    return null;
  }
  const [hours, minutes] = time.split(':').map(Number);
  const start = (hours ?? 0) * 60 + (minutes ?? 0);
  const current = local.hour * 60 + local.minute;
  if (current < start || current >= start + DIGEST_WINDOW_MIN) {
    return null;
  }
  return local.toISODate();
}

export interface DigestRunResult {
  sent: number;
  /** Дайджест порожній – нічого не надіслали. */
  empty: number;
  /** DM не дійшов (403) – позначку /start скинуто. */
  unreachable: number;
}

/**
 * T24. Ранковий дайджест в особисті: у будні о `DIGEST_TIME` (9:30) у зоні людини – її
 * `scheduled`-нагадування на сьогодні і синки, що чекають згоди (T19.2), де вона учасник.
 * Лише для `/digest on` з позначкою `/start` (T23). Один дайджест на локальну дату
 * (`users.digest_sent_on`), тож рестарт чи повтор job не дублює. Без LLM.
 */
@Injectable()
export class MorningDigest implements OnModuleInit, OnApplicationShutdown {
  /** Годинник; тести його підміняють. */
  now: () => Date = () => new Date();
  private retryTimer: NodeJS.Timeout | undefined;
  private stopped = false;

  constructor(
    @Inject(TELEGRAM_BOT) private readonly bot: Bot,
    private readonly prisma: PrismaService,
    private readonly allowlist: TopicAllowlist,
    private readonly shared: PgBossReminderJobs,
    @Inject(ENV) private readonly env: Env,
    @InjectPinoLogger(MorningDigest.name) private readonly logger: PinoLogger,
  ) {}

  async onModuleInit(): Promise<void> {
    // Тести ділять одну БД і викликають run() самі з підміненим годинником.
    if (process.env.NODE_ENV === 'test') {
      return;
    }
    await this.tryStart();
  }

  onApplicationShutdown(): void {
    this.stopped = true;
    clearTimeout(this.retryTimer);
  }

  /** Один прохід job: надсилає дайджест усім, у кого зараз його час. */
  async run(): Promise<DigestRunResult> {
    const now = this.now();
    const result: DigestRunResult = { sent: 0, empty: 0, unreachable: 0 };
    const users = await this.prisma.user.findMany({
      where: { digest: true, dmStartedAt: { not: null } },
      select: { tgId: true, timezone: true },
    });
    let failed: unknown;
    for (const user of users) {
      try {
        const outcome = await this.forUser(user.tgId, user.timezone, now);
        if (outcome !== null) {
          result[outcome] += 1;
        }
      } catch (error) {
        // Одна людина не має зупиняти решту; job повториться, позначку для неї знято.
        failed = error;
        this.logger.error(
          { userId: String(user.tgId), code: errorCode(error) },
          'digest send failed',
        );
      }
    }
    if (failed !== undefined) {
      throw failed instanceof Error ? failed : new Error('digest send failed');
    }
    return result;
  }

  private async forUser(
    tgId: bigint,
    ownZone: string | null,
    now: Date,
  ): Promise<keyof DigestRunResult | null> {
    const zone = await this.zoneOf(tgId, ownZone);
    const date = digestDate(now, zone, this.env.DIGEST_TIME);
    if (date === null) {
      return null;
    }
    const day = new Date(`${date}T00:00:00Z`);
    // Атомарна позначка «сьогодні вже надсилали»: паралельний чи повторний прохід її не візьме.
    const claimed = await this.prisma.user.updateMany({
      where: {
        tgId,
        digest: true,
        dmStartedAt: { not: null },
        OR: [{ digestSentOn: null }, { digestSentOn: { not: day } }],
      },
      data: { digestSentOn: day },
    });
    if (claimed.count === 0) {
      return null;
    }
    try {
      const text = await this.compose(tgId, zone, now, date);
      if (text === null) {
        return 'empty';
      }
      await this.bot.api.sendMessage(Number(tgId), text, {
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
      });
    } catch (error) {
      if (dmUnreachable(error)) {
        // Як у T23: позначку /start скидаємо, дайджест сьогодні не повторюємо (позначка дати
        // лишається, навіть якщо скинути /start не вдалося).
        await this.prisma.user.update({ where: { tgId }, data: { dmStartedAt: null } });
        this.logger.warn({ userId: String(tgId), code: errorCode(error) }, 'digest dm unreachable');
        return 'unreachable';
      }
      // Інша помилка (БД, Telegram) – знімаємо позначку, щоб повтор job спробував ще раз.
      await this.prisma.user.updateMany({
        where: { tgId, digestSentOn: day },
        data: { digestSentOn: null },
      });
      throw error;
    }
    this.logger.info({ userId: String(tgId) }, 'digest sent');
    return 'sent';
  }

  /** Зона людини: `/tz`, інакше зона чату її останнього повідомлення, інакше дефолт. */
  private async zoneOf(tgId: bigint, ownZone: string | null): Promise<string> {
    if (ownZone !== null && isValidTimezone(ownZone)) {
      return ownZone;
    }
    const last = await this.prisma.message.findFirst({
      where: { fromId: tgId },
      orderBy: { sentAt: 'desc' },
      select: { chatId: true },
    });
    return last === null ? DEFAULT_TIMEZONE : chatZone(this.prisma, last.chatId);
  }

  /** HTML-текст дайджесту або null, якщо показувати нічого. */
  private async compose(
    tgId: bigint,
    zone: string,
    now: Date,
    date: string,
  ): Promise<string | null> {
    const local = DateTime.fromJSDate(now, { zone });
    const dayStart = local.startOf('day').toJSDate();
    const dayEnd = local.startOf('day').plus({ days: 1 }).toJSDate();
    const [todayAll, syncsAll] = await Promise.all([
      this.prisma.reminder.findMany({
        where: {
          status: 'scheduled',
          dueAt: { gte: dayStart, lt: dayEnd },
          // Виконавець; без assignee – автор (як у доставці T12/T23).
          OR: [{ assigneeId: tgId }, { assigneeId: null, creatorId: tgId }],
        },
        orderBy: { dueAt: 'asc' },
      }),
      this.prisma.reminder.findMany({
        where: {
          status: 'awaiting',
          OR: [
            { creatorId: tgId },
            { assigneeId: tgId },
            { partnerId: tgId },
            { awaitingFrom: tgId },
          ],
        },
        orderBy: { dueAt: 'asc' },
      }),
    ]);
    // Топік могли прибрати з config/topics.yaml – його нагадування не показуємо (як у доставці).
    const today = todayAll.filter((reminder) => this.topicAllowed(reminder));
    const syncs = syncsAll.filter((reminder) => this.topicAllowed(reminder));
    if (today.length === 0 && syncs.length === 0) {
      return null;
    }
    const texts = uk.reminders.digest;
    const lines = [texts.title(DateTime.fromISO(date).toFormat('dd.MM'))];
    if (today.length > 0) {
      lines.push('', texts.todayHeader);
      for (const reminder of today.slice(0, MAX_ITEMS)) {
        const time = DateTime.fromJSDate(reminder.dueAt, { zone }).toFormat('HH:mm');
        lines.push(texts.item(time, escapeHtml(reminder.text), escapeHtml(linkOf(reminder))));
      }
      if (today.length > MAX_ITEMS) {
        lines.push(texts.more(today.length - MAX_ITEMS));
      }
    }
    if (syncs.length > 0) {
      lines.push('', texts.syncsHeader);
      for (const reminder of syncs.slice(0, MAX_ITEMS)) {
        const when = formatShort(reminder.dueAt, zone);
        const link = escapeHtml(linkOf(reminder, reminder.consentMessageId));
        lines.push(texts.item(when, escapeHtml(reminder.text), link));
      }
      if (syncs.length > MAX_ITEMS) {
        lines.push(texts.more(syncs.length - MAX_ITEMS));
      }
    }
    return lines.join('\n');
  }

  private topicAllowed(reminder: Reminder): boolean {
    return this.allowlist.allows(
      Number(reminder.chatId),
      reminder.threadId === null ? null : Number(reminder.threadId),
    );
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
        'digest schedule start failed, will retry',
      );
      this.retryTimer = setTimeout(() => void this.tryStart(), START_RETRY_MS);
      this.retryTimer.unref();
    }
  }

  private async start(boss: PgBoss): Promise<void> {
    await boss.createQueue(DIGEST_SEND, RETRY);
    await boss.schedule(DIGEST_SEND, DIGEST_CRON, null, { tz: 'UTC' });
    await boss.work(DIGEST_SEND, async () => {
      const result = await this.run();
      this.logger.info(result, 'digest run done');
    });
  }
}

/** Посилання на джерело: повідомлення (`preferred`, інакше `source_message_id`), інакше топік. */
function linkOf(reminder: Reminder, preferred: bigint | null = null): string {
  const messageId = preferred ?? reminder.sourceMessageId;
  return messageId === null
    ? topicLink(reminder.chatId, reminder.threadId)
    : messageLink(reminder.chatId, reminder.threadId, messageId);
}
