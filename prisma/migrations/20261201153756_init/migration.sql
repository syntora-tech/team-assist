-- CreateEnum
CREATE TYPE "move_suggestion_status" AS ENUM ('skipped', 'pending', 'moving', 'moved', 'dismissed', 'expired', 'failed');

-- CreateEnum
CREATE TYPE "reminder_status" AS ENUM ('proposed', 'scheduled', 'sent', 'done', 'cancelled');

-- CreateEnum
CREATE TYPE "reminder_origin" AS ENUM ('command', 'auto');

-- CreateEnum
CREATE TYPE "message_source" AS ENUM ('live', 'import');

-- CreateEnum
CREATE TYPE "llm_purpose" AS ENUM ('classify', 'parse_reminder', 'ask', 'draft');

-- CreateTable
CREATE TABLE "chats" (
    "id" BIGINT NOT NULL,
    "title" TEXT,
    "is_allowed" BOOLEAN NOT NULL DEFAULT true,
    "paused" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "chats_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "topics" (
    "id" SERIAL NOT NULL,
    "chat_id" BIGINT NOT NULL,
    "thread_id" BIGINT,
    "key" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "llm_excluded" BOOLEAN NOT NULL DEFAULT false,
    "is_general" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "topics_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "users" (
    "tg_id" BIGINT NOT NULL,
    "username" TEXT,
    "display_name" TEXT,
    "timezone" TEXT,
    "is_admin" BOOLEAN NOT NULL DEFAULT false,
    "admin_checked_at" TIMESTAMPTZ,

    CONSTRAINT "users_pkey" PRIMARY KEY ("tg_id")
);

-- CreateTable
CREATE TABLE "messages" (
    "chat_id" BIGINT NOT NULL,
    "message_id" BIGINT NOT NULL,
    "thread_id" BIGINT,
    "from_id" BIGINT,
    "sent_at" TIMESTAMPTZ NOT NULL,
    "text" TEXT,
    "reply_to_message_id" BIGINT,
    "media_group_id" TEXT,
    "has_media" BOOLEAN NOT NULL DEFAULT false,
    "source" "message_source" NOT NULL DEFAULT 'live',
    "deleted_at" TIMESTAMPTZ,

    CONSTRAINT "messages_pkey" PRIMARY KEY ("chat_id","message_id")
);

-- CreateTable
CREATE TABLE "move_suggestions" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "chat_id" BIGINT NOT NULL,
    "source_thread_id" BIGINT,
    "message_ids" BIGINT[],
    "author_id" BIGINT NOT NULL,
    "predicted_topic_id" INTEGER,
    "confidence" DOUBLE PRECISION,
    "reason" TEXT,
    "bot_message_id" BIGINT,
    "status" "move_suggestion_status" NOT NULL,
    "acted_by" BIGINT,
    "target_topic_id" INTEGER,
    "error" TEXT,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ,

    CONSTRAINT "move_suggestions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "reminders" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "chat_id" BIGINT NOT NULL,
    "thread_id" BIGINT,
    "source_message_id" BIGINT,
    "creator_id" BIGINT NOT NULL,
    "assignee_id" BIGINT,
    "text" TEXT NOT NULL,
    "due_at" TIMESTAMPTZ NOT NULL,
    "status" "reminder_status" NOT NULL,
    "origin" "reminder_origin" NOT NULL,
    "job_id" TEXT,
    "bot_message_id" BIGINT,
    "repeat_sent" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "reminders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "llm_calls" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "purpose" "llm_purpose" NOT NULL,
    "model" TEXT NOT NULL,
    "input_tokens" INTEGER NOT NULL DEFAULT 0,
    "output_tokens" INTEGER NOT NULL DEFAULT 0,
    "cache_read_tokens" INTEGER NOT NULL DEFAULT 0,
    "latency_ms" INTEGER NOT NULL,
    "error" TEXT,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "llm_calls_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "topics_chat_id_key_key" ON "topics"("chat_id", "key");

-- CreateIndex
CREATE UNIQUE INDEX "topics_chat_id_thread_id_key" ON "topics"("chat_id", "thread_id");

-- CreateIndex
CREATE INDEX "messages_chat_id_thread_id_sent_at_idx" ON "messages"("chat_id", "thread_id", "sent_at");

-- CreateIndex
CREATE INDEX "messages_chat_id_reply_to_message_id_idx" ON "messages"("chat_id", "reply_to_message_id");

-- CreateIndex
CREATE INDEX "move_suggestions_status_expires_at_idx" ON "move_suggestions"("status", "expires_at");

-- CreateIndex
CREATE INDEX "reminders_status_due_at_idx" ON "reminders"("status", "due_at");

-- AddForeignKey
ALTER TABLE "topics" ADD CONSTRAINT "topics_chat_id_fkey" FOREIGN KEY ("chat_id") REFERENCES "chats"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "messages" ADD CONSTRAINT "messages_chat_id_fkey" FOREIGN KEY ("chat_id") REFERENCES "chats"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "move_suggestions" ADD CONSTRAINT "move_suggestions_chat_id_fkey" FOREIGN KEY ("chat_id") REFERENCES "chats"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "move_suggestions" ADD CONSTRAINT "move_suggestions_predicted_topic_id_fkey" FOREIGN KEY ("predicted_topic_id") REFERENCES "topics"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "move_suggestions" ADD CONSTRAINT "move_suggestions_target_topic_id_fkey" FOREIGN KEY ("target_topic_id") REFERENCES "topics"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reminders" ADD CONSTRAINT "reminders_chat_id_fkey" FOREIGN KEY ("chat_id") REFERENCES "chats"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
