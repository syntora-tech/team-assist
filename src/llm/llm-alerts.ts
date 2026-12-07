import { Injectable } from '@nestjs/common';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';

export interface BudgetExceededAlert {
  budget: number;
  used: number;
  /** Коли виклики відновляться: найближча 00:00 UTC. */
  resumesAt: Date;
}

/** Куди йде алерт про вичерпаний бюджет. Доставку адмінам у Telegram підключає Telegram-шар. */
export interface LlmAlerts {
  budgetExceeded(alert: BudgetExceededAlert): Promise<void>;
}

export const LLM_ALERTS = Symbol('LLM_ALERTS');

@Injectable()
export class LogLlmAlerts implements LlmAlerts {
  constructor(@InjectPinoLogger(LogLlmAlerts.name) private readonly logger: PinoLogger) {}

  budgetExceeded(alert: BudgetExceededAlert): Promise<void> {
    this.logger.warn(
      { budget: alert.budget, used: alert.used, resumesAt: alert.resumesAt.toISOString() },
      'llm daily token budget exceeded',
    );
    return Promise.resolve();
  }
}
