import { Injectable } from '@nestjs/common';
import type { MiddlewareFn } from 'grammy';
import type { ChatMember, ChatMemberUpdated } from 'grammy/types';

import { TopicAllowlist } from '../config/topic-allowlist';
import { gateThreadOf } from '../telegram/thread';
import { ChatMembersService } from './chat-members.service';

/**
 * Вступи й виходи (T28) – middleware одразу після allowlist чатів, тож сюди доходять лише
 * чати з ALLOWED_CHAT_IDS. `chat_member` – подія рівня чату: записуємо і далі не пускаємо
 * (TopicGate її однаково відкинув би). Сервісні `new_chat_members` / `left_chat_member` –
 * лише з топіка з конфігу; далі вони йдуть звичайним ланцюжком. Боти ігноруються.
 */
@Injectable()
export class MembershipTracker {
  constructor(
    private readonly members: ChatMembersService,
    private readonly allowlist: TopicAllowlist,
  ) {}

  readonly middleware: MiddlewareFn = async (ctx, next) => {
    const update = ctx.update.chat_member;
    if (update) {
      await this.onChatMember(update);
      return;
    }
    const message = ctx.message;
    if (message && (message.new_chat_members || message.left_chat_member)) {
      const threadId = gateThreadOf(message);
      if (threadId !== undefined && this.allowlist.allows(message.chat.id, threadId)) {
        const at = new Date(message.date * 1000);
        for (const user of message.new_chat_members ?? []) {
          if (!user.is_bot) {
            await this.members.present(message.chat.id, user, 'join', at);
          }
        }
        const gone = message.left_chat_member;
        if (gone && !gone.is_bot) {
          await this.members.left(message.chat.id, gone, at);
        }
      }
    }
    await next();
  };

  private async onChatMember(update: ChatMemberUpdated): Promise<void> {
    const member = update.new_chat_member;
    if (member.user.is_bot) {
      return;
    }
    const at = new Date(update.date * 1000);
    if (isPresent(member)) {
      await this.members.present(update.chat.id, member.user, 'join', at);
    } else {
      await this.members.left(update.chat.id, member.user, at);
    }
  }
}

/** Чи людина зараз у чаті за статусом з Bot API. */
export function isPresent(member: ChatMember): boolean {
  switch (member.status) {
    case 'creator':
    case 'administrator':
    case 'member':
      return true;
    case 'restricted':
      return member.is_member;
    default:
      return false;
  }
}
