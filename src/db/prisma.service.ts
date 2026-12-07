import { Inject, Injectable, type OnApplicationShutdown } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';

import type { Env } from '../config/env';
import { ENV } from '../config/env.module';
import { PrismaClient } from '../generated/prisma/client';

const CONNECT_TIMEOUT_MS = 2_000;

/**
 * Єдиний клієнт БД застосунку. Підключається ліниво, на першому запиті.
 * Відключається на onApplicationShutdown – після того, як бот у onModuleDestroy
 * зупинив polling і дообробив оновлення.
 */
@Injectable()
export class PrismaService extends PrismaClient implements OnApplicationShutdown {
  constructor(@Inject(ENV) env: Env) {
    super({
      adapter: new PrismaPg({
        connectionString: env.DATABASE_URL,
        connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
      }),
    });
  }

  async onApplicationShutdown(): Promise<void> {
    await this.$disconnect();
  }
}
