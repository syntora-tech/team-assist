import { Module } from '@nestjs/common';

import { ClassifierModule } from '../classifier/classifier.module';
import { RemindersModule } from '../reminders/reminders.module';
import { MoveService } from './move.service';
import { PgBossSuggestionJobs, SUGGESTION_JOBS } from './suggestion-jobs';
import { SuggestionService } from './suggestion.service';

// SuggestionService – пропозиція з кнопками (T06). MoveService – єдине місце видалення
// повідомлень і перенесення (T07).
// Сюди доходять лише оновлення з топіків config/topics.yaml: решту відкидає TopicGate.
@Module({
  imports: [ClassifierModule, RemindersModule],
  providers: [
    MoveService,
    SuggestionService,
    PgBossSuggestionJobs,
    { provide: SUGGESTION_JOBS, useExisting: PgBossSuggestionJobs },
  ],
  exports: [MoveService, SUGGESTION_JOBS],
})
export class MoveModule {}
