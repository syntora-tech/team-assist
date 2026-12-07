import { Module } from '@nestjs/common';

import { IngestService } from './ingest.service';

// Збереження повідомлень і подій топіків. Викликає BotModule після allowlist.
@Module({
  providers: [IngestService],
  exports: [IngestService],
})
export class IngestModule {}
