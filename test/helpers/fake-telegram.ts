import type { Transformer } from 'grammy';
import type { Chat, Message, Update, User } from 'grammy/types';

import { testFileSeed } from './test-file';

// Підмінений Bot API: grammY transformer, який відповідає замість api.telegram.org.
// Жоден запит у мережу не йде, усі виклики записуються в `calls`.

export const BOT_ID = 4242;

export const BOT_USER = {
  id: BOT_ID,
  is_bot: true,
  first_name: 'Team Assist',
  username: 'TeamAssistBot',
  can_join_groups: false,
  can_read_all_group_messages: true,
  supports_inline_queries: false,
  can_connect_to_business: false,
  has_main_web_app: false,
} as const;

export interface ApiCall {
  method: string;
  payload: Record<string, unknown>;
}

type Handler = (payload: Record<string, unknown>) => unknown;

/** Відповідь з помилкою Bot API, як її повертає Telegram. */
export class FakeApiError extends Error {
  constructor(
    readonly errorCode: number,
    readonly description: string,
  ) {
    super(description);
  }
}

const IDLE_POLL_MS = 10;

export class FakeTelegram {
  readonly calls: ApiCall[] = [];
  private readonly queue: Update[] = [];
  private readonly handlers = new Map<string, Handler>();
  private nextUpdateId = 1;
  private nextMessageId = 10_000;
  private pollWaiters: (() => void)[] = [];

  constructor() {
    this.on('getMe', () => BOT_USER);
    this.on('deleteWebhook', () => true);
    this.on('getChatMember', (p) => ({
      status: 'administrator',
      user: BOT_USER,
      can_be_edited: false,
      is_anonymous: false,
      can_manage_chat: true,
      can_delete_messages: true,
      can_manage_video_chats: false,
      can_restrict_members: false,
      can_promote_members: false,
      can_change_info: false,
      can_invite_users: false,
      can_post_stories: false,
      can_edit_stories: false,
      can_delete_stories: false,
      chat_id: p.chat_id,
    }));
    this.on('getChat', (p) => ({
      id: p.chat_id,
      type: 'supergroup',
      title: 'Тестова група',
      is_forum: true,
      accent_color_id: 0,
      max_reaction_count: 11,
      accepted_gift_types: {},
    }));
    // T28: адміни-люди чату; за замовчуванням – лише бот.
    this.on('getChatAdministrators', () => []);
    this.on('leaveChat', () => true);
    this.on('sendMessage', (p) => ({
      message_id: this.nextMessageId++,
      date: Math.floor(Date.now() / 1000),
      chat: { id: p.chat_id, type: Number(p.chat_id) > 0 ? 'private' : 'supergroup' },
      text: p.text,
    }));
  }

  /** Перевизначає відповідь методу. Handler може кинути FakeApiError. */
  on(method: string, handler: Handler): this {
    this.handlers.set(method, handler);
    return this;
  }

  callsOf(method: string): ApiCall[] {
    return this.calls.filter((call) => call.method === method);
  }

  /** Ставить оновлення в чергу getUpdates. */
  push(...updates: Partial<Record<Exclude<keyof Update, 'update_id'>, unknown>>[]): void {
    for (const update of updates) {
      this.queue.push({ update_id: this.nextUpdateId++, ...update } as Update);
    }
  }

