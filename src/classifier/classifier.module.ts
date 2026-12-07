import { Module, type OnModuleInit } from '@nestjs/common';

import { LlmModule } from '../llm/llm.module';
import { RemindersModule } from '../reminders/reminders.module';
import { BotService } from '../telegram/bot.service';
import { CLASSIFIER_REPOSITORY } from './classifier.repository';
import { ClassifierRunner } from './classifier.runner';
import { CLASSIFIER_CLOCK, ClassifierService } from './classifier.service';
import { PrismaClassifierRepository } from './prisma-classifier.repository';
import { SuggestionEvents } from './suggestion-events';

// Префільтр і класифікатор топіків – T05. Пропозицію з кнопками показує T06 за SuggestionEvents.
// Обіцянки з тієї ж відповіді моделі передаються в автодетект T13 (COMMITMENT_HANDLER).
// Сюди доходять лише оновлення з топіків config/topics.yaml: решту відкидає TopicGate.
@Module({
  imports: [LlmModule, RemindersModule],
  providers: [
    ClassifierService,
    ClassifierRunner,
    SuggestionEvents,
    { provide: CLASSIFIER_REPOSITORY, useClass: PrismaClassifierRepository },
    { provide: CLASSIFIER_CLOCK, useValue: () => new Date() },
  ],
  exports: [SuggestionEvents, ClassifierRunner],
})
export class ClassifierModule implements OnModuleInit {
  constructor(
    private readonly bot: BotService,
    private readonly runner: ClassifierRunner,
  ) {}

  onModuleInit(): void {
    this.bot.routes.use(this.runner.middleware);
  }
}
