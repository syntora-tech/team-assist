# Changelog

Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), versions: [SemVer](https://semver.org/).

## [0.1.0] – 2026-12-07

First public release.

### Added

- Topic suggestions: the classifier spots messages posted in the wrong forum topic and offers a one-tap "Move to …" button; `/move` for manual moves.
- Reminders in natural language (`/remind`, "remind me tomorrow at 10 …"), recurring reminders, snooze, `/todo`, per-user time zones (`/tz`).
- Commitment detection: promises and sync proposals become reminder suggestions with consent from both sides.
- Morning digest and weekly summary.
- Topic allowlist: updates from topics outside the config never reach the database, the LLM or the logs.
- Daily LLM token budget, call log, retention job, admin alerts, `/health`.
- Configurable branding (`BOT_NAME`, `ORG_NAME`, `ORG_DESCRIPTION`) and topics config path (`TOPICS_CONFIG_PATH`).

[0.1.0]: https://github.com/syntora-tech/team-assist/releases/tag/v0.1.0
