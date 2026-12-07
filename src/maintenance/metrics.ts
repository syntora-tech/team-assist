import { DateTime } from 'luxon';

import type { PrismaClient } from '../generated/prisma/client';
import { uk } from '../i18n/uk';

export const DEFAULT_REPORT_DAYS = 14;
export const STATS_DAYS = 7;

const DAY_MS = 86_400_000;

export interface MetricsWindow {
  until: Date;
  days: number;
}

export interface TokenUsage {
  purpose: string;
  calls: number;
  input: number;
  output: number;
  cacheRead: number;
}

export interface Metrics {
  since: Date;
  until: Date;
  days: number;
  /** Показані пропозиції (є `bot_message_id`) за `created_at`. */
  suggestions: { shown: number; moved: number; dismissed: number; expired: number };
  /**
   * Повідомлення, які бот написав сам, без команди: показані пропозиції перенесення
   * і пропозиції автонагадувань (час – повідомлення-джерело).
   */
  unprompted: { suggestions: number; autoReminders: number; total: number };
  /**
   * Автонагадування (T19) за часом повідомлення-джерела: запропоновані (і окремим повідомленням,
   * і кнопкою в пропозиції перенесення), підтверджені (`scheduled`, `sent`, `done`) і скасовані.
   */
  autoReminders: { proposed: number; confirmed: number; cancelled: number };
  /** Нагадування з `due_at` у вікні: доставлені (`sent` + `done`) і з них `done`. */
  reminders: { delivered: number; done: number };
  tokens: TokenUsage[];
}

type MetricsDb = Pick<PrismaClient, 'moveSuggestion' | 'reminder' | 'llmCall' | '$queryRaw'>;

/** Метрики з БД без тексту повідомлень – лише лічильники. */
export async function collectMetrics(db: MetricsDb, window: MetricsWindow): Promise<Metrics> {
  const until = window.until;
  const since = new Date(until.getTime() - window.days * DAY_MS);
  const inWindow = { gte: since, lt: until };

  const byStatus = await db.moveSuggestion.groupBy({
    by: ['status'],
    where: { createdAt: inWindow, botMessageId: { not: null } },
    _count: { _all: true },
  });
  const count = (status: string) => byStatus.find((row) => row.status === status)?._count._all ?? 0;
  const shown = byStatus.reduce((sum, row) => sum + row._count._all, 0);

  const auto = await db.$queryRaw<{ count: bigint }[]>`
    SELECT count(*) AS count
    FROM reminders r
    JOIN messages m ON m.chat_id = r.chat_id AND m.message_id = r.source_message_id
    WHERE r.origin = 'auto' AND r.bot_message_id IS NOT NULL
      AND m.sent_at >= ${since} AND m.sent_at < ${until}`;
  const autoReminders = Number(auto[0]?.count ?? 0);

  const autoByStatus = await db.$queryRaw<{ status: string; count: bigint }[]>`
    SELECT r.status::text AS status, count(*) AS count
    FROM reminders r
    JOIN messages m ON m.chat_id = r.chat_id AND m.message_id = r.source_message_id
    WHERE r.origin = 'auto' AND m.sent_at >= ${since} AND m.sent_at < ${until}
    GROUP BY r.status`;
  const autoCount = (statuses: readonly string[]) =>
    autoByStatus
      .filter((row) => statuses.includes(row.status))
      .reduce((sum, row) => sum + Number(row.count), 0);

  const delivered = await db.reminder.groupBy({
    by: ['status'],
    where: { dueAt: inWindow, status: { in: ['sent', 'done'] } },
    _count: { _all: true },
  });
  const done = delivered.find((row) => row.status === 'done')?._count._all ?? 0;

  const tokens = await db.llmCall.groupBy({
    by: ['purpose'],
    where: { createdAt: inWindow },
    _count: { _all: true },
    _sum: { inputTokens: true, outputTokens: true, cacheReadTokens: true },
    orderBy: { purpose: 'asc' },
  });

  return {
    since,
    until,
    days: window.days,
    suggestions: {
      shown,
      moved: count('moved'),
      dismissed: count('dismissed'),
      expired: count('expired'),
    },
    unprompted: { suggestions: shown, autoReminders, total: shown + autoReminders },
    autoReminders: {
      proposed: autoByStatus.reduce((sum, row) => sum + Number(row.count), 0),
      confirmed: autoCount(['scheduled', 'sent', 'done']),
      cancelled: autoCount(['cancelled']),
    },
    reminders: {
      delivered: delivered.reduce((sum, row) => sum + row._count._all, 0),
      done,
    },
    tokens: tokens.map((row) => ({
      purpose: row.purpose,
      calls: row._count._all,
      input: row._sum.inputTokens ?? 0,
      output: row._sum.outputTokens ?? 0,
      cacheRead: row._sum.cacheReadTokens ?? 0,
    })),
  };
}

