import {
  Inject,
  Injectable,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { type Bot, Composer, type Context, type MiddlewareFn } from 'grammy';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';

import type { Env } from '../config/env';
import { ENV } from '../config/env.module';
import { uk } from '../i18n/uk';
import { IngestService } from '../ingest/ingest.service';
import { AlertsService } from '../admin/alerts.service';
import { ChatMembersService } from '../members/chat-members.service';
import { MembershipTracker } from '../members/membership-tracker';
import { TELEGRAM_BOT } from './bot.tokens';
import { ChatGate } from './middlewares/chat-gate';
import { errorCode } from './errors';
import { TopicGate } from './middlewares/topic-gate';

export const ALLOWED_UPDATES = [
  'message',
  'edited_message',
  'callback_query',
  'my_chat_member',
  // Згода реакцією на пропозицію (T19.2). Без тексту; TopicGate пропускає лише реакції
  // на повідомлення, що вже є в журналі.
  'message_reaction',
  // Вступи й виходи учасників (T28). Telegram шле їх, лише коли бот адмін.
  'chat_member',
] as const;

type Problem = keyof typeof uk.alerts.problems;
// grammY типізує AbortSignal через власний shim; у рантаймі це той самий AbortSignal Node.
type Signal = Parameters<Bot['init']>[0];

/**
 * Long polling і ланцюжок middleware:
 * allowlist чатів → вступи й виходи (T28) → allowlist топіків → ingest → routes (класифікатор, команди – наступні задачі).
 */
@Injectable()
export class BotService implements OnApplicationBootstrap, OnModuleDestroy {
  /** Обробники після ingest. Модулі реєструють їх до старту застосунку. */
  readonly routes = new Composer<Context>();

  private readonly saveOnlyChats = new Set<number>();
  /** Проблеми чату з останньої перевірки через кому; '' – усе гаразд. */
  private readonly chatStates = new Map<number, string>();
  private readonly abort = new AbortController();
  private launching: Promise<void> | undefined;
  private polling: Promise<void> | undefined;
  private adminsSync: Promise<void> | undefined;
  private readonly startHooks: (() => Promise<void>)[] = [];
  private afterStart: Promise<void> | undefined;

  constructor(
    @Inject(TELEGRAM_BOT) private readonly bot: Bot,
    @Inject(ENV) private readonly env: Env,
    chatGate: ChatGate,
    topicGate: TopicGate,
    private readonly ingest: IngestService,
    private readonly alerts: AlertsService,
    private readonly members: ChatMembersService,
    membership: MembershipTracker,
    @InjectPinoLogger(BotService.name) private readonly logger: PinoLogger,
  ) {
    bot.use(
      chatGate.middleware,
      membership.middleware,
      topicGate.middleware,
      this.ingestMiddleware,
      this.routes,
    );
    bot.catch((error) => {
      // Лише ідентифікатор оновлення і код – без тексту повідомлення.
      this.logger.error(
        { updateId: error.ctx.update.update_id, code: errorCode(error.error) },
        'update handling failed',
      );
    });
  }

  /** Хоча б один чат не пройшов перевірки на старті: перенесення там вимкнене. */
  get saveOnly(): boolean {
    return this.saveOnlyChats.size > 0;
  }

  isSaveOnly(chatId: number): boolean {
    return this.saveOnlyChats.has(chatId);
  }

  /**
   * Дія після старту polling (T29: «Що нового»). Модулі реєструють її до старту застосунку;
   * хуки йдуть по черзі у фоні, збій одного – лише лог.
   */
  onPollingStarted(hook: () => Promise<void>): void {
    this.startHooks.push(hook);
  }

  /** Старт і хуки після нього завершилися (або старт не вдався). Для тестів і зупинки. */
  async started(): Promise<void> {
    await this.launching;
    await this.afterStart;
  }

  isPolling(): boolean {
    return this.bot.isRunning();
  }

  onApplicationBootstrap(): void {
    // Не блокуємо старт HTTP: /health покаже not_started, доки polling не почнеться.
    this.launching = this.launch();
  }

  async onModuleDestroy(): Promise<void> {
    this.abort.abort();
    await this.launching;
    await this.afterStart;
    if (this.bot.isRunning()) {
      await this.bot.stop();
    }
    // Чекаємо, доки дообробиться поточна пачка оновлень.
    await this.polling;
    await this.adminsSync?.catch(() => undefined);
  }

  private readonly ingestMiddleware: MiddlewareFn = async (ctx, next) => {
    const message = ctx.message ?? ctx.editedMessage;
    if (message) {
      await this.ingest.ingest(message);
    }
    await next();
  };

  private async launch(): Promise<void> {
    const signal = this.abort.signal;
    try {
      await this.bot.init(signal as Signal);
      await this.checkChats(signal);
    } catch (error) {
      if (!signal.aborted) {
        this.logger.error({ code: errorCode(error) }, 'bot start failed');
      }
      return;
    }
    if (signal.aborted) {
      return;
    }
    this.polling = this.bot
      .start({ allowed_updates: ALLOWED_UPDATES })
      .catch(async (error: unknown) => {
        this.logger.error({ code: errorCode(error) }, 'polling stopped');
        await this.alerts.send('polling_stopped', uk.alerts.pollingStopped);
      });
    this.logger.info({ botId: this.bot.botInfo.id }, 'polling started');
    void this.syncAdmins().catch((error: unknown) => {
      this.logger.error({ code: errorCode(error) }, 'admins sync failed');
    });
    this.afterStart = this.runStartHooks(signal);
  }

  private async runStartHooks(signal: AbortSignal): Promise<void> {
    for (const hook of this.startHooks) {
      if (signal.aborted) {
        return;
      }
      try {
        await hook();
      } catch (error) {
        this.logger.error({ code: errorCode(error) }, 'start hook failed');
      }
    }
  }

  /**
   * Щогодинна перевірка прав і `has_protected_content` (T14). Алерт – лише коли набір проблем
   * чату змінився з попередньої перевірки, зокрема коли все відновилося.
   */
  async recheckChats(): Promise<void> {
    if (!this.bot.isInited() || this.abort.signal.aborted) {
      return;
    }
    await this.checkChats(this.abort.signal, true);
    await this.syncAdmins();
  }

  /** getChatMember(bot) → can_delete_messages; getChat → is_forum і без has_protected_content. */
  private async checkChats(signal: AbortSignal, onlyChanges = false): Promise<void> {
    for (const chatId of this.env.ALLOWED_CHAT_IDS) {
      const problems = await this.chatProblems(chatId, signal);
      const state = problems.join(',');
      const previous = this.chatStates.get(chatId);
      this.chatStates.set(chatId, state);
      if (problems.length === 0) {
        this.saveOnlyChats.delete(chatId);
        if (onlyChanges && previous !== undefined && previous !== '') {
          this.logger.info({ chatId }, 'chat check passed again, full mode');
          await this.alerts.send(`chat_restored:${chatId}`, uk.alerts.chatRestored(chatId));
        }
        continue;
      }
      this.saveOnlyChats.add(chatId);
      if (onlyChanges && previous === state) {
        continue;
      }
      this.logger.warn({ chatId, problems }, 'chat check failed, save-only mode');
      await this.alerts.send(
        `save_only:${chatId}:${state}`,
        uk.alerts.saveOnly(
          chatId,
          problems.map((problem) => uk.alerts.problems[problem]),
        ),
      );
    }
  }

  /**
   * Адміни-люди всіх чатів → `users` і `chat_members` (source admin), T28: Bot API не віддає
   * список учасників, тож адміни – єдині, кого бот знає без їхніх повідомлень. Іде після
   * перевірки чатів на старті (у фоні, не затримуючи polling) і щогодини. Збій – лише лог:
   * режим чату від цього не залежить.
   */
  syncAdmins(): Promise<void> {
    const signal = this.abort.signal;
    const previous = (this.adminsSync ?? Promise.resolve()).catch(() => undefined);
    this.adminsSync = previous.then(async () => {
      for (const chatId of this.env.ALLOWED_CHAT_IDS) {
        if (signal.aborted) {
          return;
        }
        await this.syncChatAdmins(chatId, signal);
      }
    });
    return this.adminsSync;
  }

  private async syncChatAdmins(chatId: number, signal: AbortSignal): Promise<void> {
    try {
      const admins = await this.bot.api.getChatAdministrators(chatId, undefined, signal as Signal);
      for (const admin of admins) {
        if (!admin.user.is_bot) {
          await this.members.present(chatId, admin.user, 'admin');
        }
      }
    } catch (error) {
      if (signal.aborted) {
        return;
      }
      this.logger.warn({ chatId, code: errorCode(error) }, 'admins sync failed');
    }
  }

  private async chatProblems(chatId: number, signal: AbortSignal): Promise<Problem[]> {
    const problems: Problem[] = [];
    try {
      const member = await this.bot.api.getChatMember(
        chatId,
        this.bot.botInfo.id,
        signal as Signal,
      );
      const canDelete =
        member.status === 'creator' ||
        (member.status === 'administrator' && member.can_delete_messages);
      if (!canDelete) {
        problems.push('cannotDelete');
      }
      const chat = await this.bot.api.getChat(chatId, signal as Signal);
      if (chat.type !== 'supergroup' || chat.is_forum !== true) {
        problems.push('notForum');
      }
      if (chat.has_protected_content === true) {
        problems.push('protectedContent');
      }
    } catch (error) {
      if (signal.aborted) {
        throw error;
      }
      this.logger.warn({ chatId, code: errorCode(error) }, 'chat check request failed');
      return ['unreachable'];
    }
    return problems;
  }
}
