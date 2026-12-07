import { Inject, Injectable } from '@nestjs/common';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';

import type { Env } from '../config/env';
import { ENV } from '../config/env.module';
import { LlmService } from '../llm/llm.service';
import { BotService } from '../telegram/bot.service';
import { CLASSIFIER_REPOSITORY, type ClassifierRepository } from './classifier.repository';
import type { ClassifierMessage } from './classifier.types';
import {
  CONTEXT_MESSAGES,
  classifyWithLlm,
  detectCommitmentWithLlm,
  NEGATIVE_EXAMPLES,
} from './classify';
import {
  type Commitment,
  type ConsentAddressee,
  CONSENT_HANDLER,
  type ConsentHandler,
  COMMITMENT_HANDLER,
  type CommitmentHandler,
  type DetectedCommitment,
  type SyncCommitment,
} from './commitment';
import { decide, type Decision } from './decision';
import { isProposal } from '../reminders/consent-words';
import { detectTimeMarkers, explicitRemindArgs, isSync } from '../reminders/time-markers';
import { prefilterCommon, prefilterMessage, type SkipReason, shouldClassify } from './prefilter';
import { SuggestionEvents } from './suggestion-events';

export type ClassifierOutcome =
  | { status: 'filtered'; reason: SkipReason | 'unknown_topic' | 'invalid' }
  | { status: 'no_answer' }
  | { status: 'none'; why: Extract<Decision, { action: 'none' }>['why'] }
  | { status: 'skipped' | 'pending'; suggestionId: string }
  /** Відповідь на пропозицію іншої людини (T19.2): згода, відмова чи контрпропозиція. */
  | { status: 'consent' }
  /** Перенесення відфільтровано (`reason`), але повідомлення з маркером часу перевірено на обіцянку. */
  | { status: 'commitment'; reason: SkipReason; reminderId: string | null };

/** Причини, які зупиняють лише перенесення: обіцянки з маркером часу йдуть далі (T19). */
const MOVE_ONLY_SKIPS: ReadonlySet<SkipReason> = new Set(['reply', 'short', 'cooldown']);

const USERNAME_IN_TEXT = /(?<![\p{L}\p{N}_])@([A-Za-z0-9_]{4,32})(?![A-Za-z0-9_])/u;

/** Синк – кого згадати: автора повідомлення, на яке відповіли, або перший `@username`. */
function syncOf(message: ClassifierMessage): SyncCommitment | null {
  if (message.text === null || !isSync(message.text)) {
    return null;
  }
  // Реплай на власне повідомлення – не «синк з собою»: шукаємо @username у тексті.
  if (message.replyToAuthorId !== null && message.replyToAuthorId !== message.authorId) {
    return { replyToAuthorId: message.replyToAuthorId, username: null };
  }
  return { replyToAuthorId: null, username: USERNAME_IN_TEXT.exec(message.text)?.[1] ?? null };
}

/**
 * Пропозиція чи питання до іншої людини (T19.2): «?» або слово-пропозиція і адресат –
 * перший `@username`, інакше автор повідомлення, на яке відповіли (не сам автор).
 */
function addresseeOf(message: ClassifierMessage): ConsentAddressee | null {
  if (message.text === null || !isProposal(message.text)) {
    return null;
  }
  const username = USERNAME_IN_TEXT.exec(message.text)?.[1] ?? null;
  if (username !== null) {
    return { username, replyToAuthorId: null };
  }
  if (message.replyToAuthorId !== null && message.replyToAuthorId !== message.authorId) {
    return { username: null, replyToAuthorId: message.replyToAuthorId };
  }
  return null;
}

/** Час для тестів. */
export const CLASSIFIER_CLOCK = Symbol('CLASSIFIER_CLOCK');
export type Clock = () => Date;

