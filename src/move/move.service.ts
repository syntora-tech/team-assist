import { Inject, Injectable } from '@nestjs/common';
import { type Bot, GrammyError } from 'grammy';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';

import { AdminRights } from '../admin/admin-rights.service';
import { PrismaService } from '../db/prisma.service';
import type { Message, MoveSuggestion, Topic } from '../generated/prisma/client';
import { uk } from '../i18n/uk';
import { RemindersService } from '../reminders/reminders.service';
import { TELEGRAM_BOT } from '../telegram/bot.tokens';
import { errorCode } from '../telegram/errors';

/** Telegram дає видаляти повідомлення групи 48 год; беремо годину запасу. */
export const MOVE_MAX_AGE_MS = 47 * 3_600_000;

/**
 * Результат `move()`:
 * - `moved` – переслано (можливо, з `error`: оригінал лишився);
 * - `failed` – переслати не вдалося, оригінал цілий;
 * - `skipped` – нічого не робили (права, вже оброблено, невідомий топік).
 * `toast` – текст для `answerCallbackQuery`.
 */
export interface MoveResult {
  status: 'moved' | 'failed' | 'skipped';
  toast: string;
}

type TargetTopic = Pick<Topic, 'id' | 'name' | 'threadId'>;

/**
 * Перенесення повідомлення між топіками (docs/architecture.md, "Move flow")
 * і єдине місце, де бот видаляє повідомлення. Цілі – лише топіки з таблиці
 * `topics`, тобто з config/topics.yaml. Тексти повідомлень у лог не потрапляють.
 */
@Injectable()
export class MoveService {
  /** Годинник; тести його підміняють. */
  now: () => number = () => Date.now();

  constructor(
    @Inject(TELEGRAM_BOT) private readonly bot: Pick<Bot, 'api'>,
    private readonly prisma: PrismaService,
    private readonly rights: AdminRights,
    private readonly reminders: RemindersService,
    @InjectPinoLogger(MoveService.name) private readonly logger: PinoLogger,
  ) {}

  /**
   * Права → `pending → moving` → вік → `forwardMessages` → `deleteMessages` → нотатка → `moved`.
   * Спершу пересилаємо і лише після успіху видаляємо, тож збій не лишить групу без повідомлення.
   */
  async move(suggestionId: string, targetKey: string, actorId: number): Promise<MoveResult> {
    const suggestion = await this.prisma.moveSuggestion.findUnique({ where: { id: suggestionId } });
    if (!suggestion) {
      return skipped(uk.suggestions.toasts.alreadyHandled);
    }
    const chatId = Number(suggestion.chatId);

    // 1. Автор або адмін.
    if (BigInt(actorId) !== suggestion.authorId && !(await this.rights.isAdmin(chatId, actorId))) {
      return skipped(uk.suggestions.toasts.notAllowed);
    }
    if (suggestion.status !== 'pending') {
      return skipped(uk.suggestions.toasts.alreadyHandled);
    }
    const target = await this.prisma.topic.findUnique({
      where: { chatId_key: { chatId: suggestion.chatId, key: targetKey } },
      select: { id: true, name: true, threadId: true },
    });
    if (!target) {
      return skipped(uk.suggestions.toasts.unknownTarget);
    }
    if (target.threadId === suggestion.sourceThreadId) {
      return skipped(uk.suggestions.toasts.sameTopic);
    }

    // 2. Атомарно: подвійний клік чи збіг з експайром не перенесуть двічі.
    const [claimed] = await this.prisma.moveSuggestion.updateManyAndReturn({
      where: { id: suggestion.id, status: 'pending' },
      data: { status: 'moving', actedBy: BigInt(actorId), targetTopicId: target.id },
    });
    if (!claimed) {
      return skipped(uk.suggestions.toasts.alreadyHandled);
    }
    try {
      return await this.run(claimed, target);
    } catch (error) {
      // Збій БД посеред перенесення: не лишаємо пропозицію назавжди в `moving`.
      await this.finish(claimed.id, 'failed', `internal:${errorCode(error)}`);
      this.logger.error({ suggestionId: claimed.id, code: errorCode(error) }, 'move crashed');
      return { status: 'failed', toast: uk.move.failed };
    }
  }

