import { Module } from '@nestjs/common';

import { TopicsModule } from '../config/topics.module';
import { RemindersModule } from '../reminders/reminders.module';
import { WeeklySummary } from '../summary/weekly-summary.service';
import { MaintenanceJobs } from './maintenance-jobs';
import { RetentionService } from './retention.service';

// T14: нічний retention.cleanup і щогодинна перевірка прав бота (pg-boss). Метрики для
// /stats і pnpm report:metrics – maintenance/metrics.ts. T26: тижневий підсумок щоп'ятниці.
@Module({
  imports: [RemindersModule, TopicsModule],
  providers: [RetentionService, WeeklySummary, MaintenanceJobs],
})
export class MaintenanceModule {}