/**
 * prefilter → контекст → LLM → таблиця рішень → `move_suggestions` → `suggestion.created`.
 * Обіцянка з тієї ж відповіді (T13) – нагадування `proposed`: кнопкою в пропозиції перенесення
 * або окремим повідомленням, якщо перенесення не пропонуємо. Обіцянку шукаємо лише в тексті
 * з маркером часу; реплай, короткий текст і cooldown її не блокують – тоді окремий виклик
 * `detect_commitment` (T19).
 * Невдача LLM (null) – нічого не відбувається. Тексти повідомлень у лог не потрапляють.
 */
@Injectable()
export class ClassifierService {
  constructor(
    @Inject(CLASSIFIER_REPOSITORY) private readonly repo: ClassifierRepository,
    private readonly llm: LlmService,
    private readonly events: SuggestionEvents,
    private readonly bot: BotService,
    @Inject(ENV) private readonly env: Env,
    @Inject(CLASSIFIER_CLOCK) private readonly now: Clock,
    @Inject(COMMITMENT_HANDLER) private readonly commitments: CommitmentHandler,
    @Inject(CONSENT_HANDLER) private readonly consents: ConsentHandler,
    @InjectPinoLogger(ClassifierService.name) private readonly logger: PinoLogger,
  ) {}

  async handle(message: ClassifierMessage): Promise<ClassifierOutcome> {
    const outcome = await this.run(message);
    this.logger.debug(
      { chatId: message.chatId, messageIds: message.messageIds, ...outcome },
      'message classified',
    );
    return outcome;
  }

