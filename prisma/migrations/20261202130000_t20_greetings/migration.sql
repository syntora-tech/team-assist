-- T20: позначка «привітано» на пару (чат, користувач).
CREATE TABLE "chat_greetings" (
    "chat_id" BIGINT NOT NULL,
    "user_id" BIGINT NOT NULL,
    "greeted_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "chat_greetings_pkey" PRIMARY KEY ("chat_id","user_id")
);

ALTER TABLE "chat_greetings" ADD CONSTRAINT "chat_greetings_chat_id_fkey" FOREIGN KEY ("chat_id") REFERENCES "chats"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Наявні учасники не вітаються: позначка всім, хто вже писав у цьому чаті.
INSERT INTO "chat_greetings" ("chat_id", "user_id")
SELECT DISTINCT "chat_id", "from_id" FROM "messages" WHERE "from_id" IS NOT NULL
ON CONFLICT DO NOTHING;
