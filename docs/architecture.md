# TeamAssist – architecture

TeamAssist is one NestJS process and one Postgres database. It talks to the outside world only through the Telegram Bot API (long polling) and the Claude API.

## System overview

```mermaid
flowchart LR
  TG[Telegram Bot API]
  CL[Claude API]
  subgraph APP[TeamAssist container · NestJS]
    BOT[telegram<br/>grammY, middlewares] --> ING[ingest]
    ING --> CLS[classifier]
    CLS --> LLM[LlmService]
    CLS --> SUG[move / SuggestionService]
    SUG --> MOV[move / MoveService]
    BOT --> CMD[commands]
    CMD --> MOV
    CMD --> REM[reminders]
    REM --> LLM
  end
  DB[(Postgres 16<br/>+ pg-boss)]
  TG <--> BOT
  MOV --> TG
  REM --> TG
  LLM --> CL
  ING --> DB
  SUG --> DB
  MOV --> DB
  REM --> DB
```

Two boundaries are enforced in code review and tests: `MoveService` is the only module that deletes messages, and `LlmService` is the only module that calls the Claude API.

| Layer     | Choice                                              | Why                                                    |
| --------- | --------------------------------------------------- | ------------------------------------------------------ |
| Runtime   | TypeScript, Node.js 22 LTS, NestJS                  | modules and DI, services are easy to test in isolation |
| Telegram  | grammY + auto-retry + throttler                     | typed Bot API with forum topics, retries, rate limits  |
| Database  | Postgres 16 + Prisma                                | migrations and types from one schema                   |
| Jobs      | pg-boss                                             | delayed jobs on the same Postgres, no Redis            |
| LLM       | `@anthropic-ai/sdk`                                 | forced tool calls and prompt caching                   |
| Validation| zod                                                 | env, topics config, LLM tool output                    |
| Tests     | Vitest                                              | unit + integration against a real Postgres             |

## Topic allowlist

Telegram has no API to list forum topics, so topics come from `config/topics.yaml` and are synced into the `topics` table on start. The file is an allowlist: the first middleware after the chat allowlist drops updates from any other topic before ingest. Nothing from such a topic is stored (not even its name), sent to the LLM or logged, apart from a counter; commands do not work there; `forum_topic_created` for an unknown topic does not change the config. Telegram cannot hide a topic from a bot member, so this guarantee is backed by a dedicated test.

## Move flow

The bot forwards first and deletes only after a successful forward, so a failure never leaves the group without the message.

```mermaid
sequenceDiagram
  participant U as Member
  participant TG as Telegram
  participant B as TeamAssist
  participant DB as Postgres
  participant C as Claude API
  Note over U,C: Phase 1 – suggestion
  U->>TG: message in General
  TG->>B: update (long polling)
  B->>DB: store message
  B->>C: classify_message (fast model)
  C-->>B: topic_key, confidence
  B->>DB: move_suggestions = pending
  B->>TG: reply with "Move to …" buttons
  Note over U,C: Phase 2 – move
  U->>TG: tap mv:<id>:<key>
  TG->>B: callback_query
  B->>DB: pending → moving (atomic)
  B->>TG: forwardMessages to target topic
  B->>TG: deleteMessages (original + buttons)
  B->>DB: moved
```

On a tap the bot checks that the user is the author or an admin, flips `pending → moving` with a single `UPDATE … WHERE status = 'pending' RETURNING` (a double tap cannot move twice), forwards, and then deletes. Messages older than 47 hours are only forwarded, because the Bot API cannot delete them after 48 hours. Albums are buffered for 1.5 s and moved together.

### Callback data

Callback data is limited to 64 bytes. `<id>` is the first 8 characters of the suggestion uuid (unique within a chat); the bot never trusts anything else from the callback and re-reads the suggestion from the database.

| Button            | callback_data   | Action                                          |
| ----------------- | --------------- | ----------------------------------------------- |
| Move to Sales     | `mv:<id>:sales` | move to the suggested topic                     |
| Other topic ▾     | `mvm:<id>`      | show the list of configured topics              |
| A topic from list | `mv:<id>:<key>` | same as the first button                        |
| Keep              | `mvx:<id>`      | `dismissed`, kept as a negative example         |