  /**
   * Видаляє повідомлення бота з пропозицією. Помилку (повідомлення вже видалили тощо)
   * не прокидаємо: стан пропозиції вже записано, лишається тільки рядок у лозі.
   */
  async deleteSuggestionMessage(chatId: number, messageId: number): Promise<boolean> {
    try {
      await this.bot.api.deleteMessage(chatId, messageId);
      return true;
    } catch (error) {
      this.logger.warn({ chatId, messageId, code: errorCode(error) }, 'suggestion delete failed');
      return false;
    }
  }

  /**
   * Видаляє команду (`/move`) після обробки і позначає її в журналі `deleted_at`, щоб вона
   * не рахувалася відповіддю на перенесене повідомлення. Помилку лише логуємо.
   */
  async deleteCommand(chatId: number, messageId: number): Promise<boolean> {
    try {
      await this.bot.api.deleteMessage(chatId, messageId);
    } catch (error) {
      this.logger.warn({ chatId, messageId, code: errorCode(error) }, 'command delete failed');
      return false;
    }
    await this.prisma.message.updateMany({
      where: { chatId: BigInt(chatId), messageId: BigInt(messageId) },
      data: { deletedAt: new Date(this.now()) },
    });
    return true;
  }

  private async run(suggestion: MoveSuggestion, target: TargetTopic): Promise<MoveResult> {
    const chatId = Number(suggestion.chatId);
    const ids = [...suggestion.messageIds].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const botMessageId = suggestion.botMessageId === null ? null : Number(suggestion.botMessageId);
    const originals = await this.prisma.message.findMany({
      where: { chatId: suggestion.chatId, messageId: { in: ids } },
      orderBy: { messageId: 'asc' },
    });

    // 3. Telegram не дає видалити повідомлення, старше за 48 год.
    const oldest = originals.reduce<number>(
      (min, message) => Math.min(min, message.sentAt.getTime()),
      suggestion.createdAt.getTime(),
    );
    const tooOld = this.now() - oldest > MOVE_MAX_AGE_MS;

    // 4–5. Пересилання. General – без message_thread_id.
    let forwarded: number[];
    try {
      const result = await this.bot.api.forwardMessages(chatId, chatId, ids.map(Number), {
        ...(target.threadId === null ? {} : { message_thread_id: Number(target.threadId) }),
      });
      forwarded = result.map((message) => message.message_id);
    } catch (error) {
      if (isNotFound(error)) {
        return this.gone(suggestion, botMessageId);
      }
      await this.finish(suggestion.id, 'failed', `forward:${errorCode(error)}`);
      if (botMessageId !== null) {
        await this.editBotMessage(chatId, botMessageId, uk.move.failed);
      }
      this.logger.warn({ suggestionId: suggestion.id, code: errorCode(error) }, 'forward failed');
      return { status: 'failed', toast: uk.move.failed };
    }
    // Telegram мовчки пропускає повідомлення, яких уже немає.
    const [firstForwarded] = forwarded;
    if (firstForwarded === undefined) {
      return this.gone(suggestion, botMessageId);
    }

    await this.recordForwarded(suggestion, originals, forwarded, target);
    await this.retargetReminders(suggestion, ids, firstForwarded, target);

    // 6. Видалення оригіналів разом із повідомленням бота.
    let error: string | null = null;
    const toDelete = [
      ...(tooOld ? [] : ids.map(Number)),
      ...(botMessageId === null ? [] : [botMessageId]),
    ];
    if (tooOld) {
      error = 'too_old';
    }
    let deleted = false;
    if (toDelete.length > 0) {
      try {
        await this.bot.api.deleteMessages(chatId, toDelete);
        deleted = true;
      } catch (deleteError) {
        error ??= `delete:${errorCode(deleteError)}`;
        this.logger.warn(
          { suggestionId: suggestion.id, code: errorCode(deleteError) },
          'delete after forward failed',
        );
        if (botMessageId !== null) {
          await this.editBotMessage(chatId, botMessageId, uk.move.deleteManually);
        }
      }
    }

    if (deleted && !tooOld) {
      await this.prisma.message.updateMany({
        where: { chatId: suggestion.chatId, messageId: { in: ids } },
        data: { deletedAt: new Date(this.now()) },
      });
    }

    // 7. Нотатка в цільовому топіку і `moved`.
    await this.sendNote(suggestion, target, firstForwarded);
    await this.finish(suggestion.id, 'moved', error);
    this.logger.info(
      { suggestionId: suggestion.id, targetTopicId: target.id, count: forwarded.length, error },
      'moved',
    );
    if (error !== null) {
      return { status: 'moved', toast: uk.move.deleteManually };
    }
    const replied = await this.prisma.message.count({
      where: { chatId: suggestion.chatId, replyToMessageId: { in: ids }, deletedAt: null },
    });
    return {
      status: 'moved',
      toast:
        replied > 0
          ? uk.suggestions.toasts.movedWithReplies(target.name)
          : uk.suggestions.toasts.moved(target.name),
    };
  }

