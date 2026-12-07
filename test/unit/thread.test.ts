import type { Message, Update } from 'grammy/types';
import { describe, expect, it } from 'vitest';

import { gateThreadOf, threadIdOf, updateThreadOf } from '../../src/telegram/thread';

const base = {
  message_id: 1,
  date: 1,
  chat: { id: -1, type: 'supergroup', title: 't' },
} as Message;

describe('топік оновлення', () => {
  it('General – null, топік – thread_id', () => {
    expect(threadIdOf(base)).toBeNull();
    expect(threadIdOf({ ...base, is_topic_message: true, message_thread_id: 6 })).toBe(6);
  });

  it('reply-гілка в General без is_topic_message – General', () => {
    expect(threadIdOf({ ...base, message_thread_id: 77 })).toBeNull();
    expect(gateThreadOf({ ...base, message_thread_id: 77 })).toBeNull();
  });

  it('службова подія топіка без is_topic_message належить своєму топіку', () => {
    const created = {
      ...base,
      message_thread_id: 6,
      forum_topic_created: { name: 'NOVAX', icon_color: 0 },
    };
    const closed = { ...base, message_thread_id: 6, forum_topic_closed: {} };
    expect(gateThreadOf(created)).toBe(6);
    expect(gateThreadOf(closed)).toBe(6);
  });

  it('is_topic_message без thread_id і callback без повідомлення – невідомо', () => {
    expect(gateThreadOf({ ...base, is_topic_message: true })).toBeUndefined();
    const query = { id: '1', from: { id: 1, is_bot: false, first_name: 'a' }, chat_instance: 'c' };
    const update = { update_id: 1, callback_query: query } as Update;
    expect(updateThreadOf(update)).toBeUndefined();
    const inaccessible = {
      ...update,
      callback_query: {
        ...query,
        message: { chat: base.chat, message_id: 1, date: 0 },
      },
    } as Update;
    expect(updateThreadOf(inaccessible)).toBeUndefined();
  });
});