  /**
   * Чекає виклику getUpdates, який застав порожню чергу.
   * grammY обробляє пачку послідовно і лише потім знову викликає getUpdates,
   * тож після цього всі передані оновлення вже оброблені.
   */
  async drain(timeoutMs = 5_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!(await this.nextIdlePoll(deadline)) || this.queue.length > 0) {
      if (Date.now() > deadline) {
        throw new Error('бот не забрав оновлення з фейкового Telegram');
      }
    }
  }

  /** Чекає першого виклику getUpdates – polling запущено. */
  async waitForPolling(timeoutMs = 5_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (this.callsOf('getUpdates').length === 0) {
      if (Date.now() > deadline) {
        throw new Error('polling не стартував');
      }
      await delay(5);
    }
  }

  readonly transformer: Transformer = async (_prev, method, payload, signal) => {
    const body = payload as Record<string, unknown>;
    this.calls.push({ method, payload: body });
    if (method === 'getUpdates') {
      return {
        ok: true,
        result: await this.getUpdates(body, signal as unknown as AbortSignal | undefined),
      } as never;
    }
    const handler = this.handlers.get(method);
    try {
      const result = handler ? handler(body) : true;
      return { ok: true, result } as never;
    } catch (error) {
      if (error instanceof FakeApiError) {
        return { ok: false, error_code: error.errorCode, description: error.description } as never;
      }
      throw error;
    }
  };

  private async getUpdates(body: Record<string, unknown>, signal?: AbortSignal): Promise<Update[]> {
    const offset = typeof body.offset === 'number' ? body.offset : 0;
    while (this.queue[0] && this.queue[0].update_id < offset) {
      this.queue.shift();
    }
    if (this.queue.length > 0) {
      return this.queue.splice(0, this.queue.length);
    }
    const waiters = this.pollWaiters;
    this.pollWaiters = [];
    waiters.forEach((resolve) => {
      resolve();
    });
    if (body.timeout === 0 || body.timeout === undefined) {
      return [];
    }
    await delay(IDLE_POLL_MS, signal);
    return [];
  }

  private nextIdlePoll(deadline: number): Promise<boolean> {
    return new Promise((resolve) => {
      const timer = setTimeout(
        () => {
          resolve(false);
        },
        Math.max(0, deadline - Date.now()),
      );
      this.pollWaiters.push(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    });
  });
}

// --- Фабрики оновлень ---

/**
 * Автор за замовчуванням. Id свій для кожного файлу тестів (100_000_000 + seed): файли
 * йдуть паралельно, і спільний користувач у БД ламав би їм cleanup і лічильники.
 */
export const AUTHOR: User = {
  id: 100_000_000 + testFileSeed(),
  is_bot: false,
  first_name: 'Іван',
  username: 'ivan',
};

/** Повідомлення супергрупи – тип, який Bot API дає в message/edited_message груп. */
export type GroupMessage = Message & { chat: Chat.SupergroupChat };

// Далеко від thread_id тестів, щоб id повідомлення не збігся з коренем топіка.
let messageIds = 100_000;

export function supergroup(id: number): Chat.SupergroupChat {
  return { id, type: 'supergroup', title: 'Тестова група', is_forum: true };
}

export interface MessageOptions {
  chatId: number;
  /** undefined – General. */
  threadId?: number;
  /** null – без тексту (медіа, службове). */
  text?: string | null;
  messageId?: number;
  from?: User;
  extra?: Partial<Message>;
}

export function groupMessage({
  chatId,
  threadId,
  text = 'привіт',
  messageId = messageIds++,
  from = AUTHOR,
  extra = {},
}: MessageOptions): GroupMessage {
  const topic =
    threadId === undefined
      ? {}
      : {
          is_topic_message: true as const,
          message_thread_id: threadId,
          // Telegram у кожному повідомленні топіка вказує reply_to_message на службове створення топіка.
          reply_to_message: {
            message_id: threadId,
            date: 1,
            chat: supergroup(chatId),
            is_topic_message: true as const,
            message_thread_id: threadId,
            forum_topic_created: { name: 'Топік', icon_color: 0 },
          } as Message.ServiceMessage as Message['reply_to_message'],
        };
  return {
    message_id: messageId,
    date: Math.floor(Date.now() / 1000),
    chat: supergroup(chatId),
    from,
    ...(text === null ? {} : { text }),
    ...topic,
    ...extra,
  } as GroupMessage;
}

export function topicCreated(chatId: number, threadId: number, name: string): GroupMessage {
  return {
    message_id: threadId,
    date: Math.floor(Date.now() / 1000),
    chat: supergroup(chatId),
    from: AUTHOR,
    is_topic_message: true,
    message_thread_id: threadId,
    forum_topic_created: { name, icon_color: 7322096 },
  };
}

export function topicEdited(chatId: number, threadId: number, name: string): GroupMessage {
  return {
    message_id: messageIds++,
    date: Math.floor(Date.now() / 1000),
    chat: supergroup(chatId),
    from: AUTHOR,
    is_topic_message: true,
    message_thread_id: threadId,
    forum_topic_edited: { name },
  };
}
