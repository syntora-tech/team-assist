import { randomUUID } from 'node:crypto';

import { Inject, Injectable } from '@nestjs/common';

import { PrismaService } from '../db/prisma.service';
import type { Reminder, ReminderOrigin, ReminderSeries } from '../generated/prisma/client';
import { REMINDER_JOBS, type ReminderJobs } from './jobs';
import { formatRule, ruleOf } from './recurrence';

/** Скільки чекаємо [Ок] на підтвердженні, перш ніж скасувати нагадування. */
export const PROPOSAL_TTL_MS = 10 * 60 * 1_000;

/** Скільки чекаємо [Так] на пропозиції автодетекту (T13). */
export const AUTO_PROPOSAL_TTL_MS = 2 * 60 * 60 * 1_000;

export interface ProposeOptions {
  /** `command` – `/remind`, `auto` – автодетект обіцянки. */
  origin: ReminderOrigin;
  /** Через скільки без відповіді нагадування скасовується. */
  ttlMs: number;
}

const COMMAND_PROPOSAL: ProposeOptions = { origin: 'command', ttlMs: PROPOSAL_TTL_MS };

/** Статуси, які `/todo` вважає відкритими. */
export const OPEN_STATUSES = ['scheduled', 'sent'] as const;

export interface NewReminder {
  chatId: bigint;
  /** null – General. */
  threadId: bigint | null;
  sourceMessageId: bigint | null;
  creatorId: bigint;
  assigneeId: bigint;
  text: string;
  dueAt: Date;
  /** T25: входження серії і його час за правилом. */
  seriesId?: string;
  occursAt?: Date;
}

export type ProposalActionResult =
  | { ok: true; reminder: Reminder }
  | { ok: false; reason: 'not_found' | 'not_allowed' | 'already_handled' };

/** Нагадування, що чекає згоди другого учасника (T19.2). */
export interface AwaitingReminder extends NewReminder {
  partnerId: bigint;
  /** Від кого чекаємо згоди. */
  awaitingFrom: bigint;
  /** Повідомлення, реплай чи реакція на яке – згода. */
  consentMessageId: bigint;
}

/** Відповідь того, від кого чекаємо згоди (T19.2). */
export type ConsentTransition =
  | { kind: 'consent' }
  | { kind: 'refusal' }
  | { kind: 'counter'; dueAt: Date; messageId: bigint; awaitingFrom: bigint };

export type DeliveryActionResult =
  { ok: true; reminder: Reminder } | { ok: false; reason: 'not_found' | 'already_handled' };

/** Тимчасовий `job_id` на час постановки нового job при відкладанні. */
const RESCHEDULING_PREFIX = 'rescheduling:';

/** З яких статусів нагадування можна відкласти. */
export type RescheduleFrom = 'sent' | 'scheduled';

/** Через скільки після доставки без реакції бот нагадує вдруге. */
export const REPEAT_AFTER_MS = 24 * 60 * 60 * 1_000;

export interface OpenReminder {
  id: string;
  chatId: bigint;
  threadId: bigint | null;
  sourceMessageId: bigint | null;
  dueAt: Date;
  text: string;
  assigneeId: bigint | null;
  assigneeUsername: string | null;
  assigneeName: string | null;
  /** T25: правило серії («щопонеділка о 10:00»); null – звичайне нагадування. */
  seriesRule: string | null;
}

/**
 * Життєвий цикл нагадування: `proposed` → [Ок] → `scheduled` (job `reminder.fire`),
 * [Скасувати] або TTL без відповіді (10 хв для `/remind`, 2 год для автодетекту) → `cancelled`.
 * Переходи – атомарні за статусом.
 */
