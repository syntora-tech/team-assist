import type { MessageEntity, User } from 'grammy/types';

/** Префікс токена, яким у тексті команди замінюється `text_mention` (T28). */
const TOKEN_PREFIX = 'tm__';
const TOKEN = /@tm__(\d+)/g;

export interface MentionTokens {
  /** Текст, де кожна згадка без username замінена на `@tm__<id>`. */
  text: string;
  /** Токен без `@` (`tm__<id>`) → людина зі згадки. */
  mentions: ReadonlyMap<string, User>;
}

/**
 * Згадку `text_mention` (вибір зі списку учасників, без @) замінює на токен у форматі
 * `@username`, щоб парсер `/remind` бачив її на місці виконавця. Telegram username не може
 * містити двох підкреслень поспіль, тож токен не збігається з жодним справжнім username.
 */
export function withMentionTokens(
  text: string,
  entities: readonly MessageEntity[] | undefined,
): MentionTokens {
  const mentions = new Map<string, User>();
  const textMentions = (entities ?? [])
    .filter((entity): entity is MessageEntity.TextMentionMessageEntity => {
      return entity.type === 'text_mention' && !entity.user.is_bot;
    })
    .sort((a, b) => b.offset - a.offset);
  let result = text;
  for (const entity of textMentions) {
    const token = `${TOKEN_PREFIX}${entity.user.id}`;
    mentions.set(token, entity.user);
    result = `${result.slice(0, entity.offset)}@${token}${result.slice(entity.offset + entity.length)}`;
  }
  return { text: result, mentions };
}

/** Повертає в текст нагадування імена замість токенів згадок. */
export function restoreMentions(text: string, mentions: ReadonlyMap<string, User>): string {
  return text.replace(TOKEN, (token, id: string) => {
    return mentions.get(`${TOKEN_PREFIX}${id}`)?.first_name ?? token;
  });
}
