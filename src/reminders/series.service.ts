import { Inject, Injectable } from '@nestjs/common';

import { PrismaService } from '../db/prisma.service';
import type { Reminder, ReminderSeries } from '../generated/prisma/client';
import { REMINDER_JOBS, type ReminderJobs } from './jobs';
import { formatRule, nextOccurrence, type RecurrenceRule, ruleOf } from './recurrence';
import { type NewReminder, RemindersService } from './reminders.service';

export type CancelSeriesResult =
  | { ok: true; series: ReminderSeries; cancelled: Reminder[] }
  | { ok: false; reason: 'not_found' | 'already_handled' };

/**
 * Повторювані нагадування (T25). Серія – правило (`reminder_series`), входження – звичайні
 * нагадування з `series_id` і `occurs_at` (час за правилом). Наступне входження створюється,
 * коли поточне доставлене або закрите, і рахується від `occurs_at`, а не від відкладеного `due_at`.
 */
@Injectable()
export class SeriesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly reminders: RemindersService,
    @Inject(REMINDER_JOBS) private readonly jobs: ReminderJobs,
  ) {}

  /**
   * Нова серія і перше входження в статусі `proposed` – далі [Ок]/[Скасувати], як у `/remind`.
   * `timezone` – зона автора правила.
   */
  async propose(
    input: Omit<NewReminder, 'dueAt'>,
    rule: RecurrenceRule,
    timezone: string,
    now: Date,
  ): Promise<{ reminder: Reminder; series: ReminderSeries }> {
    const series = await this.prisma.reminderSeries.create({
      data: {
        chatId: input.chatId,
        creatorId: input.creatorId,
        kind: rule.kind,
        weekday: rule.kind === 'weekly' ? rule.weekday : null,
        monthDay: rule.kind === 'monthly' ? rule.monthDay : null,
        hour: rule.hour,
        minute: rule.minute,
        timezone,
      },
    });
    const first = nextOccurrence(rule, timezone, now);
    try {
      const reminder = await this.reminders.propose(
        { ...input, dueAt: first, seriesId: series.id, occursAt: first },
        now,
      );
      return { reminder, series };
    } catch (error) {
      await this.prisma.reminderSeries.delete({ where: { id: series.id } });
      throw error;
    }
  }

  async find(seriesId: string): Promise<ReminderSeries | null> {
    return this.prisma.reminderSeries.findUnique({ where: { id: seriesId } });
  }

  /** «щопонеділка о 10:00» для серії; null – не серія (або скасована, якщо `activeOnly`). */
  async ruleText(
    seriesId: string | null,
    options: { activeOnly?: boolean } = {},
  ): Promise<string | null> {
    if (seriesId === null) {
      return null;
    }
    const series = await this.find(seriesId);
    if (!series || (options.activeOnly && series.cancelledAt !== null)) {
      return null;
    }
    const rule = ruleOf(series);
    return rule ? formatRule(rule) : null;
  }

  /** Підтвердження серії не прийняли ([Скасувати] чи 10 хв без [Ок]): серія закривається. */
  async closeUnconfirmed(reminder: Reminder, now: Date): Promise<void> {
    if (reminder.seriesId === null) {
      return;
    }
    await this.prisma.reminderSeries.updateMany({
      where: { id: reminder.seriesId, cancelledAt: null },
      data: { cancelledAt: now },
    });
  }

  /**
   * Наступне входження після `occurrence` (доставленого або закритого). Рівно одне: під
   * блокуванням рядка серії перевіряємо, чи вже є пізніше входження, а унікальний
   * `(series_id, occurs_at)` не дає вставити те саме двічі. Повторний виклик (рестарт, повтор
   * job) повертає вже створене входження і доставляє job, якщо його ще немає.
   * null – не серія, серію скасовано або вона пошкоджена.
   */
  async ensureNext(occurrence: Reminder, now: Date): Promise<Reminder | null> {
    const { seriesId, occursAt } = occurrence;
    if (seriesId === null || occursAt === null) {
      return null;
    }
    const next = await this.prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<
        ReminderSeries[]
      >`SELECT id FROM reminder_series WHERE id = ${seriesId}::uuid FOR UPDATE`;
      if (locked.length === 0) {
        return null;
      }
      const series = await tx.reminderSeries.findUniqueOrThrow({ where: { id: seriesId } });
      const rule = ruleOf(series);
      if (series.cancelledAt !== null || rule === null) {
        return null;
      }
      const later = await tx.reminder.findFirst({
        where: { seriesId, occursAt: { gt: occursAt } },
        orderBy: { occursAt: 'asc' },
      });
      if (later) {
        return later;
      }
      // Від правила; якщо входження дуже запізнилось (бот лежав) – пропущені входження не
      // надсилаємо пачкою, а беремо наступне після `now`.
      const from = occursAt.getTime() > now.getTime() ? occursAt : now;
      const at = nextOccurrence(rule, series.timezone, from);
      return tx.reminder.create({
        data: {
          chatId: occurrence.chatId,
          threadId: occurrence.threadId,
          sourceMessageId: occurrence.sourceMessageId,
          creatorId: occurrence.creatorId,
          assigneeId: occurrence.assigneeId,
          text: occurrence.text,
          origin: occurrence.origin,
          status: 'scheduled',
          dueAt: at,
          seriesId,
          occursAt: at,
        },
      });
    });
    if (!next || next.status !== 'scheduled' || next.jobId !== null) {
      return next;
    }
    const jobId = await this.jobs.scheduleFire(next.id, next.dueAt);
    const rows = await this.prisma.reminder.updateManyAndReturn({
      where: { id: next.id, status: 'scheduled', jobId: null },
      data: { jobId },
    });
    if (rows[0]) {
      return rows[0];
    }
    // Хтось інший уже поставив job (або входження змінили) – наш зайвий.
    await this.jobs.cancelFire(jobId).catch(() => undefined);
    return this.prisma.reminder.findUnique({ where: { id: next.id } });
  }

  /**
   * [Скасувати серію]: нових входжень не буде, ще не доставлене входження скасовується. Уже доставлені входження лишаються як є. Права перевіряє той, хто викликає.
   */
  async cancel(occurrenceId: string, chatId: bigint, now: Date): Promise<CancelSeriesResult> {
    const occurrence = await this.prisma.reminder.findUnique({ where: { id: occurrenceId } });
    if (!occurrence || occurrence.chatId !== chatId || occurrence.seriesId === null) {
      return { ok: false, reason: 'not_found' };
    }
    const seriesId = occurrence.seriesId;
    const rows = await this.prisma.reminderSeries.updateManyAndReturn({
      where: { id: seriesId, cancelledAt: null },
      data: { cancelledAt: now },
    });
    const series = rows[0];
    if (!series) {
      return { ok: false, reason: 'already_handled' };
    }
    // Після позначки: ensureNext під блокуванням бачить cancelled_at і нового не створить.
    // Лише останнє входження, і лише якщо його ще не доставляли: доставлене й потім відкладене
    // (знову `scheduled`) – уже не останнє, бо доставка створила наступне, тож лишається як є.
    const latest = await this.prisma.reminder.findFirst({
      where: { seriesId },
      orderBy: { occursAt: 'desc' },
    });
    const cancelled =
      latest && (latest.status === 'proposed' || latest.status === 'scheduled')
        ? await this.prisma.reminder.updateManyAndReturn({
            where: { id: latest.id, status: latest.status },
            data: { status: 'cancelled' },
          })
        : [];
    for (const reminder of cancelled) {
      if (reminder.jobId !== null && !reminder.jobId.includes(':')) {
        await this.jobs.cancelFire(reminder.jobId).catch(() => undefined);
      }
    }
    return { ok: true, series, cancelled };
  }
}
