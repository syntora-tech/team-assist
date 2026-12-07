import type { Env } from '../config/env';
import type { AdminRights } from './admin-rights.service';

/** Адмін у приваті: з ADMIN_TG_IDS або адмін хоча б однієї групи з ALLOWED_CHAT_IDS. */
export async function isPrivateAdmin(
  rights: Pick<AdminRights, 'isAdmin'>,
  env: Pick<Env, 'ADMIN_TG_IDS' | 'ALLOWED_CHAT_IDS'>,
  userId: number,
): Promise<boolean> {
  if (env.ADMIN_TG_IDS.includes(userId)) {
    return true;
  }
  for (const chatId of env.ALLOWED_CHAT_IDS) {
    if (await rights.isAdmin(chatId, userId)) {
      return true;
    }
  }
  return false;
}
