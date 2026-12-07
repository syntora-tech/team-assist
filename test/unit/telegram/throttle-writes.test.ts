import type { Transformer } from 'grammy';
import { describe, expect, it, vi } from 'vitest';

import { throttleWrites } from '../../../src/telegram/bot.module';

describe('throttleWrites (T28)', () => {
  const prev = vi.fn(() =>
    Promise.resolve({ ok: true, result: true }),
  ) as unknown as Parameters<Transformer>[0];

  it('читання стану чату йдуть повз throttler, решта – через нього', async () => {
    const throttler = vi.fn<Transformer>((next, method, payload, signal) =>
      next(method, payload, signal),
    );
    const transformer = throttleWrites(throttler);

    for (const method of ['getChat', 'getChatMember', 'getChatAdministrators'] as const) {
      await transformer(prev, method, { chat_id: -100 });
    }
    expect(throttler).not.toHaveBeenCalled();

    await transformer(prev, 'sendMessage', { chat_id: -100, text: 'x' });
    expect(throttler).toHaveBeenCalledTimes(1);
  });
});
