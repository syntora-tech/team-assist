import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { loadEnv } from '../../src/config/env';
import { PrismaService } from '../../src/db/prisma.service';
import { PrismaChatUsersRepository } from '../../src/reminders/prisma-chat-users.repository';
import { validRawEnv } from '../helpers/env';

const CHAT_ID = -1009100000010n;
const OTHER_CHAT_ID = -1009100000011n;
const MEMBER = 9_100_000_001n;
const STRANGER = 9_100_000_002n;
// T28: учасник лише з chat_members, вийшов після повідомлень, повернувся й написав знову.
const ADMIN_ONLY = 9_100_000_003n;
const LEFT = 9_100_000_004n;
const RETURNED = 9_100_000_005n;
const ALL_USERS = [MEMBER, STRANGER, ADMIN_ONLY, LEFT, RETURNED];

describe('PrismaChatUsersRepository', () => {
  const prisma = new PrismaService(loadEnv(validRawEnv()));
  const repo = new PrismaChatUsersRepository(prisma);

  async function cleanup(): Promise<void> {
    await prisma.message.deleteMany({ where: { chatId: { in: [CHAT_ID, OTHER_CHAT_ID] } } });
    await prisma.chat.deleteMany({ where: { id: { in: [CHAT_ID, OTHER_CHAT_ID] } } });
    await prisma.user.deleteMany({ where: { tgId: { in: ALL_USERS } } });
  }

  beforeAll(async () => {
    await cleanup();
    await prisma.chat.createMany({ data: [{ id: CHAT_ID }, { id: OTHER_CHAT_ID }] });
    await prisma.user.createMany({
      data: [
        { tgId: MEMBER, username: 'T10_Member' },
        { tgId: STRANGER, username: 't10_stranger' },
        { tgId: ADMIN_ONLY, username: 't28_marta', firstName: 'Марта' },
        { tgId: LEFT, username: 't28_left', firstName: 'Марта' },
        { tgId: RETURNED, username: 't28_back', firstName: 'Марта' },
      ],
    });
    const hourAgo = new Date(Date.now() - 60 * 60 * 1_000);
    const halfHourAgo = new Date(Date.now() - 30 * 60 * 1_000);
    await prisma.message.createMany({
      data: [
        { chatId: CHAT_ID, messageId: 1n, fromId: MEMBER, sentAt: new Date() },
        { chatId: OTHER_CHAT_ID, messageId: 1n, fromId: STRANGER, sentAt: new Date() },
        { chatId: CHAT_ID, messageId: 2n, fromId: LEFT, sentAt: hourAgo },
        { chatId: CHAT_ID, messageId: 3n, fromId: RETURNED, sentAt: hourAgo },
        { chatId: CHAT_ID, messageId: 4n, fromId: RETURNED, sentAt: new Date() },
      ],
    });
    await prisma.chatMember.createMany({
      data: [
        { chatId: CHAT_ID, userId: ADMIN_ONLY, source: 'admin' },
        // Учасник іншого чату – не учасник цього.
        { chatId: OTHER_CHAT_ID, userId: STRANGER, source: 'join' },
        { chatId: CHAT_ID, userId: LEFT, source: 'join', leftAt: halfHourAgo },
        { chatId: CHAT_ID, userId: RETURNED, source: 'join', leftAt: halfHourAgo },
      ],
    });
  });

  afterAll(async () => {
    await cleanup();
    await prisma.$disconnect();
  });

  it('знаходить учасника чату без урахування регістру', async () => {
    expect(await repo.findByUsername(CHAT_ID, 't10_member')).toEqual({
      tgId: MEMBER,
      username: 'T10_Member',
    });
  });

  it('не знаходить користувача, який пише лише в іншому чаті, і невідомий username', async () => {
    expect(await repo.findByUsername(CHAT_ID, 't10_stranger')).toBeNull();
    expect(await repo.findByUsername(CHAT_ID, 't10_nobody')).toBeNull();
  });

  describe('T28: учасники з chat_members', () => {
    it('учасник лише через chat_members (адмін, що не писав)', async () => {
      expect(await repo.findByUsername(CHAT_ID, 'T28_MARTA')).toEqual({
        tgId: ADMIN_ONLY,
        username: 't28_marta',
      });
      expect(await repo.isMember(CHAT_ID, ADMIN_ONLY)).toBe(true);
    });

    it('рядок з left_at – не учасник, навіть з давнішими повідомленнями', async () => {
      expect(await repo.findByUsername(CHAT_ID, 't28_left')).toBeNull();
      expect(await repo.isMember(CHAT_ID, LEFT)).toBe(false);
    });

    it('повідомлення після виходу знову робить учасником', async () => {
      expect(await repo.isMember(CHAT_ID, RETURNED)).toBe(true);
      expect((await repo.findByUsername(CHAT_ID, 't28_back'))?.tgId).toBe(RETURNED);
    });

    it('рядок в іншому чаті не робить учасником цього', async () => {
      expect(await repo.isMember(CHAT_ID, STRANGER)).toBe(false);
    });

    it('findByFirstName бачить учасників з обох джерел і не бачить тих, хто вийшов', async () => {
      expect(await repo.findByFirstName(CHAT_ID, 'марта')).toEqual([ADMIN_ONLY, RETURNED]);
    });

    it('knownByUsername – будь-хто з users, без перевірки членства', async () => {
      expect(await repo.knownByUsername('t28_left')).toEqual([
        { tgId: LEFT, username: 't28_left' },
      ]);
    });
  });
});
