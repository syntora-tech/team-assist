import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import type { CommandContext, Context } from 'grammy';

import { AdminRights } from '../admin/admin-rights.service';
import { isPrivateAdmin } from '../admin/private-admin';
import type { Env } from '../config/env';
import { ENV } from '../config/env.module';
import { uk } from '../i18n/uk';
import { BotService } from '../telegram/bot.service';
import { ChatGate } from '../telegram/middlewares/chat-gate';
import { replyTo } from './reply';

/**
 * /help (T20) у топіках з конфігу і в приваті: текст з uk.help, без LLM. Блок для адмінів –
 * лише адміну групи (анонімний адмін – теж адмін); у приваті – як для /stats.
 * Ту саму відповідь адмін закріплює в General вручну: бот прав на закріплення не має.
 */
@Injectable()
export class HelpCommand implements OnModuleInit {
  constructor(
    private readonly botService: BotService,
    private readonly chatGate: ChatGate,
    private readonly rights: AdminRights,
    @Inject(ENV) private readonly env: Env,
  ) {}

  onModuleInit(): void {
    this.botService.routes.command('help', (ctx) => this.inGroup(ctx));
    this.chatGate.onPrivate((ctx) => this.inPrivate(ctx));
  }

  private async inGroup(ctx: CommandContext<Context>): Promise<void> {
    const message = ctx.message;
    if (!message) {
      return;
    }
    const anonymousAdmin = message.sender_chat?.id === ctx.chat.id;
    const admin =
      anonymousAdmin || (!ctx.from.is_bot && (await this.rights.isAdmin(ctx.chat.id, ctx.from.id)));
    await ctx.reply(uk.help(admin), { reply_parameters: replyTo(ctx) });
  }

  private async inPrivate(ctx: Context): Promise<boolean> {
    const from = ctx.from;
    if (!ctx.hasCommand('help') || from === undefined) {
      return false;
    }
    await ctx.reply(uk.help(await isPrivateAdmin(this.rights, this.env, from.id)));
    return true;
  }
}
