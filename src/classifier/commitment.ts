/** Обіцянка з `classify_message`: хто, що і коли – як у тексті. */
export interface Commitment {
  who: string;
  what: string;
  when: string;
  /** IANA-зона, якщо її явно названо у фразі («о 13 за Берліном»); інакше зона автора. */
  timezone?: string | null;
}

/** Синк («сінканемося», «созвонимося» …): нагадування автору «синк з @…» (T19). */
export interface SyncCommitment {
  /** Автор повідомлення, на яке відповіли. */
  replyToAuthorId: number | null;
  /** Перший `@username` у тексті – якщо це не реплай. */
  username: string | null;
}

/**
 * Пропозиція чи питання до іншої людини (T19.2): адресат – перший `@username` у тексті,
 * інакше автор повідомлення, на яке відповіли. Хто це в чаті, вирішує `CommitmentHandler`.
 */
export interface ConsentAddressee {
  username: string | null;
  replyToAuthorId: number | null;
}

/** Обіцянка з повідомлення, що пройшло фільтр класифікатора. */
export interface DetectedCommitment {
  chatId: number;
  /** null – General. */
  threadId: number | null;
  /** Повідомлення, до якого прив'язується нагадування (для альбому – перша частина). */
  messageId: number;
  authorId: number;
  /** Прапорець поточного топіка: з `llm_excluded` парсер часу працює без LLM. */
  llmExcluded: boolean;
  commitment: Commitment;
  /** null – звичайна обіцянка. */
  sync: SyncCommitment | null;
  /** Пропозиція іншій людині (T19.2): нагадування лише після її згоди. null – як у T19. */
  addressee?: ConsentAddressee | null;
  now: Date;
}

export const COMMITMENT_HANDLER = Symbol('COMMITMENT_HANDLER');

/** Автодетект обіцянок (T13). Реалізація – `AutoRemindersService`. */
export interface CommitmentHandler {
  /**
   * Нагадування `proposed` з `origin = 'auto'`, якщо `when` – конкретні дата й час
   * у майбутньому і для цього повідомлення ще немає пропозиції. Інакше null і нічого в БД.
   */
  prepare(detected: DetectedCommitment): Promise<string | null>;
  /** Окреме повідомлення «⏰ Нагадати …?» з [Так] [Ні] реплаєм на повідомлення. */
  show(reminderId: string): Promise<void>;
  /** Пропозицію не вдалося показати: `proposed` → `cancelled` одразу, без очікування 2 год. */
  discard(reminderId: string): Promise<void>;
}

/** Повідомлення, яке може бути відповіддю на пропозицію (T19.2). */
export interface ConsentCandidate {
  chatId: number;
  threadId: number | null;
  messageId: number;
  authorId: number;
  text: string;
  /** null – не реплай. */
  replyToMessageId: number | null;
  now: Date;
}

export const CONSENT_HANDLER = Symbol('CONSENT_HANDLER');

/** Згода, відмова чи контрпропозиція на пропозицію T19.2. Реалізація – `ConsentService`. */
export interface ConsentHandler {
  /** true – повідомлення – відповідь на пропозицію і далі в класифікатор не йде. */
  onMessage(candidate: ConsentCandidate): Promise<boolean>;
}
