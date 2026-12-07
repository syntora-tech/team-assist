-- T29: у групах, де бот уже працював до вступу T20.1 (є повідомлення,
-- а intro_sent_at порожнє), один раз позначаємо вступ. Тоді після оновлення туди прийде
-- оголошення «Що нового», а не повний вступ. Як і Introducer: тим, хто вже писав, – позначка
-- «привітано», щоб тихе привітання T20 дісталося лише новим учасникам.
INSERT INTO "chat_greetings" ("chat_id", "user_id")
SELECT DISTINCT m."chat_id", m."from_id" FROM "messages" m
JOIN "chats" c ON c."id" = m."chat_id"
WHERE c."intro_sent_at" IS NULL AND m."from_id" IS NOT NULL
ON CONFLICT DO NOTHING;

UPDATE "chats" SET "intro_sent_at" = CURRENT_TIMESTAMP
WHERE "intro_sent_at" IS NULL
  AND EXISTS (SELECT 1 FROM "messages" m WHERE m."chat_id" = "chats"."id");
