import { Injectable } from '@nestjs/common';
import type { Transformer } from 'grammy';

/** Скільки polling може мовчати, перш ніж /health віддасть 503. */
export const POLLING_SILENCE_LIMIT_MS = 2 * 60_000;

export type PollingState = 'not_started' | 'ok' | 'stale';

export interface PollingStatus {
  state: PollingState;
  lastPollAt: Date | null;
  healthy: boolean;
}

/** Час останнього успішного getUpdates для /health. */
@Injectable()
export class PollingMonitor {
  /** Годинник; тести його підміняють. */
  now: () => number = () => Date.now();

  private readonly startedAt = Date.now();
  private lastPollAt: number | null = null;

  /** Transformer Bot API: відмічає кожен успішний getUpdates. */
  readonly transformer: Transformer = async (prev, method, payload, signal) => {
    const response = await prev(method, payload, signal);
    if (method === 'getUpdates' && response.ok) {
      this.lastPollAt = Date.now();
    }
    return response;
  };

  status(): PollingStatus {
    const now = this.now();
    if (this.lastPollAt === null) {
      const healthy = now - this.startedAt <= POLLING_SILENCE_LIMIT_MS;
      return { state: healthy ? 'not_started' : 'stale', lastPollAt: null, healthy };
    }
    const healthy = now - this.lastPollAt <= POLLING_SILENCE_LIMIT_MS;
    return { state: healthy ? 'ok' : 'stale', lastPollAt: new Date(this.lastPollAt), healthy };
  }
}
