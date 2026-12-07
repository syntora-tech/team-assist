import 'reflect-metadata';

import { existsSync } from 'node:fs';

import { createApp } from './app.factory';
import { EnvValidationError } from './config/env';

// Internal container port, see "Operations and observability" in docs/architecture.md.
const PORT = 3000;

async function bootstrap(): Promise<void> {
  // Локальна розробка: .env у корені. У проді змінні дає оточення (docker compose, оркестратор).
  if (existsSync('.env')) {
    process.loadEnvFile('.env');
  }
  const app = await createApp(process.env);
  await app.listen(PORT);
}

bootstrap().catch((error: unknown) => {
  if (error instanceof EnvValidationError) {
    process.stderr.write(`TeamAssist не стартував. ${error.message}\n`);
  } else {
    process.stderr.write(
      `TeamAssist не стартував: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
    );
  }
  process.exit(1);
});