  private async run(message: ClassifierMessage): Promise<ClassifierOutcome> {
    const common = prefilterCommon(message);
    if (!common.ok) {
      return { status: 'filtered', reason: common.skip };
    }
    const { chatId, threadId, authorId } = message;
    const firstId = message.messageIds[0];
    // Недосяжно після prefilterCommon; потрібно для звуження типів.
    if (authorId === null || firstId === undefined || message.text === null) {
      return { status: 'filtered', reason: 'invalid' };
    }
    // Згода, відмова чи контрпропозиція на пропозицію іншої людини (T19.2) – детерміновано.
    if (
      await this.consents.onMessage({
        chatId,
        threadId,
        messageId: firstId,
        authorId,
        text: message.text,
        replyToMessageId: message.replyToMessageId,
        now: this.now(),
      })
    ) {
      return { status: 'consent' };
    }
    if (explicitRemindArgs(message.text) !== null) {
      return { status: 'filtered', reason: 'explicit_remind' };
    }
    // Реплай на нагадування переносить його (T21): ні перенесення, ні обіцянки з нього.
    if (
      message.replyToBotMessageId !== null &&
      (await this.repo.isReminderMessage(chatId, message.replyToBotMessageId))
    ) {
      return { status: 'filtered', reason: 'reminder_reply' };
    }
    // Обіцянку шукаємо лише з детермінованим маркером часу (T19): без нього LLM не кличемо.
    const markers = detectTimeMarkers(message.text);
    const withTime = markers.time;
    const cheap = prefilterMessage(message);
    if (!cheap.ok && !withTime) {
      return { status: 'filtered', reason: cheap.skip };
    }

    const topics = await this.repo.topics(chatId);
    const current = topics.find((topic) => topic.threadId === threadId);
    if (!current) {
      return { status: 'filtered', reason: 'unknown_topic' };
    }
    const now = this.now();
    const [paused, lastSuggestionAt] = await Promise.all([
      this.repo.isPaused(chatId),
      this.repo.lastSuggestionAt(chatId, authorId),
    ]);
    const saveOnly = this.bot.isSaveOnly(chatId);
    // Ці правила однакові для перенесення й обіцянок: перевіряємо до правил лише перенесення.
    const blocked = current.llmExcluded
      ? 'llm_excluded'
      : paused
        ? 'paused'
        : saveOnly
          ? 'save_only'
          : null;
    if (blocked !== null) {
      return { status: 'filtered', reason: blocked };
    }
    const verdict = shouldClassify(message, {
      llmExcluded: current.llmExcluded,
      paused,
      saveOnly,
      lastSuggestionAt,
      cooldownMs: this.env.SUGGESTION_COOLDOWN_MIN * 60 * 1_000,
      now,
    });
    const detected = (commitment: Commitment): DetectedCommitment => ({
      chatId,
      threadId,
      messageId: firstId,
      authorId,
      llmExcluded: current.llmExcluded,
      // Зону від моделі беремо лише тоді, коли детектор бачить її у фразі: «з Берліна» – не зона.
      commitment: markers.zone ? commitment : { ...commitment, timezone: null },
      sync: syncOf(message),
      addressee: addresseeOf(message),
      now,
    });

    if (!verdict.ok) {
      // Реплай, короткий текст і cooldown стосуються лише перенесення (T19).
      if (!withTime || !MOVE_ONLY_SKIPS.has(verdict.skip)) {
        return { status: 'filtered', reason: verdict.skip };
      }
      const found = await detectCommitmentWithLlm(this.llm, {
        text: message.text,
        replyToText: message.replyToText,
      });
      const reminderId = found?.commitment
        ? await this.prepareCommitment(detected(found.commitment))
        : null;
      if (reminderId !== null) {
        await this.showCommitment(reminderId);
      }
      return { status: 'commitment', reason: verdict.skip, reminderId };
    }

    const [context, negatives] = await Promise.all([
      this.repo.recentTexts(chatId, threadId, firstId, CONTEXT_MESSAGES),
      this.repo.negativeExamples(chatId, NEGATIVE_EXAMPLES),
    ]);
    const answer = await classifyWithLlm(this.llm, {
      topics,
      current,
      text: message.text,
      context,
      negatives,
    });
    if (!answer) {
      return { status: 'no_answer' };
    }

    const reminderId =
      answer.commitment && withTime
        ? await this.prepareCommitment(detected(answer.commitment))
        : null;

    const decision = decide(answer, current, topics, this.env.MOVE_CONFIDENCE_THRESHOLD);
    if (decision.action !== 'pending' && reminderId !== null) {
      await this.showCommitment(reminderId);
    }
    if (decision.action === 'none') {
      return { status: 'none', why: decision.why };
    }
    const pending = decision.action === 'pending';
    let suggestionId: string;
    try {
      suggestionId = await this.repo.createSuggestion({
        chatId,
        sourceThreadId: threadId,
        messageIds: message.messageIds,
        authorId,
        predictedTopicId: decision.topic.id,
        confidence: answer.confidence,
        reason: answer.reason,
        status: decision.action,
        expiresAt: pending
          ? new Date(now.getTime() + this.env.SUGGESTION_TTL_MIN * 60 * 1_000)
          : null,
      });
    } catch (error) {
      // Кнопка [⏰ Нагадати] жила б лише в цій пропозиції.
      if (pending && reminderId !== null) {
        await this.commitments.discard(reminderId).catch(() => undefined);
      }
      throw error;
    }
    if (pending) {
      await this.events.emitCreated({
        suggestionId,
        chatId,
        threadId,
        messageIds: message.messageIds,
        topicKey: decision.topic.key,
        topicName: decision.topic.name,
        confidence: answer.confidence,
        reminderId,
      });
    }
    return { status: decision.action, suggestionId };
  }

  /** Збій автодетекту не має ламати класифікацію: лише рядок у лозі без тексту. */
  private async prepareCommitment(detected: DetectedCommitment): Promise<string | null> {
    try {
      return await this.commitments.prepare(detected);
    } catch (error) {
      this.logger.error(
        { chatId: detected.chatId, code: error instanceof Error ? error.name : 'unknown' },
        'commitment prepare failed',
      );
      return null;
    }
  }

  private async showCommitment(reminderId: string): Promise<void> {
    try {
      await this.commitments.show(reminderId);
    } catch (error) {
      this.logger.error(
        { reminderId, code: error instanceof Error ? error.name : 'unknown' },
        'commitment show failed',
      );
      // Без повідомлення пропозицію ніхто не побачить: не тримаємо її proposed ще 2 год.
      await this.commitments.discard(reminderId).catch(() => undefined);
    }
  }
}
