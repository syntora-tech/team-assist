import { Injectable } from '@nestjs/common';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';

export const SUGGESTION_CREATED = 'suggestion.created';

/** Нова пропозиція зі статусом `pending`: T06 показує її з кнопками. */
export interface SuggestionCreatedEvent {
  suggestionId: string;
  chatId: number;
  /** Топік, де лежить повідомлення; null – General. */
  threadId: number | null;
  messageIds: readonly number[];
  topicKey: string;
  topicName: string;
  confidence: number;
  /**
   * Нагадування `proposed` з обіцянки в цьому ж повідомленні (T13) або null. Тоді T06 додає
   * в клавіатуру `remindButton(reminderId)` замість окремого повідомлення.
   */
  reminderId: string | null;
}

export type SuggestionListener = (event: SuggestionCreatedEvent) => void | Promise<void>;

/**
 * Подія `suggestion.created` у межах процесу. Помилка слухача не ламає класифікатор
 * і інших слухачів: лише рядок у лозі без тексту.
 */
@Injectable()
export class SuggestionEvents {
  private readonly listeners = new Set<SuggestionListener>();

  constructor(@InjectPinoLogger(SuggestionEvents.name) private readonly logger: PinoLogger) {}

  /** Повертає функцію відписки. */
  onCreated(listener: SuggestionListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async emitCreated(event: SuggestionCreatedEvent): Promise<void> {
    for (const listener of this.listeners) {
      try {
        await listener(event);
      } catch (error) {
        this.logger.error(
          {
            event: SUGGESTION_CREATED,
            suggestionId: event.suggestionId,
            code: error instanceof Error ? error.name : 'unknown',
          },
          'suggestion listener failed',
        );
      }
    }
  }
}
