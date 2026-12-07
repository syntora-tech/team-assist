-- T20.1: коли бот написав вступ у чаті (один раз на чат). Тихе привітання T20 – лише після вступу.
ALTER TABLE "chats" ADD COLUMN "intro_sent_at" TIMESTAMPTZ;
