import type { User } from 'grammy/types';
import { afterAll, describe, expect, it } from 'vitest';

import { loadEnv } from '../../src/config/env';
import { PrismaService } from '../../src/db/prisma.service';
import { uk } from '../../src/i18n/uk';
import { BotService } from '../../src/telegram/bot.service';
import { createTestApp } from '../helpers/app';
import { validRawEnv } from '../helpers/env';
import { BOT_ID, BOT_USER, FakeTelegram, groupMessage } from '../helpers/fake-telegram';

const GROUP = -1007161616161;
const ENV_ADMIN: User = { id: 7401, is_bot: false, first_name: 'Адмін з env' };
const GROUP_ADMIN: User = { id: 7402, is_bot: false, first_name: 'Адмін групи' };
const MEMBER: User = { id: 7403, is_bot: false, first_name: 'Учасник' };
const USERS = [ENV_ADMIN, GROUP_ADMIN, MEMBER].map((u) => BigInt(u.id));

let botCanDelete = true;

function chatMember(p: Record<string, unknown>): unknown {
  if (p.user_id === BOT_ID) {
    return botCanDelete
      ? { status: 'administrator', user: BOT_USER, can_delete_messages: true }
      : { status: 'member', user: BOT_USER };
  }
  const admin = p.user_id === GROUP_ADMIN.id;
  return { status: admin ? 'administrator' : 'member', user: admin ? GROUP_ADMIN : MEMBER };
}

function privateCommand(from: User, text: string) {
  return {
    message: {
      message_id: 1,
      date: Math.floor(Date.now() / 1000),
      chat: { id: from.id, type: 'private', first_name: from.first_name },
      from,
      text,
      entities: [{ type: 'bot_command', offset: 0, length: text.split(' ')[0]?.length ?? 0 }],
    },
  };
}

async function start() {
  const telegram = new FakeTelegram().on('getChatMember', chatMember);
  const { app } = await createTestApp(
    { ALLOWED_CHAT_IDS: String(GROUP), ADMIN_TG_IDS: String(ENV_ADMIN.id) },
    telegram,
  );
  await app.init();
  await telegram.waitForPolling();
  return { app, telegram };
}

describe('/stats у приваті', { timeout: 15_000 }, () => {
  afterAll(async () => {
    const prisma = new PrismaService(loadEnv(validRawEnv()));
    await prisma.user.deleteMany({ where: { tgId: { in: USERS } } });
    await prisma.$disconnect();
  });

  it('адмін з ADMIN_TG_IDS і адмін групи отримують цифри за 7 днів, решта – звичайну фразу', async () => {
    botCanDelete = true;
    const { app, telegram } = await start();
    try {
      // Два оновлення з топіка поза конфігом: TopicGate їх відкидає і рахує.
      telegram.push(
        { message: groupMessage({ chatId: GROUP, threadId: 99, text: 'NDA', from: MEMBER }) },
        { message: groupMessage({ chatId: GROUP, threadId: 99, text: 'рейт', from: MEMBER }) },
      );
      await telegram.drain();
      telegram.push(
        privateCommand(ENV_ADMIN, '/stats'),
        privateCommand(GROUP_ADMIN, '/stats'),
        privateCommand(MEMBER, '/stats'),
      );
      await telegram.drain();

      const sent = telegram.callsOf('sendMessage').map((call) => call.payload);
      const header = uk.metrics.header(7, '', '').split(' (')[0] ?? '';
      expect(sent).toEqual([
        expect.objectContaining({ chat_id: ENV_ADMIN.id }),
        expect.objectContaining({ chat_id: GROUP_ADMIN.id }),
        expect.objectContaining({ chat_id: MEMBER.id, text: uk.privateOnly }),
      ]);
      expect(String(sent[0]?.text).startsWith(header)).toBe(true);
      expect(String(sent[1]?.text).startsWith(header)).toBe(true);
      expect(String(sent[0]?.text)).toContain(uk.metrics.tokensHeader);
      expect(String(sent[0]?.text).endsWith(uk.metrics.ignoredUpdates(2))).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('інші команди в приваті – як і раніше одна фраза', async () => {
    const { app, telegram } = await start();
    try {
      telegram.push(privateCommand(ENV_ADMIN, '/start'));
      await telegram.drain();
      expect(telegram.callsOf('sendMessage').map((call) => call.payload)).toEqual([
        expect.objectContaining({ chat_id: ENV_ADMIN.id, text: uk.privateOnly }),
      ]);
    } finally {
      await app.close();
    }
  });
});

describe('щогодинна перевірка прав бота', { timeout: 15_000 }, () => {
  it('алерт лише при зміні: втрата права, без змін – тиша, відновлення', async () => {
    botCanDelete = true;
    const { app, telegram } = await start();
    const bot = app.get(BotService);
    const alerts = () =>
      telegram
        .callsOf('sendMessage')
        .filter((call) => call.payload.chat_id === ENV_ADMIN.id)
        .map((call) => call.payload.text);
    try {
      expect(bot.isSaveOnly(GROUP)).toBe(false);

      await bot.recheckChats();
      expect(alerts()).toEqual([]);

      botCanDelete = false;
      await bot.recheckChats();
      expect(bot.isSaveOnly(GROUP)).toBe(true);
      expect(alerts()).toEqual([uk.alerts.saveOnly(GROUP, [uk.alerts.problems.cannotDelete])]);

      await bot.recheckChats();
      expect(alerts()).toHaveLength(1);

      botCanDelete = true;
      await bot.recheckChats();
      expect(bot.isSaveOnly(GROUP)).toBe(false);
      expect(alerts()).toEqual([
        uk.alerts.saveOnly(GROUP, [uk.alerts.problems.cannotDelete]),
        uk.alerts.chatRestored(GROUP),
      ]);
    } finally {
      await app.close();
    }
  });

  it('увімкнули «Restrict saving content» → алерт', async () => {
    botCanDelete = true;
    const { app, telegram } = await start();
    try {
      telegram.on('getChat', (p) => ({
        id: p.chat_id,
        type: 'supergroup',
        title: 'Тестова',
        is_forum: true,
        has_protected_content: true,
      }));
      await app.get(BotService).recheckChats();
      expect(telegram.callsOf('sendMessage').map((call) => call.payload.text)).toEqual([
        uk.alerts.saveOnly(GROUP, [uk.alerts.problems.protectedContent]),
      ]);
    } finally {
      await app.close();
    }
  });
});
