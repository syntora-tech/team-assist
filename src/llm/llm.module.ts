import { type DynamicModule, Global, Module } from '@nestjs/common';

import type { Env } from '../config/env';
import { ENV } from '../config/env.module';
import { LLM_ALERTS, LogLlmAlerts } from './llm-alerts';
import { LLM_CALLS_REPOSITORY } from './llm-calls.repository';
import { createAnthropicClient, LLM_CLIENT, type LlmClient } from './llm-client';
import { LlmService } from './llm.service';
import { PrismaLlmCallsRepository } from './prisma-llm-calls.repository';

/** Підміна клієнта Claude API для тестів застосунку. У проді – null. */
export const LLM_CLIENT_OVERRIDE = Symbol('LLM_CLIENT_OVERRIDE');

/** Клієнт для тестів без підміни: справжній Claude API у тестах заборонено. */
const forbiddenInTests: LlmClient = {
  createMessage: () => Promise.reject(new Error('У тестах Claude API підміняють через llmClient')),
};

export function createLlmClient(env: Env, override: LlmClient | null): LlmClient {
  if (override !== null) {
    return override;
  }
  if (process.env.NODE_ENV === 'test') {
    return forbiddenInTests;
  }
  return createAnthropicClient(env.ANTHROPIC_API_KEY);
}

@Global()
@Module({})
export class LlmClientOverrideModule {
  static forRoot(client: LlmClient | null): DynamicModule {
    return {
      module: LlmClientOverrideModule,
      providers: [{ provide: LLM_CLIENT_OVERRIDE, useValue: client }],
      exports: [LLM_CLIENT_OVERRIDE],
    };
  }
}

// LlmService – єдиний вихід до Claude API. Інші модулі імпортують лише його.
@Module({
  providers: [
    LlmService,
    {
      provide: LLM_CLIENT,
      inject: [ENV, LLM_CLIENT_OVERRIDE],
      useFactory: createLlmClient,
    },
    { provide: LLM_CALLS_REPOSITORY, useClass: PrismaLlmCallsRepository },
    { provide: LLM_ALERTS, useClass: LogLlmAlerts },
  ],
  exports: [LlmService],
})
export class LlmModule {}
