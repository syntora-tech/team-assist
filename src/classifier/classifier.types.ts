/** Повідомлення (або альбом) у тому вигляді, з яким працює класифікатор. */
export interface ClassifierMessage {
  chatId: number;
  /** null – General. */
  threadId: number | null;
  /** Усі частини: для альбому – кожне повідомлення, за зростанням. */
  messageIds: number[];
  /** null – повідомлення без автора (від імені каналу тощо). */
  authorId: number | null;
  authorIsBot: boolean;
  /** Службове повідомлення: ні тексту, ні медіа. */
  isService: boolean;
  isCommand: boolean;
  isEdit: boolean;
  isReply: boolean;
  /** Явний реплай: автор повідомлення, на яке відповіли (T19, синки). */
  replyToAuthorId: number | null;
  /** Явний реплай: id повідомлення, на яке відповіли (T19.2, згода реплаєм). */
  replyToMessageId: number | null;
  /** Явний реплай: текст повідомлення, на яке відповіли, – контекст для пошуку обіцянки. */
  replyToText: string | null;
  /** Явний реплай на повідомлення бота: його id (T21, реплай на нагадування). */
  replyToBotMessageId: number | null;
  /** Текст або підпис медіа. */
  text: string | null;
  hasMedia: boolean;
  mediaGroupId: string | null;
}

/** Топік чату з таблиці `topics`. */
export interface ClassifierTopic {
  id: number;
  key: string;
  name: string;
  description: string;
  /** null – General. */
  threadId: number | null;
  isGeneral: boolean;
  llmExcluded: boolean;
}

/** Приклад «Залишити»: модель запропонувала topicKey, а людина не погодилась. */
export interface NegativeExample {
  text: string;
  topicKey: string;
}
