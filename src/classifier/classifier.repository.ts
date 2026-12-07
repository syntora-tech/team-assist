import type { MoveSuggestionStatus } from '../generated/prisma/client';
import type { ClassifierTopic, NegativeExample } from './classifier.types';

export interface NewSuggestion {
  chatId: number;
  sourceThreadId: number | null;
  messageIds: readonly number[];
  authorId: number;
  predictedTopicId: number;
  confidence: number;
  reason: string;
  status: Extract<MoveSuggestionStatus, 'skipped' | 'pending'>;
  /** null для skipped: таку пропозицію не показують. */
  expiresAt: Date | null;
}

/** Усе, що класифікатор читає й пише в БД. */
export interface ClassifierRepository {
  /** `chats.paused`; чату без рядка – false. */
  isPaused(chatId: number): Promise<boolean>;
  topics(chatId: number): Promise<ClassifierTopic[]>;
  /** Остання пропозиція бота автору в цьому чаті: будь-який статус, крім skipped; без ручного /move. */
  lastSuggestionAt(chatId: number, authorId: number): Promise<Date | null>;
  /** Тексти до `limit` повідомлень топіка перед `beforeMessageId`, від старших до новіших. */
  recentTexts(
    chatId: number,
    threadId: number | null,
    beforeMessageId: number,
    limit: number,
  ): Promise<string[]>;
  /** Останні `dismissed` цього чату з текстом першого повідомлення. */
  negativeExamples(chatId: number, limit: number): Promise<NegativeExample[]>;
  /** Повідомлення бота з нагадуванням цього чату (`reminders.bot_message_id`), крім `proposed`. */
  isReminderMessage(chatId: number, messageId: number): Promise<boolean>;
  /** id нової пропозиції. */
  createSuggestion(suggestion: NewSuggestion): Promise<string>;
}

/** `move_suggestions.reason` ручного /move (T08). */
export const MANUAL_MOVE_REASON = 'manual';

export const CLASSIFIER_REPOSITORY = Symbol('CLASSIFIER_REPOSITORY');
