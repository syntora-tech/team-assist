import { Inject, Injectable } from '@nestjs/common';
import type { Bot } from 'grammy';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';

import type { Env } from '../config/env';
import { ENV } from '../config/env.module';
import { TELEGRAM_BOT } from '../telegram/bot.tokens';
import { errorCode } from '../telegram/errors';

/** Не частіше ніж раз на 15 хвилин на тип алерту. */
export const ALERT_THROTTLE_MS = 15 * 60_000;

/** Критичні алерти в приват кожному з ADMIN_TG_IDS. */
@Injectable()
export class AlertsService {
  /** Годинник; тести його підміняють. */
  now: () => number = () => Date.now();

  private readonly sentAt = new Map<string, number>();

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(TELEGRAM_BOT) private readonly bot: Pick<Bot, 'api'>,
    @InjectPinoLogger(AlertsService.name) private readonly logger: PinoLogger,
  ) {}

  /** type – ключ throttle, напр. `save_only:<chatId>`. text – з src/i18n/uk.ts. */
  async send(type: string, text: string): Promise<void> {
    const now = this.now();
    const last = this.sentAt.get(type);
    if (last !== undefined && now - last < ALERT_THROTTLE_MS) {
      return;
    }
    this.sentAt.set(type, now);
    for (const adminId of this.env.ADMIN_TG_IDS) {
      try {
        await this.bot.api.sendMessage(adminId, text);
      } catch (error) {
        this.logger.warn({ adminId, type, code: errorCode(error) }, 'alert not delivered');
      }
    }
  }
}