## Classifier

1. **Pre-filter in code**, no LLM: skip bots, service messages, commands, edits, replies, texts shorter than 40 characters without media, `llm_excluded` topics, authors who got a suggestion in the last 10 minutes, and paused chats.
2. **One fast-model call** with a forced tool call. Input: topic descriptions, the current topic, the text, 5 previous messages of the topic and up to 10 recent "Keep" examples as negatives. Output: `topic_key`, `confidence`, `reason` and an optional commitment.
3. **Decision:** a suggestion appears only when the topic differs from the current one, is not General, and confidence ≥ `MOVE_CONFIDENCE_THRESHOLD` (0.75). Low-confidence results are stored as `skipped` for analysis.

## Reminders

Reminders live in Postgres and are delivered by pg-boss jobs, so they survive restarts. Free-form time ("Fri 10:00", "tomorrow morning", "in 2 hours") is parsed by a fast-model tool call in the author's time zone and shown in the assignee's; `05.12 10:00` is also parsed by a code fallback when the LLM is unavailable.

| Status                 | Meaning                                         |
| ---------------------- | ----------------------------------------------- |
| `proposed`             | auto-detected, waiting for [Yes]                |
| `awaiting`             | a sync proposed to another person, waiting for their agreement |
| `scheduled`            | a pg-boss job at `due_at`                       |
| `sent`                 | posted with [Done] / [+1 h] / [Tomorrow 10:00]  |
| `done` / `cancelled`   | final                                           |

## Data model

Postgres 16 with Prisma migrations. All timestamps are `timestamptz` in UTC; Telegram ids are `bigint`.

| Table              | Purpose                                                         |
| ------------------ | --------------------------------------------------------------- |
| `chats`            | chat allowlist, pause flag, default time zone                   |
| `topics`           | topic allowlist synced from `config/topics.yaml`                |
| `users`            | time zones, admin cache (10 min)                                |
| `messages`         | message log for context; text is purged after `MESSAGE_RETENTION_DAYS` |
| `move_suggestions` | state of every suggestion                                       |
| `reminders`        | reminders and commitments                                       |
| `llm_calls`        | model, tokens, cache hits, latency, errors – never message text |

## Claude API

`LlmService` picks the model by purpose (`LLM_MODEL_FAST` for classification and time parsing, `LLM_MODEL_SMART` for harder requests), forces a tool call and validates the output with zod. Invalid output means the bot does nothing and logs the error; there are no retries for invalid output. Network errors, 429 and 5xx get up to 2 retries with backoff and a 20 s timeout. The system prompt is marked with `cache_control`. When `LLM_DAILY_TOKEN_BUDGET` is spent, classification pauses until 00:00 UTC and admins get one notice.

## Security and privacy

- The bot needs admin rights with "Delete messages" only, and privacy mode disabled in BotFather. Disable "Allow groups" after adding it to your group.
- `ALLOWED_CHAT_IDS`: the bot ignores and leaves any other chat; private messages get a short "I only work in my group" reply.
- Logs contain ids and lengths, never message text or tokens.
- Message text is sent to the Claude API. Mark topics whose content must not leave your infrastructure with `llm_excluded: true`: `/move` and `/remind` with an explicit date still work there.

## Operations and observability

- **Long polling, not webhooks:** no inbound port is needed, and Telegram keeps undelivered updates for 24 hours. Exactly one instance per bot token (a second one gets 409 Conflict), so deploy with "stop old, then start new".
- **Logs:** pino JSON to stdout.
- **Health:** `GET /health` on the internal port 3000 checks the database, the job queue and the last `getUpdates`; it returns 503 if polling has been silent for more than 2 minutes.
- **Alerts:** critical errors (delete failed, budget spent, admin rights lost) go to `ADMIN_TG_IDS` in private, at most once per 15 minutes per type.
- **Migrations:** `prisma migrate deploy` runs in a one-off `migrate` service before the bot starts (`docker-compose.prod.yml`).
