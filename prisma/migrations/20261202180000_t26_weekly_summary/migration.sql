-- T26: тижневий підсумок у «Плани й звіти».
-- Вимикач /bot summary off|on і позначка тижня, за який підсумок уже оброблено (рестарт не дублює).
ALTER TABLE "chats" ADD COLUMN "summary_enabled" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN "summary_week" TIMESTAMPTZ;

-- Коли нагадування створено: підсумок бере нагадування з понеділка 00:00 у зоні чату.
ALTER TABLE "reminders" ADD COLUMN "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- Наявні нагадування: час повідомлення-джерела, бо нагадування створюється одразу після нього.
-- Без джерела в журналі лишається час міграції.
UPDATE "reminders" AS r SET "created_at" = m."sent_at"
FROM "messages" AS m
WHERE m."chat_id" = r."chat_id" AND m."message_id" = r."source_message_id";

CREATE INDEX "reminders_chat_id_created_at_idx" ON "reminders"("chat_id", "created_at");
