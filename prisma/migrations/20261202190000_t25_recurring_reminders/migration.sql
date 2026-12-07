-- T25: повторювані нагадування.
CREATE TYPE "recurrence_kind" AS ENUM ('weekly', 'monthly');

CREATE TABLE "reminder_series" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "chat_id" BIGINT NOT NULL,
    "creator_id" BIGINT NOT NULL,
    "kind" "recurrence_kind" NOT NULL,
    "weekday" INTEGER,
    "month_day" INTEGER,
    "hour" INTEGER NOT NULL,
    "minute" INTEGER NOT NULL,
    "timezone" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "cancelled_at" TIMESTAMPTZ,

    CONSTRAINT "reminder_series_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "reminder_series_rule_check" CHECK (
      "hour" BETWEEN 0 AND 23 AND "minute" BETWEEN 0 AND 59 AND (
        ("kind" = 'weekly' AND "weekday" BETWEEN 1 AND 7 AND "month_day" IS NULL) OR
        ("kind" = 'monthly' AND "month_day" BETWEEN 1 AND 31 AND "weekday" IS NULL)
      )
    )
);

ALTER TABLE "reminder_series" ADD CONSTRAINT "reminder_series_chat_id_fkey"
  FOREIGN KEY ("chat_id") REFERENCES "chats"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "reminders"
  ADD COLUMN "series_id" UUID,
  ADD COLUMN "occurs_at" TIMESTAMPTZ;

ALTER TABLE "reminders" ADD CONSTRAINT "reminders_series_id_fkey"
  FOREIGN KEY ("series_id") REFERENCES "reminder_series"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Одне входження на час правила: наступне входження створюється рівно один раз, навіть після рестарту.
CREATE UNIQUE INDEX "reminders_series_id_occurs_at_key" ON "reminders"("series_id", "occurs_at");
