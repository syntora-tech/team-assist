import { Global, Module } from '@nestjs/common';

import { AdminRights } from './admin-rights.service';
import { AlertsService } from './alerts.service';

// AlertsService – алерти адмінам (T03); AdminRights – хто адмін групи (T09).
// Ретеншн, перевірка прав і метрики – maintenance/ (T14).
// Global: алерти й права потрібні боту, LlmService, командам і MoveService.
@Global()
@Module({
  providers: [AlertsService, AdminRights],
  exports: [AlertsService, AdminRights],
})
export class AdminModule {}
