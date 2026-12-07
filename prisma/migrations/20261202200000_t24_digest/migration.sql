-- T24: ранковий дайджест.
ALTER TABLE "users" ADD COLUMN "digest" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "digest_sent_on" DATE;
