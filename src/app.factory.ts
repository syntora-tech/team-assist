import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Logger } from 'nestjs-pino';

import { AppModule, type AppOptions } from './app.module';
import { configureBranding } from './config/branding';
import { loadEnv, type RawEnv } from './config/env';

/** Збирає застосунок. Невалідний env → EnvValidationError ще до створення модулів. */
export async function createApp(raw: RawEnv, options: AppOptions = {}): Promise<INestApplication> {
  const env = loadEnv(raw);
  configureBranding(env);
  const app = await NestFactory.create(AppModule.forRoot(env, options), {
    bufferLogs: true,
    abortOnError: false,
  });
  app.useLogger(app.get(Logger));
  app.enableShutdownHooks();
  return app;
}
