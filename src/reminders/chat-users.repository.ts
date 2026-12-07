export const CHAT_USERS_REPOSITORY = Symbol('CHAT_USERS_REPOSITORY');

export interface ChatUser {
  tgId: bigint;
  username: string;
}

export interface ChatUsersRepository {
  /**
   * Учасник чату з таким username (без `@`, без урахування регістру) або null.
   * Учасник (T28) – користувач з `users`, що має повідомлення в цьому чаті або рядок
   * `chat_members` без `left_at`; вихід з чату скасовує членство з давніших повідомлень.
   */
  findByUsername(chatId: bigint, username: string): Promise<ChatUser | null>;
  /** Учасники чату з таким `first_name` (без урахування регістру) – id (T19). */
  findByFirstName(chatId: bigint, firstName: string): Promise<bigint[]>;
  /** Чи користувач – учасник чату (T19.2, джерела – як у findByUsername). */
  isMember(chatId: bigint, tgId: bigint): Promise<boolean>;
}