  /** Автор видалив повідомлення до кліку: `failed` і прибрати пропозицію. */
  private async gone(suggestion: MoveSuggestion, botMessageId: number | null): Promise<MoveResult> {
    await this.finish(suggestion.id, 'failed', 'forward:not_found');
    if (botMessageId !== null) {
      await this.deleteSuggestionMessage(Number(suggestion.chatId), botMessageId);
    }
    this.logger.info({ suggestionId: suggestion.id }, 'move source gone');
    return { status: 'failed', toast: uk.suggestions.toasts.gone };
  }

  /**
   * Переслані копії – у журнал з новим `thread_id`. Бот не отримує оновлень про власні
   * повідомлення, тож інакше їх у `messages` не буде. Якщо Telegram переслав не все,
   * відповідність id невідома – копії пишемо без тексту.
   */
  private async recordForwarded(
    suggestion: MoveSuggestion,
    originals: Message[],
    forwarded: number[],
    target: TargetTopic,
  ): Promise<void> {
    const sameCount = originals.length === forwarded.length;
    const sentAt = new Date(this.now());
    await this.prisma.message.createMany({
      data: forwarded.map((messageId, index) => {
        const source = sameCount ? originals[index] : undefined;
        return {
          chatId: suggestion.chatId,
          messageId: BigInt(messageId),
          threadId: target.threadId,
          fromId: source?.fromId ?? suggestion.authorId,
          sentAt,
          text: source?.text ?? null,
          hasMedia: source?.hasMedia ?? false,
          mediaGroupId: source?.mediaGroupId ?? null,
        };
      }),
      skipDuplicates: true,
    });
  }

  /** Нагадування до перенесеного повідомлення переходять у цільовий топік (T13). */
  private async retargetReminders(
    suggestion: MoveSuggestion,
    ids: bigint[],
    firstForwarded: number,
    target: TargetTopic,
  ): Promise<void> {
    try {
      await this.reminders.retargetAfterMove(
        suggestion.chatId,
        ids,
        target.threadId,
        BigInt(firstForwarded),
      );
    } catch (error) {
      this.logger.error(
        { suggestionId: suggestion.id, code: errorCode(error) },
        'reminders retarget failed',
      );
    }
  }

  private async sendNote(
    suggestion: MoveSuggestion,
    target: TargetTopic,
    replyTo: number,
  ): Promise<void> {
    const source = await this.prisma.topic.findFirst({
      where:
        suggestion.sourceThreadId === null
          ? { chatId: suggestion.chatId, isGeneral: true }
          : { chatId: suggestion.chatId, threadId: suggestion.sourceThreadId },
      select: { name: true },
    });
    try {
      await this.bot.api.sendMessage(
        Number(suggestion.chatId),
        uk.move.note(source?.name ?? uk.move.generalFallback),
        {
          ...(target.threadId === null ? {} : { message_thread_id: Number(target.threadId) }),
          reply_parameters: { message_id: replyTo, allow_sending_without_reply: true },
        },
      );
    } catch (error) {
      this.logger.warn({ suggestionId: suggestion.id, code: errorCode(error) }, 'move note failed');
    }
  }

  /** Текст замість пропозиції; без reply_markup кнопки зникають. */
  private async editBotMessage(chatId: number, messageId: number, text: string): Promise<void> {
    try {
      await this.bot.api.editMessageText(chatId, messageId, text);
    } catch (error) {
      this.logger.warn({ chatId, messageId, code: errorCode(error) }, 'suggestion edit failed');
    }
  }

  private async finish(
    id: string,
    status: 'moved' | 'failed',
    error: string | null,
  ): Promise<void> {
    await this.prisma.moveSuggestion.updateMany({
      where: { id, status: 'moving' },
      data: { status, error },
    });
  }
}

function skipped(toast: string): MoveResult {
  return { status: 'skipped', toast };
}

/** Повідомлення для пересилання вже немає. */
function isNotFound(error: unknown): boolean {
  return (
    error instanceof GrammyError &&
    error.error_code === 400 &&
    /message.* to forward not found|MESSAGE_ID_INVALID/i.test(error.description)
  );
}
