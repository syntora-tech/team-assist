import type { ClassifierMessage } from './classifier.types';

/** Частини альбому приходять окремими оновленнями; чекаємо тишу 1,5 с. */
export const ALBUM_WAIT_MS = 1_500;

interface Pending {
  parts: ClassifierMessage[];
  timer: NodeJS.Timeout;
}

/**
 * Буфер за `media_group_id`: після останньої частини чекає ALBUM_WAIT_MS і віддає
 * один ClassifierMessage з усіма message_ids і підписом альбому.
 */
export class AlbumBuffer {
  private readonly albums = new Map<string, Pending>();

  constructor(
    private readonly onAlbum: (album: ClassifierMessage) => void,
    private readonly waitMs: number = ALBUM_WAIT_MS,
  ) {}

  get size(): number {
    return this.albums.size;
  }

  add(part: ClassifierMessage): void {
    if (part.mediaGroupId === null) {
      this.onAlbum(part);
      return;
    }
    const key = `${part.chatId}:${part.mediaGroupId}`;
    const pending = this.albums.get(key);
    if (pending) {
      clearTimeout(pending.timer);
    }
    const parts = [...(pending?.parts ?? []), part];
    const timer = setTimeout(() => {
      this.albums.delete(key);
      this.onAlbum(mergeAlbum(parts));
    }, this.waitMs);
    this.albums.set(key, { parts, timer });
  }

  /** Відкидає незавершені альбоми (на зупинці застосунку). */
  clear(): void {
    for (const pending of this.albums.values()) {
      clearTimeout(pending.timer);
    }
    this.albums.clear();
  }
}

/** Альбом як одне повідомлення: підпис – перший непорожній, id – усі частини за зростанням. */
export function mergeAlbum(parts: readonly ClassifierMessage[]): ClassifierMessage {
  const sorted = [...parts].sort((a, b) => (a.messageIds[0] ?? 0) - (b.messageIds[0] ?? 0));
  const [first] = sorted;
  if (!first) {
    throw new Error('mergeAlbum: порожній альбом');
  }
  const caption = sorted.find((part) => part.text !== null && part.text.trim() !== '')?.text;
  return {
    ...first,
    messageIds: [...new Set(sorted.flatMap((part) => part.messageIds))].sort((a, b) => a - b),
    text: caption ?? null,
    hasMedia: sorted.some((part) => part.hasMedia),
    isReply: sorted.some((part) => part.isReply),
    isService: false,
    isCommand: false,
  };
}
