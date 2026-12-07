import { Module } from '@nestjs/common';

import { LlmModule } from '../llm/llm.module';
import { COMMITMENT_HANDLER, CONSENT_HANDLER } from '../classifier/commitment';
import { AutoRemindersService } from './auto-reminders.service';
import { CHAT_USERS_REPOSITORY } from './chat-users.repository';
import { ConsentService } from './consent.service';
import { PgBossReminderJobs, REMINDER_JOBS } from './jobs';
import { ReminderParser } from './parser';
import { PrismaChatUsersRepository } from './prisma-chat-users.repository';
import { RemindersService } from './reminders.service';
import { SeriesService } from './series.service';
import { TelegramChatUsers } from './telegram-chat-users';

// Парсер часу – T10; нагадування з команд і черга pg-boss – T11; переходи доставки – T12
// (Telegram-частина доставки – commands/reminder-delivery.ts); автодетект обіцянок – T13;
// згода другої людини на синк чи обіцянку – T19.2 (ConsentService); повторювані – T25 (SeriesService).
@Module({
  imports: [LlmModule],
  providers: [
    ReminderParser,
    RemindersService,
    SeriesService,
    PgBossReminderJobs,
    { provide: REMINDER_JOBS, useExisting: PgBossReminderJobs },
    PrismaChatUsersRepository,
    TelegramChatUsers,
    // T28: учасники з БД, а для відомих, але ще не учасників – перевірка через getChatMember.
    { provide: CHAT_USERS_REPOSITORY, useExisting: TelegramChatUsers },
    AutoRemindersService,
    { provide: COMMITMENT_HANDLER, useExisting: AutoRemindersService },
    ConsentService,
    { provide: CONSENT_HANDLER, useExisting: ConsentService },
  ],
  // PgBossReminderJobs – спільний екземпляр pg-boss: на ньому ж черга suggestion.expire (T06).
  exports: [
    ReminderParser,
    RemindersService,
    SeriesService,
    REMINDER_JOBS,
    PgBossReminderJobs,
    AutoRemindersService,
    COMMITMENT_HANDLER,
    ConsentService,
    CONSENT_HANDLER,
  ],
})
export class RemindersModule {}
