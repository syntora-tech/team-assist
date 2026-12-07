-- T19: зона чату, first_name учасника, окрема мета LLM для автодетекту обіцянок.
ALTER TYPE "llm_purpose" ADD VALUE 'commitment' AFTER 'parse_reminder';

ALTER TABLE "chats" ADD COLUMN "timezone" TEXT NOT NULL DEFAULT 'Europe/Kyiv';

ALTER TABLE "users" ADD COLUMN "first_name" TEXT;
-- Наявним учасникам – перше слово display_name (display_name = first_name [+ last_name]).
UPDATE "users" SET "first_name" = split_part("display_name", ' ', 1) WHERE "display_name" IS NOT NULL;