/** Текстова таблиця для stdout і /stats. */
export function formatMetrics(metrics: Metrics): string {
  const { suggestions, unprompted, reminders } = metrics;
  const lines = [
    uk.metrics.header(metrics.days, formatDate(metrics.since), formatDate(metrics.until)),
    '',
    uk.metrics.suggestionsShown(suggestions.shown),
    ...table(
      (['moved', 'dismissed', 'expired'] as const).map((status) => [
        status,
        String(suggestions[status]),
        share(suggestions[status], suggestions.shown),
      ]),
    ),
    '',
    uk.metrics.unprompted(
      formatDecimal(unprompted.total / metrics.days),
      unprompted.suggestions,
      unprompted.autoReminders,
    ),
    uk.metrics.autoReminders(
      metrics.autoReminders.proposed,
      metrics.autoReminders.confirmed,
      metrics.autoReminders.cancelled,
    ),
    uk.metrics.remindersDone(
      reminders.done,
      reminders.delivered,
      share(reminders.done, reminders.delivered),
    ),
    '',
  ];
  if (metrics.tokens.length === 0) {
    lines.push(uk.metrics.noTokens);
  } else {
    lines.push(
      uk.metrics.tokensHeader,
      ...table([
        [...uk.metrics.tokensColumns],
        ...metrics.tokens.map((row) => [
          row.purpose,
          String(row.calls),
          String(row.input),
          String(row.output),
          String(row.cacheRead),
        ]),
      ]),
    );
  }
  return lines.join('\n');
}

/** `--days N` або `--days=N`; без аргументу – 14. */
export function parseDaysArg(argv: readonly string[]): number {
  let raw: string | undefined;
  argv.forEach((arg, index) => {
    if (arg === '--days') {
      raw = argv[index + 1];
    } else if (arg.startsWith('--days=')) {
      raw = arg.slice('--days='.length);
    }
  });
  if (raw === undefined) {
    return DEFAULT_REPORT_DAYS;
  }
  const days = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(days) || days < 1) {
    throw new Error(`--days: очікується ціле число днів ≥ 1, отримано «${raw}»`);
  }
  return days;
}

function share(part: number, total: number): string {
  return total === 0 ? '–' : `${Math.round((part / total) * 100)}%`;
}

function formatDecimal(value: number): string {
  return value.toFixed(1).replace('.', ',');
}

function formatDate(date: Date): string {
  return DateTime.fromJSDate(date, { zone: 'utc' }).toFormat('dd.LL.yyyy');
}

/** Перша колонка – вліво, решта – вправо. */
function table(rows: readonly string[][]): string[] {
  const widths: number[] = [];
  for (const row of rows) {
    row.forEach((cell, index) => {
      widths[index] = Math.max(widths[index] ?? 0, cell.length);
    });
  }
  return rows.map((row) =>
    row
      .map((cell, index) =>
        index === 0 ? cell.padEnd(widths[index] ?? 0) : cell.padStart(widths[index] ?? 0),
      )
      .join('  ')
      .trimEnd(),
  );
}