@Injectable()
export class RemindersService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(REMINDER_JOBS) private readonly jobs: ReminderJobs,
  ) {}

  /** Нове нагадування в статусі `proposed` і job автоскасування через TTL (за замовчуванням 10 хв). */
  async propose(
    input: NewReminder,
    now: Date,
    options: ProposeOptions = COMMAND_PROPOSAL,
  ): Promise<Reminder> {
    const reminder = await this.prisma.reminder.create({
      data: { ...input, status: 'proposed', origin: options.origin },
    });
    try {
      await this.jobs.scheduleExpire(reminder.id, new Date(now.getTime() + options.ttlMs));
    } catch (error) {
      // Без job автоскасування запис лишився б proposed назавжди.
      await this.prisma.reminder.delete({ where: { id: reminder.id } });
      throw error;
    }
    return reminder;
  }

  /**
   * T19.2: нагадування `awaiting` – бот нічого не пише, доки другий учасник не погодиться.
   * Без згоди за `ttlMs` (2 год) його скасовує той самий `reminder.expire`.
   */
  async awaitConsent(input: AwaitingReminder, now: Date, ttlMs: number): Promise<Reminder> {
    const reminder = await this.prisma.reminder.create({
      data: { ...input, status: 'awaiting', origin: 'auto', consentAskedAt: now },
    });
    try {
      await this.jobs.scheduleExpire(reminder.id, new Date(now.getTime() + ttlMs));
    } catch (error) {
      await this.prisma.reminder.delete({ where: { id: reminder.id } });
      throw error;
    }
    return reminder;
  }

  /**
   * T19.2: відповідь того, від кого чекаємо згоди. Згода – `scheduled` і job `reminder.fire`;
   * відмова – `cancelled`; контрпропозиція – новий час і тепер чекаємо згоди іншого учасника.
   * Переходи атомарні за статусом `awaiting` і `awaiting_from`. null – уже оброблено.
   */
  async answerConsent(
    id: string,
    actorId: bigint,
    transition: ConsentTransition,
    now: Date,
  ): Promise<Reminder | null> {
    const where = { id, status: 'awaiting' as const, awaitingFrom: actorId };
    if (transition.kind === 'counter') {
      const rows = await this.prisma.reminder.updateManyAndReturn({
        where,
        data: {
          dueAt: transition.dueAt,
          awaitingFrom: transition.awaitingFrom,
          consentMessageId: transition.messageId,
          consentAskedAt: now,
        },
      });
      return rows[0] ?? null;
    }
    if (transition.kind === 'refusal') {
      const rows = await this.prisma.reminder.updateManyAndReturn({
        where,
        data: { status: 'cancelled', awaitingFrom: null },
      });
      return rows[0] ?? null;
    }
    const rows = await this.prisma.reminder.updateManyAndReturn({
      where,
      data: { status: 'scheduled', awaitingFrom: null },
    });
    const accepted = rows[0];
    if (!accepted) {
      return null;
    }
    let jobId: string;
    try {
      jobId = await this.jobs.scheduleFire(id, accepted.dueAt);
    } catch (error) {
      // Без job нагадування не прийде: повертаємо в awaiting, згоду можна дати ще раз.
      await this.prisma.reminder.updateMany({
        where: { id, status: 'scheduled', jobId: null },
        data: { status: 'awaiting', awaitingFrom: actorId },
      });
      throw error;
    }
    return this.prisma.reminder.update({ where: { id }, data: { jobId } });
  }

  /** [Скасувати] під домовленістю (T19.2): `scheduled` → `cancelled`, лише учасник. */
  async dropAgreed(id: string, chatId: bigint, actorId: bigint): Promise<ProposalActionResult> {
    const reminder = await this.prisma.reminder.findUnique({ where: { id } });
    if (!reminder || reminder.chatId !== chatId) {
      return { ok: false, reason: 'not_found' };
    }
    const participants = [reminder.creatorId, reminder.assigneeId, reminder.partnerId];
    if (!participants.includes(actorId)) {
      return { ok: false, reason: 'not_allowed' };
    }
    const rows = await this.prisma.reminder.updateManyAndReturn({
      where: { id, status: 'scheduled' },
      data: { status: 'cancelled' },
    });
    const dropped = rows[0];
    return dropped ? { ok: true, reminder: dropped } : { ok: false, reason: 'already_handled' };
  }

  async attachBotMessage(id: string, botMessageId: bigint): Promise<void> {
    await this.prisma.reminder.update({ where: { id }, data: { botMessageId } });
  }

  /** [Ок]: лише автор, лише з `proposed`. Ставить `reminder.fire` на `due_at`. */
  async confirm(id: string, chatId: bigint, actorId: bigint): Promise<ProposalActionResult> {
    const checked = await this.checkProposal(id, chatId, actorId);
    if (!checked.ok) {
      return checked;
    }
    const moved = await this.prisma.reminder.updateMany({
      where: { id, status: 'proposed' },
      data: { status: 'scheduled' },
    });
    if (moved.count === 0) {
      return { ok: false, reason: 'already_handled' };
    }
    let jobId: string;
    try {
      jobId = await this.jobs.scheduleFire(id, checked.reminder.dueAt);
    } catch (error) {
      // Без job нагадування не прийде: повертаємо в proposed, щоб [Ок] можна було натиснути ще раз.
      await this.prisma.reminder.updateMany({
        where: { id, status: 'scheduled' },
        data: { status: 'proposed' },
      });
      throw error;
    }
    const reminder = await this.prisma.reminder.update({ where: { id }, data: { jobId } });
    return { ok: true, reminder };
  }

  /** [Скасувати]: лише автор, лише з `proposed`. */
  async cancel(id: string, chatId: bigint, actorId: bigint): Promise<ProposalActionResult> {
    const checked = await this.checkProposal(id, chatId, actorId);
    if (!checked.ok) {
      return checked;
    }
    return this.toCancelled(id);
  }

  /**
   * Автоскасування: `proposed` або `awaiting` (T19.2) → `cancelled`.
   * null – нагадування вже оброблене або немає.
   */
  async expire(id: string): Promise<Reminder | null> {
    const rows = await this.prisma.reminder.updateManyAndReturn({
      where: { id, status: { in: ['proposed', 'awaiting'] } },
      data: { status: 'cancelled', awaitingFrom: null },
    });
    return rows[0] ?? null;
  }

  /**
   * Доставка: `scheduled` → `sent`, лише для job, що належить нагадуванню (`job_id` той самий
   * або ще не записаний). null – нагадування вже оброблене, перенесене чи немає.
   */
  async claimDelivery(id: string, jobId: string): Promise<Reminder | null> {
    const rows = await this.prisma.reminder.updateManyAndReturn({
      where: { id, status: 'scheduled', OR: [{ jobId: null }, { jobId }] },
      data: { status: 'sent' },
    });
    return rows[0] ?? null;
  }

  /** Telegram не прийняв нагадування: назад у `scheduled`, job повториться. */
  async releaseDelivery(id: string): Promise<void> {
    await this.prisma.reminder.updateMany({
      where: { id, status: 'sent' },
      data: { status: 'scheduled' },
    });
  }

  /** Топіка вже немає в конфігу: нагадування не доставляємо. */
  async cancelScheduled(id: string): Promise<boolean> {
    const moved = await this.prisma.reminder.updateMany({
      where: { id, status: 'scheduled' },
      data: { status: 'cancelled' },
    });
    return moved.count > 0;
  }

  /**
   * Записує повідомлення доставки і ставить повтор через 24 год, якщо його ще не було.
   * `deliveryChatId` – особисті виконавця (T23), null – група нагадування.
   */
  async markDelivered(
    reminder: Reminder,
    botMessageId: bigint,
    now: Date,
    deliveryChatId: bigint | null = null,
  ): Promise<void> {
    await this.prisma.reminder.update({
      where: { id: reminder.id },
      data: { botMessageId, deliveryChatId },
    });
    if (!reminder.repeatSent) {
      await this.jobs.scheduleRepeat(
        reminder.id,
        botMessageId,
        new Date(now.getTime() + REPEAT_AFTER_MS),
      );
    }
  }

  /**
   * Повтор: лише якщо нагадування досі `sent` тим самим повідомленням і повтору ще не було.
   * Атомарно ставить `repeat_sent = true`.
   */
  async claimRepeat(id: string, botMessageId: bigint): Promise<Reminder | null> {
    const rows = await this.prisma.reminder.updateManyAndReturn({
      where: { id, status: 'sent', botMessageId, repeatSent: false },
      data: { repeatSent: true },
    });
    return rows[0] ?? null;
  }

  async attachRepeatMessage(
    id: string,
    botMessageId: bigint,
    deliveryChatId: bigint | null = null,
  ): Promise<void> {
    await this.prisma.reminder.updateMany({
      where: { id, status: 'sent' },
      data: { botMessageId, deliveryChatId },
    });
  }

  /**
   * Після перенесення повідомлення (MoveService, T07): відкриті нагадування, прив'язані до
   * будь-якого з `fromMessageIds`, тепер стосуються цільового топіка й пересланого повідомлення.
   * Повертає кількість змінених нагадувань.
   */
  async retargetAfterMove(
    chatId: bigint,
    fromMessageIds: readonly bigint[],
    toThreadId: bigint | null,
    toMessageId: bigint,
  ): Promise<number> {
    if (fromMessageIds.length === 0) {
      return 0;
    }
    const moved = await this.prisma.reminder.updateMany({
      where: {
        chatId,
        sourceMessageId: { in: [...fromMessageIds] },
        status: { in: ['proposed', ...OPEN_STATUSES] },
      },
      data: { threadId: toThreadId, sourceMessageId: toMessageId },
    });
    return moved.count;
  }

  /** Нагадування з доставки в цьому чаті – для перевірки прав на кнопки. */
  async findInChat(id: string, chatId: bigint): Promise<Reminder | null> {
    const reminder = await this.prisma.reminder.findUnique({ where: { id } });
    return reminder && reminder.chatId === chatId ? reminder : null;
  }

  /**
   * [Готово]: `sent` (за замовчуванням) або ще не доставлене `scheduled` (`/todo`, T22) → `done`.
   * Job ще не доставленого нагадування скасовується; повтор сам перевіряє статус `sent`.
   */
  async complete(
    id: string,
    chatId: bigint,
    from: readonly RescheduleFrom[] = ['sent'],
  ): Promise<DeliveryActionResult> {
    const before = await this.prisma.reminder.findUnique({ where: { id } });
    if (!before || before.chatId !== chatId) {
      return { ok: false, reason: 'not_found' };
    }
    const rows = await this.prisma.reminder.updateManyAndReturn({
      where: { id, chatId, status: { in: [...from] } },
      data: { status: 'done' },
    });
    const reminder = rows[0];
    if (!reminder) {
      return { ok: false, reason: 'already_handled' };
    }
    if (before.status === 'scheduled') {
      await this.dropFireJob(before.jobId);
    }
    return { ok: true, reminder };
  }

  /**
   * Відкладання (кнопки T12/T21, реплай T21, `/todo` T22): `sent` (за замовчуванням) або ще не
   * доставлене `scheduled` → `scheduled` з новим `due_at` і новим job. Старі job стають
   * недійсними: доставка звіряє `job_id`, повтор – статус `sent` і повідомлення.
   * `repeat_sent` не скидається (рішення T12).
   */
  async reschedule(
    id: string,
    chatId: bigint,
    dueAt: Date,
    from: readonly RescheduleFrom[] = ['sent'],
  ): Promise<DeliveryActionResult> {
    const before = await this.prisma.reminder.findUnique({ where: { id } });
    if (!before || before.chatId !== chatId) {
      return { ok: false, reason: 'not_found' };
    }
    if (!(from as readonly string[]).includes(before.status)) {
      return { ok: false, reason: 'already_handled' };
    }
    // Не null: `claimDelivery` приймає job, коли `job_id` ще не записаний, – старий job
    // відкладеного `scheduled` у цьому вікні доставив би нагадування за старим часом.
    const placeholder = `${RESCHEDULING_PREFIX}${randomUUID()}`;
    const moved = await this.prisma.reminder.updateMany({
      where: { id, status: before.status, jobId: before.jobId, dueAt: before.dueAt },
      data: { status: 'scheduled', dueAt, jobId: placeholder },
    });
    if (moved.count === 0) {
      return { ok: false, reason: 'already_handled' };
    }
    let jobId: string;
    try {
      jobId = await this.jobs.scheduleFire(id, dueAt);
    } catch (error) {
      // Без job нагадування не прийде: повертаємо як було.
      await this.prisma.reminder.updateMany({
        where: { id, status: 'scheduled', jobId: placeholder },
        data: { status: before.status, dueAt: before.dueAt, jobId: before.jobId },
      });
      throw error;
    }
    const rows = await this.prisma.reminder.updateManyAndReturn({
      where: { id, jobId: placeholder },
      data: { jobId },
    });
    if (before.status === 'scheduled') {
      await this.dropFireJob(before.jobId);
    }
    const reminder = rows[0];
    // Інакше нагадування тим часом змінили (наприклад, [Готово]) – це вже його стан.
    return reminder
      ? { ok: true, reminder }
      : { ok: true, reminder: await this.prisma.reminder.findUniqueOrThrow({ where: { id } }) };
  }

  /**
   * Відкриті (`scheduled`, `sent`) нагадування чату за `due_at`.
   * `userId` задано – лише ті, де користувач автор, виконавець або другий учасник (T19.2).
   */
  async listOpen(chatId: bigint, userId: bigint | null): Promise<OpenReminder[]> {
    const reminders = await this.prisma.reminder.findMany({
      where: {
        chatId,
        status: { in: [...OPEN_STATUSES] },
        ...(userId === null
          ? {}
          : { OR: [{ creatorId: userId }, { assigneeId: userId }, { partnerId: userId }] }),
      },
      orderBy: [{ dueAt: 'asc' }, { id: 'asc' }],
      include: { series: true },
    });
    const assigneeIds = [
      ...new Set(reminders.flatMap((r) => (r.assigneeId === null ? [] : [r.assigneeId]))),
    ];
    const users = await this.prisma.user.findMany({ where: { tgId: { in: assigneeIds } } });
    const byId = new Map(users.map((user) => [user.tgId, user]));
    return reminders.map((r) => {
      const assignee = r.assigneeId === null ? undefined : byId.get(r.assigneeId);
      return {
        id: r.id,
        chatId: r.chatId,
        threadId: r.threadId,
        sourceMessageId: r.sourceMessageId,
        dueAt: r.dueAt,
        text: r.text,
        assigneeId: r.assigneeId,
        assigneeUsername: assignee?.username ?? null,
        assigneeName: assignee?.displayName ?? null,
        seriesRule: seriesRuleText(r.series),
      };
    });
  }

  /**
   * Прибирає з черги старий `reminder.fire`. Помилку не прокидаємо: перехід уже відбувся, а
   * доставка однаково відкине job з чужим `job_id` або статусом не `scheduled`.
   */
  private async dropFireJob(jobId: string | null): Promise<void> {
    if (jobId === null || jobId.startsWith(RESCHEDULING_PREFIX)) {
      return;
    }
    try {
      await this.jobs.cancelFire(jobId);
    } catch {
      // Див. коментар вище: job без змін просто відпрацює вхолосту.
    }
  }

  private async checkProposal(
    id: string,
    chatId: bigint,
    actorId: bigint,
  ): Promise<ProposalActionResult> {
    const reminder = await this.prisma.reminder.findUnique({ where: { id } });
    if (!reminder || reminder.chatId !== chatId) {
      return { ok: false, reason: 'not_found' };
    }
    if (reminder.creatorId !== actorId) {
      return { ok: false, reason: 'not_allowed' };
    }
    if (reminder.status !== 'proposed') {
      return { ok: false, reason: 'already_handled' };
    }
    return { ok: true, reminder };
  }

  private async toCancelled(id: string): Promise<ProposalActionResult> {
    const rows = await this.prisma.reminder.updateManyAndReturn({
      where: { id, status: 'proposed' },
      data: { status: 'cancelled' },
    });
    const reminder = rows[0];
    return reminder ? { ok: true, reminder } : { ok: false, reason: 'already_handled' };
  }
}

/** Правило серії для `/todo`; скасована серія – null: нових входжень уже не буде. */
function seriesRuleText(series: ReminderSeries | null): string | null {
  if (!series || series.cancelledAt !== null) {
    return null;
  }
  const rule = ruleOf(series);
  return rule ? formatRule(rule) : null;
}
