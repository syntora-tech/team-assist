import { describe, expect, it } from 'vitest';

import { uk } from '../../src/i18n/uk';
import { BotService } from '../../src/telegram/bot.service';
import { createTestApp } from '../helpers/app';
import { BOT_USER, FakeApiError, FakeTelegram } from '../helpers/fake-telegram';

// Чат поза config/topics.yaml: перевірки на старті не залежать від конфігу топіків.
const GROUP = -1004545454545;
const ADMIN = 9001;

async function startWith(telegram: FakeTelegram) {
  const { app } = await createTestApp(
    { ALLOWED_CHAT_IDS: String(GROUP), ADMIN_TG_IDS: String(ADMIN) },
    telegram,
  );
  await app.init();
  await telegram.waitForPolling();
  return app;
}

describe('перевірки бота на старті', () => {
  it('усе гаразд → повний режим, алертів немає, polling з потрібними allowed_updates', async () => {
    const telegram = new FakeTelegram();
    const app = await startWith(telegram);
    try {
      expect(app.get(BotService).saveOnly).toBe(false);
      expect(telegram.callsOf('getMe')).toHaveLength(1);
      expect(telegram.callsOf('getChatMember')[0]?.payload).toMatchObject({
        chat_id: GROUP,
        user_id: BOT_USER.id,
      });
      expect(telegram.callsOf('getChat')[0]?.payload).toMatchObject({ chat_id: GROUP });
      expect(telegram.callsOf('sendMessage')).toEqual([]);
      expect(telegram.callsOf('getUpdates')[0]?.payload.allowed_updates).toEqual([
        'message',
        'edited_message',
        'callback_query',
        'my_chat_member',
        'message_reaction',
        'chat_member',
      ]);
    } finally {
      await app.close();
    }
  });

  it('немає права видаляти, топіки вимкнено, захищений контент → режим «тільки збереження» і алерт', async () => {
    const telegram = new FakeTelegram()
      .on('getChatMember', () => ({ status: 'member', user: BOT_USER }))
      .on('getChat', (p) => ({
        id: p.chat_id,
        type: 'supergroup',
        title: 'Тестова',
        has_protected_content: true,
        accent_color_id: 0,
        max_reaction_count: 11,
        accepted_gift_types: {},
      }));
    const app = await startWith(telegram);
    try {
      expect(app.get(BotService).saveOnly).toBe(true);
      const alerts = telegram.callsOf('sendMessage').map((call) => call.payload);
      expect(alerts).toEqual([
        expect.objectContaining({
          chat_id: ADMIN,
          text: uk.alerts.saveOnly(GROUP, [
            uk.alerts.problems.cannotDelete,
            uk.alerts.problems.notForum,
            uk.alerts.problems.protectedContent,
          ]),
        }),
      ]);
    } finally {
      await app.close();
    }
  });

  it('чат недоступний → режим «тільки збереження», polling усе одно працює', async () => {
    const telegram = new FakeTelegram()
      .on('getChatMember', () => {
        throw new FakeApiError(400, 'Bad Request: chat not found');
      })
      .on('getChat', () => {
        throw new FakeApiError(400, 'Bad Request: chat not found');
      });
    const app = await startWith(telegram);
    try {
      expect(app.get(BotService).saveOnly).toBe(true);
      expect(telegram.callsOf('sendMessage')[0]?.payload.text).toBe(
        uk.alerts.saveOnly(GROUP, [uk.alerts.problems.unreachable]),
      );
    } finally {
      await app.close();
    }
  });

  it('зупинка застосунку зупиняє polling і підтверджує offset', async () => {
    const telegram = new FakeTelegram();
    const app = await startWith(telegram);
    const bot = app.get(BotService);
    await app.close();

    expect(bot.isPolling()).toBe(false);
    const last = telegram.callsOf('getUpdates').at(-1);
    expect(last?.payload).toMatchObject({ limit: 1 });
  });
});
