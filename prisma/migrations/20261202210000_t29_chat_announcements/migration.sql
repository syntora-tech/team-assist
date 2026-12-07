-- T29: які записи «Що нового» (uk.whatsNew) уже оголошено в чаті.
CREATE TABLE "chat_announcements" (
    "chat_id" BIGINT NOT NULL,
    "entry_id" TEXT NOT NULL,
    "announced_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "chat_announcements_pkey" PRIMARY KEY ("chat_id","entry_id")
);

ALTER TABLE "chat_announcements" ADD CONSTRAINT "chat_announcements_chat_id_fkey" FOREIGN KEY ("chat_id") REFERENCES "chats"("id") ON DELETE CASCADE ON UPDATE CASCADE;
