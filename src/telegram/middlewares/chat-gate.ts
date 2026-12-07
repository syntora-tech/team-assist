import { Inject, Injectable } from '@nestjs/common';
import type { Context, MiddlewareFn } from 'grammy';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';

import type { Env } from '../../config/env';
import { ENV } from '../../config/env.module';
import { uk } from '../../i18n/uk';
import { errorCode } from '../errors';

const MEMBER_STATUSES = new Set(['creator', 'administrator', 'member', 'restricted']);

/** Обробник приватного повідомлення: true – оброблено, false – звичайна фраза. */
export type PrivateHandler = (ctx: Context) => Promise<boolean>;
/** Обробник натискання кнопки в приваті (T23: кнопки нагадування в особистих). */
export type PrivateCallbackHandler = (ctx: Context) => Promise<boolean>;

/**
 * Allowlist чатів – перший middleware. Приват → обробники привату (/stats для адмінів – T14,
 * /help – T20, /start і /delivery – T23) або одна фраза; кнопки в приваті – лише обробникам
 * кнопок (T23), невідома кнопка – порожня відповідь на callback; група поза ALLOWED_CHAT_IDS → leaveChat; усе інше без чату відкидається.
 * Приватні оновлення далі в ланцюжок (ingest, класифікатор, команди груп) не йдуть ніколи.
 */
@Injectable()
export class ChatGate {
  private readonly allowed: ReadonlySet<number>;
  private readonly privateHandlers: PrivateHandler[] = [];
  private readonly privateCallbackHandlers: PrivateCallbackHandler[] = [];

  constructor(
    @Inject(ENV) env: Env,
    @InjectPinoLogger(ChatGate.name) private readonly logger: PinoLogger,
  ) {
    this.allowed = new Set(env.ALLOWED_CHAT_IDS);
  }

  /** Реєструє обробник приватних повідомлень. Обробники пробуються по черзі до першого true. */
  onPrivate(handler: PrivateHandler): void {
    this.privateHandlers.push(handler);
  }

  /** Реєструє обробник кнопок у приваті. Обробники пробуються по черзі до першого true. */
  onPrivateCallback(handler: PrivateCallbackHandler): void {
    this.privateCallbackHandlers.push(handler);
  }

  readonly middleware: MiddlewareFn = async (ctx, next) => {
    const chat = ctx.chat;
    if (!chat) {
      return;
    }
    if (chat.type === 'private') {
      if (ctx.message && !(await this.handlePrivate(ctx, this.privateHandlers))) {
        await ctx.api.sendMessage(chat.id, uk.privateOnly);
      }
      if (ctx.callbackQuery && !(await this.handlePrivate(ctx, this.privateCallbackHandlers))) {
        await ctx.answerCallbackQuery();
      }
      return;
    }
    if (!this.allowed.has(chat.id)) {
      await this.leave(ctx, chat.id);
      return;
    }
    await next();
  };

  private async handlePrivate(ctx: Context, handlers: readonly PrivateHandler[]): Promise<boolean> {
    for (const handler of handlers) {
      if (await handler(ctx)) {
        return true;
      }
    }
    return false;
  }

  private async leave(ctx: Context, chatId: number): Promise<void> {
    // Бота вже видалили з групи – виходити нікуди.
    const member = ctx.myChatMember?.new_chat_member;
    if (member && !MEMBER_STATUSES.has(member.status)) {
      return;
    }
    try {
      await ctx.api.leaveChat(chatId);
      this.logger.info({ chatId }, 'left chat outside allowlist');
    } catch (error) {
      this.logger.warn({ chatId, code: errorCode(error) }, 'leaveChat failed');
    }
  }
}
