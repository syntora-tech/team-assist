-- T19.2: згода другої людини на синк чи обіцянку.
ALTER TYPE "reminder_status" ADD VALUE 'awaiting' AFTER 'proposed';

ALTER TABLE "reminders"
  ADD COLUMN "partner_id" BIGINT,
  ADD COLUMN "awaiting_from" BIGINT,
  ADD COLUMN "consent_message_id" BIGINT,
  ADD COLUMN "consent_asked_at" TIMESTAMPTZ;
