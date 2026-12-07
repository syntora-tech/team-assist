import type { Api } from 'grammy';
import type { PinoLogger } from 'nestjs-pino';
import { describe, expect, it, vi } from 'vitest';

import type { Env } from '../../src/config/env';
import { AlertsService } from '../../src/admin/alerts.service';

function setup(adminIds: number[]) {
  const sendMessage = vi.fn().mockResolvedValue({});
  const api = { sendMessage } as unknown as Api;
  const logger = { warn: vi.fn() } as unknown as PinoLogger;
  const alerts = new AlertsService({ ADMIN_TG_IDS: adminIds } as Env, { api }, logger);
  let now = 1_000_000;
  alerts.now = () => now;
  return {
    alerts,
    sendMessage,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe('AlertsService', () => {
  it('надсилає алерт кожному адміну в приват', async () => {
    const { alerts, sendMessage } = setup([1, 2]);
    await alerts.send('budget', 'бюджет вичерпано');
    expect(sendMessage.mock.calls).toEqual([
      [1, 'бюджет вичерпано'],
      [2, 'бюджет вичерпано'],
    ]);
  });

  it('не частіше ніж раз на 15 хв на тип алерту', async () => {
    const { alerts, sendMessage, advance } = setup([1]);
    await alerts.send('budget', 'a');
    advance(14 * 60_000);
    await alerts.send('budget', 'b');
    await alerts.send('rights', 'c');
    advance(60_000);
    await alerts.send('budget', 'd');
    expect(sendMessage.mock.calls.map((call) => call[1] as string)).toEqual(['a', 'c', 'd']);
  });

  it('помилка відправки одному адміну не зупиняє решту', async () => {
    const { alerts, sendMessage } = setup([1, 2]);
    sendMessage.mockRejectedValueOnce(new Error('Forbidden: bot was blocked by the user'));
    await expect(alerts.send('x', 'текст')).resolves.toBeUndefined();
    expect(sendMessage).toHaveBeenCalledTimes(2);
  });

  it('без ADMIN_TG_IDS нічого не надсилає', async () => {
    const { alerts, sendMessage } = setup([]);
    await alerts.send('x', 'текст');
    expect(sendMessage).not.toHaveBeenCalled();
  });
});
