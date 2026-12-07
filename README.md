# TeamAssist

> A Telegram assistant for internal team communication. It keeps messages in the right forum topic, turns promises and "let's sync at 3" into reminders, and sends a morning digest and a weekly summary – so decisions don't get lost in the group chat.

[![CI](https://github.com/syntora-tech/team-assist/actions/workflows/ci.yml/badge.svg)](https://github.com/syntora-tech/team-assist/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Built and used in production by [SyntoraTech](https://www.syntora.tech/). Bot texts are in Ukrainian; messages in Ukrainian, Russian and English are understood.

## The problem

Small companies run on one Telegram group with topics: sales, hiring, marketing, plans. In practice half the messages land in General, promises like "I'll send the proposal by tomorrow" scroll away, and nobody remembers what was agreed last week. Generic bots either see everything (including client topics they should not) or need rigid commands nobody uses.

## Why this case

Most "AI in the company" projects stop at a chatbot that answers questions. The harder and more useful part is an assistant that sits inside the team's real channel, acts on its own only when it is confident, never acts without a human tap, and keeps private topics away from the model. TeamAssist has run in our own team chat every day since it was built, and the guardrails below come from that use, not from a demo.

## What client problem this proves

You want to put an LLM into an internal business workflow – support, sales, operations – and need it to be safe and cheap: a hard allowlist for data the model may see, a single audited gateway to the LLM with a token budget, structured tool output validated before anything happens, and a human confirmation step for every action. This repo shows that pattern end to end, with tests that do not depend on a live model.

## What it does

- **Keeps topics clean.** An LLM classifier notices when a message belongs to another topic and offers a one-tap **Move to …** button to the author or an admin. Nothing moves without a tap. `/move` for manual moves.
- **Catches commitments.** "I'll send the contract by 18:00" or "@olena, sync at 15?" becomes a reminder suggestion; for a sync, both people agree with "ok" or 👍 before it is set.
- **Reminders in plain language.** `/remind @olena 05.12 15:00 pay the invoice`, "remind me tomorrow at 10 …", recurring reminders, snooze, `/todo`, personal time zones with `/tz`.
- **Digest and summary.** A morning digest of the day's reminders and a weekly summary posted to the plans topic.
- **Privacy by allowlist.** The bot only sees topics listed in its config. Updates from any other topic (for example client project topics) are dropped before they reach the database, the LLM or the logs – and there is a test that enforces it.

## Example

A message posted in General:

> Написали з агенції Northbound, хочуть двох сеньйорів на React, рейт до 45 $/год

Classifier tool output (validated with zod before anything happens):

```json
{ "topic_key": "sales", "confidence": 0.91, "reason": "new lead and rate", "commitment": null }
```

What the group sees, as a reply to the message: `↪️ Схоже, це в Продажі` with the buttons **Перенести в Продажі** · **Інший топік ▾** · **Залишити**. Nothing moves until the author or an admin taps.

A promise in chat – "Завтра о 10 напишу QA Harbour щодо тестувальників" – becomes a proposal `⏰ Нагадати @olena 08.12 10:00: написати QA Harbour?` with **Так / Ні** buttons.

## Architecture

```mermaid
flowchart LR
  TG[Telegram<br/>long polling] --> GATE[Chat + topic<br/>allowlist]
  GATE --> INGEST[Ingest<br/>Postgres]
  INGEST --> PRE[Pre-filter in code]
  PRE --> LLM[LlmService<br/>Claude, tool calls,<br/>daily token budget]
  LLM --> SUG[Move suggestions]
  LLM --> REM[Reminders and<br/>commitments]
  REM --> JOBS[pg-boss jobs<br/>delivery, digest,<br/>summary, retention]
```

- **NestJS + TypeScript**, Prisma on **PostgreSQL**, background jobs in Postgres – one container plus a database.
- **One gateway to the LLM.** Only `LlmService` calls the model: tool-call validation, retries, a daily token budget and a call log with costs. A cheap model classifies; a smarter one parses harder requests.
- **Only one place deletes messages** (`MoveService`), and only in configured topics.
- **Cheap by design.** A code pre-filter skips bot messages, commands, replies, short texts, paused chats and recent suggestions before any LLM call; prompts use caching.
- **Tested.** 1,000+ Vitest unit and integration tests against a real Postgres, with a fake Telegram API and a mocked LLM; no test touches real Telegram or Anthropic.

More detail: [docs/architecture.md](docs/architecture.md).

## Quick start (local)

Requirements: Node.js 22 (`.nvmrc`), pnpm via corepack (`corepack enable`), Docker.

```bash
pnpm install                                   # also generates the Prisma client
docker compose up -d postgres                  # Postgres 16 on localhost:5432
cp .env.example .env                           # bot token, Anthropic key, ALLOWED_CHAT_IDS
cp config/topics.example.yaml config/topics.yaml   # your topics, chat_id and thread_id
pnpm db:deploy                                 # apply migrations
pnpm dev                                       # watch mode on port 3000
curl localhost:3000/health                     # {"status":"ok","db":"up",...}
```

In the group, make the bot an admin with "Delete messages" (needed to move messages), and enable topics.

## Self-hosting

```bash
cp .env.example .env            # plus POSTGRES_PASSWORD
cp config/topics.example.yaml config/topics.yaml
docker compose -f docker-compose.prod.yml up -d --build
```

The stack is `postgres` → `migrate` → `bot`; `config/topics.yaml` is mounted read-only into the bot. The image builds for `linux/amd64` and `linux/arm64` (runs fine on a Raspberry Pi 5). The bot uses long polling, so run exactly one instance per token.

## Configuration

**Topics** – `config/topics.yaml` (path via `TOPICS_CONFIG_PATH`): topic keys, names, descriptions the classifier reads, and the `thread_id` of each topic per chat. The file is validated at startup; an invalid file stops the bot. See [config/topics.example.yaml](config/topics.example.yaml).

**Environment** – schema and defaults in [src/config/env.ts](src/config/env.ts), example in [.env.example](.env.example).

| Variable                             | Required             | Default              |
| ------------------------------------ | -------------------- | -------------------- |
| `TELEGRAM_BOT_TOKEN`                 | yes                  | –                    |
| `ANTHROPIC_API_KEY`                  | yes                  | –                    |
| `DATABASE_URL`                       | yes                  | –                    |
| `ALLOWED_CHAT_IDS`                   | yes, comma-separated | –                    |
| `ADMIN_TG_IDS`                       | no, comma-separated  | empty                |
| `BOT_NAME`                           | no                   | `TeamAssist`         |
| `ORG_NAME`                           | no                   | –                    |
| `ORG_DESCRIPTION`                    | no                   | `невеликої компанії` |
| `TOPICS_CONFIG_PATH`                 | no                   | `config/topics.yaml` |
| `SUMMARY_TOPIC_KEY`                  | no                   | `plans`              |
| `MOVE_CONFIDENCE_THRESHOLD`          | no                   | `0.75`               |
| `SUGGESTION_TTL_MIN`                 | no                   | `30`                 |
| `SUGGESTION_COOLDOWN_MIN`            | no, 0–60             | `10`                 |
| `LLM_MODEL_FAST` / `LLM_MODEL_SMART` | no                   | see `env.ts`         |
| `LLM_DAILY_TOKEN_BUDGET`             | no                   | `2000000`            |
| `MESSAGE_RETENTION_DAYS`             | no                   | `180`                |
| `DIGEST_TIME`                        | no, `HH:MM`          | `09:30`              |
| `LOG_LEVEL`                          | no                   | `info`               |

## Bot commands

| Command                     | Who    | What                                                               |
| --------------------------- | ------ | ------------------------------------------------------------------ |
| `/help`                     | anyone | what the bot can do, with examples                                 |
| `/remind`, `/todo`          | anyone | create and manage reminders                                        |
| `/move`                     | anyone | reply to a message to move it to another topic                     |
| `/tz <IANA>`                | anyone | personal time zone, e.g. `/tz Europe/Lisbon`                       |
| `/topics`                   | admins | configured topics, their `thread_id` and whether the bot sees them |
| `/bot pause`, `/bot resume` | admins | stop or resume classification and commitment detection             |

## Development

| Command                         | What                                                      |
| ------------------------------- | --------------------------------------------------------- |
| `pnpm test`                     | Vitest; integration tests need Postgres at `DATABASE_URL` |
| `pnpm lint` / `pnpm typecheck`  | ESLint + Prettier, `tsc --noEmit`                         |
| `pnpm db:migrate`               | new Prisma migration after a schema change                |
| `pnpm eval:classifier [json]`   | run the real model on the golden set, print accuracy      |
| `pnpm report:metrics --days 14` | suggestions, reminders and token usage from the database  |

Without Docker, `bash scripts/local-db.sh` starts a locally installed Postgres 16 and creates the role and database.

## Known limitations

- **Telegram only, forum groups only.** Topic routing needs a supergroup with topics; there is no Slack or Teams adapter.
- **Bot texts are Ukrainian.** All strings live in `src/i18n/uk.ts`; another language means a new strings file, there is no runtime language switch yet.
- **Message text goes to the Claude API** for non-excluded topics. Use `llm_excluded` for topics that must not leave your infrastructure; there is no self-hosted model option.
- **48-hour delete window.** The Bot API cannot delete messages older than 48 hours, so older messages are forwarded but the original stays.
- **One instance per bot token.** Long polling does not scale horizontally; it is sized for a team chat, not for thousands of groups.
- **Classifier quality depends on your topic descriptions.** Measure it on your own messages with `pnpm eval:classifier` before raising the confidence threshold.

## Need something like this?

TeamAssist is a reference project by [SyntoraTech](https://www.syntora.tech/). We build AI assistants, internal tools, Web3 and fintech products for teams and agencies. [Get in touch](https://www.syntora.tech/) · [Clutch](https://clutch.co/profile/syntoratech) · [LinkedIn](https://www.linkedin.com/company/syntora-tech)

## License

[MIT](LICENSE)
