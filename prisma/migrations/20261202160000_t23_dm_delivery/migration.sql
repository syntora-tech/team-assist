-- T23: нагадування в особисті.
CREATE TYPE "delivery_channel" AS ENUM ('topic', 'dm');

ALTER TABLE "users"
  ADD COLUMN "delivery" "delivery_channel" NOT NULL DEFAULT 'topic',
  ADD COLUMN "dm_started_at" TIMESTAMPTZ,
  ADD COLUMN "dm_hint_shown_at" TIMESTAMPTZ;

ALTER TABLE "reminders" ADD COLUMN "delivery_chat_id" BIGINT;
