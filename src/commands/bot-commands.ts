import {
  Inject,
  Injectable,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import type { Bot } from 'grammy';
import type { BotCommand } from 'grammy/types';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';

import { uk } from '../i18n/uk';
import { TELEGRAM_BOT } from '../telegram/bot.tokens';
import { errorCode } from '../telegram/errors';

const { menu } = uk.commands;

/** Меню для всіх учасників груп. */
export const MEMBER_COMMANDS: readonly BotCommand[] = [
  { command: 'move', description: menu.move },
  { command: 'remind', description: menu.remind },
  { command: 'todo', description: menu.todo },
  { command: 'tz', description: menu.tz },
  { command: 'delivery', description: menu.delivery },
  { command: 'digest', description: menu.digest },
  { command: 'help', description: menu.help },
];

/** Меню адмінів: Telegram показує лише найконкретніший scope, тож тут і команди для всіх. */
export const ADMIN_COMMANDS: readonly BotCommand[] = [
  ...MEMBER_COMMANDS,
  { command: 'topics', description: menu.topics },
  { command: 'bot', description: menu.bot },
];

/** setMyCommands на старті. Не блокує старт: збій лише в логах. */
@Injectable()
export class BotCommandsMenu implements OnApplicationBootstrap, OnModuleDestroy {
  private publishing: Promise<void> | undefined;

  constructor(
    @Inject(TELEGRAM_BOT) private readonly bot: Pick<Bot, 'api'>,
    @InjectPinoLogger(BotCommandsMenu.name) private readonly logger: PinoLogger,
  ) {}

  onApplicationBootstrap(): void {
    this.publishing = this.publish();
  }

  async onModuleDestroy(): Promise<void> {
    await this.publishing;
  }

  private async publish(): Promise<void> {
    try {
      await this.bot.api.setMyCommands([...MEMBER_COMMANDS], {
        scope: { type: 'all_group_chats' },
      });
      await this.bot.api.setMyCommands([...ADMIN_COMMANDS], {
        scope: { type: 'all_chat_administrators' },
      });
    } catch (error) {
      this.logger.warn({ code: errorCode(error) }, 'setMyCommands failed');
    }
  }
}
