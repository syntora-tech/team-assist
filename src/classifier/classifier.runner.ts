import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import type { MiddlewareFn } from 'grammy';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';

import { AlbumBuffer } from './album-buffer';
import { toClassifierMessage } from './classifier-message';
import { ClassifierService } from './classifier.service';
import type { ClassifierMessage } from './classifier.types';

/**
 * Запускає класифікатор у фоні, щоб LLM (до 20 с) і буфер альбомів не гальмували polling.
 * Повідомлення одного чату класифікуються по черзі: так cooldown бачить попередню пропозицію.
 */
@Injectable()
export class ClassifierRunner implements OnModuleDestroy {
  private readonly chains = new Map<number, Promise<void>>();
  private readonly albums = new AlbumBuffer((message) => {
    this.enqueue(message);
  });
  private closed = false;

  constructor(
    private readonly classifier: ClassifierService,
    @InjectPinoLogger(ClassifierRunner.name) private readonly logger: PinoLogger,
  ) {}

  /** Middleware після ingest: не чекає класифікації і завжди передає далі. */
  readonly middleware: MiddlewareFn = async (ctx, next) => {
    const message = ctx.message ?? ctx.editedMessage;
    if (message) {
      this.accept(toClassifierMessage(message, ctx.editedMessage !== undefined));
    }
    await next();
  };

  accept(message: ClassifierMessage): void {
    if (this.closed) {
      return;
    }
    // Редагування частини альбому не чекає на альбом: prefilter його однаково відкине.
    if (message.mediaGroupId !== null && !message.isEdit) {
      this.albums.add(message);
      return;
    }
    this.enqueue(message);
  }

  /** Дочекатися всіх запущених класифікацій (тести й зупинка). */
  async idle(): Promise<void> {
    while (this.chains.size > 0) {
      await Promise.all([...this.chains.values()]);
    }
  }

  async onModuleDestroy(): Promise<void> {
    this.closed = true;
    this.albums.clear();
    await this.idle();
  }

  private enqueue(message: ClassifierMessage): void {
    if (this.closed) {
      return;
    }
    const { chatId } = message;
    const previous = this.chains.get(chatId) ?? Promise.resolve();
    const next = previous
      .then(() => this.classifier.handle(message))
      .then(
        () => undefined,
        (error: unknown) => {
          this.logger.error(
            {
              chatId,
              messageIds: message.messageIds,
              code: error instanceof Error ? error.name : 'unknown',
            },
            'classification failed',
          );
        },
      )
      .finally(() => {
        if (this.chains.get(chatId) === next) {
          this.chains.delete(chatId);
        }
      });
    this.chains.set(chatId, next);
  }
}
