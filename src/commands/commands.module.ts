import { Module, type OnModuleInit } from '@nestjs/common';

import { TopicsModule } from '../config/topics.module';
import { MoveModule } from '../move/move.module';
import { RemindersModule } from '../reminders/reminders.module';
import { BotService } from '../telegram/bot.service';
import { AdminCommands } from './admin.cmd';
import { BotCommandsMenu } from './bot-commands';
import { ConsentCommand } from './consent.cmd';
import { DeliveryCommand } from './delivery.cmd';
import { DigestCommand } from './digest.cmd';
import { Greeter } from './greeting';
import { HelpCommand } from './help.cmd';
import { Introducer } from './intro';
import { MorningDigest } from './morning-digest';
import { MoveCommand } from './move.cmd';
import { RemindCommand } from './remind.cmd';
import { ReminderDelivery } from './reminder-delivery';
import { StatsCommand } from './stats.cmd';
import { TodoCommand } from './todo.cmd';
import { TzCommand } from './tz.cmd';
import { WhatsNewAnnouncer } from './whats-new';

// Команди після ingest: адмінкоманди й /tz – T09; /remind, /todo – T11; доставка нагадувань – T12;
// реакції-згода і [Скасувати] домовленості – T19.2; /move – T08; /stats у приваті – T14 (через ChatGate.onPrivate, повз ланцюжок груп);
// /help у групі й у приваті і тихе привітання нових учасників – T20; вступ бота – T20.1;
// /delivery і /start у приваті, доставка нагадувань в особисті – T23; /digest і ранковий дайджест – T24;
// «Що нового» після старту polling – T29.
// Сюди доходять лише оновлення з топіків config/topics.yaml: решту відкидає TopicGate.
// RemindCommand, TodoCommand, ReminderDelivery, MoveCommand, HelpCommand, Greeter і Introducer
// реєструються самі в onModuleInit.
@Module({
  imports: [MoveModule, RemindersModule, TopicsModule],
  providers: [
    AdminCommands,
    TzCommand,
    BotCommandsMenu,
    RemindCommand,
    TodoCommand,
    ReminderDelivery,
    ConsentCommand,
    MoveCommand,
    StatsCommand,
    HelpCommand,
    Greeter,
    Introducer,
    DeliveryCommand,
    DigestCommand,
    MorningDigest,
    WhatsNewAnnouncer,
  ],
})
export class CommandsModule implements OnModuleInit {
  constructor(
    private readonly bot: BotService,
    private readonly admin: AdminCommands,
    private readonly tz: TzCommand,
  ) {}

  onModuleInit(): void {
    this.admin.register(this.bot.routes);
    this.tz.register(this.bot.routes);
  }
}
