import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ALBUM_WAIT_MS, AlbumBuffer } from '../../../src/classifier/album-buffer';
import type { ClassifierMessage } from '../../../src/classifier/classifier.types';
import { message } from './fixtures';

function part(id: number, text: string | null, overrides: Partial<ClassifierMessage> = {}) {
  return message({ messageIds: [id], text, hasMedia: true, mediaGroupId: 'g1', ...overrides });
}

describe('AlbumBuffer', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('частини одного альбому → одне повідомлення через 1,5 с після останньої частини', () => {
    const albums: ClassifierMessage[] = [];
    const buffer = new AlbumBuffer((album) => albums.push(album));

    buffer.add(part(12, null));
    vi.advanceTimersByTime(ALBUM_WAIT_MS - 100);
    buffer.add(part(11, 'КП і презентація для Northbound, глянь до завтра'));
    vi.advanceTimersByTime(ALBUM_WAIT_MS - 100);
    buffer.add(part(13, null));
    expect(albums).toEqual([]);

    vi.advanceTimersByTime(ALBUM_WAIT_MS);
    expect(albums).toHaveLength(1);
    expect(albums[0]).toMatchObject({
      messageIds: [11, 12, 13],
      text: 'КП і презентація для Northbound, глянь до завтра',
      hasMedia: true,
    });
    expect(buffer.size).toBe(0);
  });

  it('різні альбоми й чати не змішуються', () => {
    const albums: ClassifierMessage[] = [];
    const buffer = new AlbumBuffer((album) => albums.push(album));

    buffer.add(part(1, 'перший альбом'));
    buffer.add(part(2, 'другий альбом', { mediaGroupId: 'g2' }));
    buffer.add(part(3, 'інший чат', { chatId: -100999 }));
    vi.advanceTimersByTime(ALBUM_WAIT_MS);

    expect(albums.map((album) => album.messageIds)).toEqual([[1], [2], [3]]);
  });

  it('частина-відповідь робить відповіддю весь альбом', () => {
    const albums: ClassifierMessage[] = [];
    const buffer = new AlbumBuffer((album) => albums.push(album));

    buffer.add(part(1, 'підпис', { isReply: true }));
    buffer.add(part(2, null));
    vi.advanceTimersByTime(ALBUM_WAIT_MS);

    expect(albums[0]?.isReply).toBe(true);
  });

  it('повідомлення без media_group_id віддається одразу', () => {
    const albums: ClassifierMessage[] = [];
    const buffer = new AlbumBuffer((album) => albums.push(album));

    buffer.add(message());
    expect(albums).toHaveLength(1);
  });

  it('clear() відкидає незавершені альбоми', () => {
    const albums: ClassifierMessage[] = [];
    const buffer = new AlbumBuffer((album) => albums.push(album));

    buffer.add(part(1, 'підпис'));
    buffer.clear();
    vi.advanceTimersByTime(ALBUM_WAIT_MS * 2);
    expect(albums).toEqual([]);
  });
});
