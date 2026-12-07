import { type DynamicModule, Module } from '@nestjs/common';
import { LoggerModule } from 'nestjs-pino';

import { AdminModule } from './admin/admin.module';
import { ClassifierModule } from './classifier/classifier.module';
import { CommandsModule } from './commands/commands.module';
import type { Env } from './config/env';
import { EnvModule } from './config/env.module';
import { TopicsModule } from './config/topics.module';
import { PrismaModule } from './db/prisma.module';
import { HealthModule } from './health/health.module';
import { IngestModule } from './ingest/ingest.module';
import type { LlmClient } from './llm/llm-client';
import { LlmClientOverrideModule, LlmModule } from './llm/llm.module';
import { MaintenanceModule } from './maintenance/maintenance.module';
import { MembersModule } from './members/members.module';
import { MoveModule } from './move/move.module';
import { PgBossSchemaOverrideModule } from './reminders/jobs';
import { RemindersModule } from './reminders/reminders.module';
import { BotModule, type BotModuleOptions } from './telegram/bot.module';

export interface AppOptions {
  /** Підміна Bot API – лише для тестів. */
  telegramTransformer?: BotModuleOptions['transformer'];
  /** Підміна клієнта Claude API – лише для тестів. */
  llmClient?: LlmClient;
  /** Інша схема pg-boss – лише для тестів. */
  pgBossSchema?: string;
}

@Module({})
export class AppModule {
  static forRoot(env: Env, options: AppOptions = {}): DynamicModule {
    return {
      module: AppModule,
      imports: [
        EnvModule.forRoot(env),
        LoggerModule.forRoot({
          pinoHttp: {
            level: env.LOG_LEVEL,
            // HTTP – лише /health; логувати кожен запит не потрібно.
            autoLogging: false,
            redact: ['req.headers.authorization', 'req.headers.cookie'],
          },
        }),
        LlmClientOverrideModule.forRoot(options.llmClient ?? null),
        PgBossSchemaOverrideModule.forRoot(options.pgBossSchema ?? null),
        PrismaModule,
        MembersModule,
        TopicsModule,
        HealthModule,
        BotModule.forRoot({ transformer: options.telegramTransformer }),
        IngestModule,
        LlmModule,
        ClassifierModule,
        MoveModule,
        RemindersModule,
        CommandsModule,
        AdminModule,
        MaintenanceModule,
      ],
    };
  }
}
