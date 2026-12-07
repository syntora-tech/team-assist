import { Injectable } from '@nestjs/common';

import type { ChatTopicsConfig } from './topics.loader';

/**
 * Allowlist топіків у пам'яті: які thread_id кожного чату є в config/topics.yaml.
 * Заповнює TopicsLoader на старті. Чат без конфігу не має жодного дозволеного топіка.
 */
@Injectable()
export class TopicAllowlist {
  private readonly threads = new Map<number, ReadonlySet<number | null>>();

  set(chat: ChatTopicsConfig): void {
    this.threads.set(
      Number(chat.chatId),
      new Set(
        chat.topics.map((topic) => (topic.threadId === null ? null : Number(topic.threadId))),
      ),
    );
  }

  /** threadId null – General. */
  allows(chatId: number, threadId: number | null): boolean {
    return this.threads.get(chatId)?.has(threadId) ?? false;
  }
}
