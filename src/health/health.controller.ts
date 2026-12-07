import { Controller, Get, ServiceUnavailableException } from '@nestjs/common';

import { PollingMonitor, type PollingState } from '../telegram/polling-monitor';
import { DbHealthService } from './db-health.service';

export interface HealthResponse {
  status: 'ok' | 'error';
  db: 'up' | 'down';
  polling: PollingState;
  /** Час останнього успішного getUpdates, ISO 8601, або null. */
  last_poll_at: string | null;
}

@Controller('health')
export class HealthController {
  constructor(
    private readonly db: DbHealthService,
    private readonly polling: PollingMonitor,
  ) {}

  @Get()
  async check(): Promise<HealthResponse> {
    const dbUp = await this.db.isUp();
    const polling = this.polling.status();
    const healthy = dbUp && polling.healthy;
    const body: HealthResponse = {
      status: healthy ? 'ok' : 'error',
      db: dbUp ? 'up' : 'down',
      polling: polling.state,
      last_poll_at: polling.lastPollAt?.toISOString() ?? null,
    };
    if (!healthy) {
      // Nest віддає об'єкт винятку як тіло відповіді 503.
      throw new ServiceUnavailableException(body);
    }
    return body;
  }
}
