import type { Server } from 'node:http';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { LoggerModule } from 'nestjs-pino';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';

import { PrismaService } from '../../src/db/prisma.service';
import { DbHealthService } from '../../src/health/db-health.service';
import { HealthController } from '../../src/health/health.controller';
import { PollingMonitor } from '../../src/telegram/polling-monitor';
import { createTestApp } from '../helpers/app';

describe('GET /health', () => {
  let app: INestApplication | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('повертає 200 і стан компонентів, коли БД доступна', async () => {
    const testApp = await createTestApp();
    app = testApp.app;
    await app.init();
    await testApp.telegram.waitForPolling();

    const res = await request(app.getHttpServer() as Server).get('/health');

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'ok', db: 'up', polling: 'ok' });
  });

  it('повертає 503, коли БД недоступна', async () => {
    // Без БД застосунок не стартує (топіки синхронізуються на старті), тож перевіряємо
    // контролер з PrismaService, у якого запит до БД падає.
    const unreachable = {
      $queryRaw: () =>
        Promise.reject(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })),
    };
    const moduleRef = await Test.createTestingModule({
      imports: [LoggerModule.forRoot({ pinoHttp: { level: 'silent' } })],
      controllers: [HealthController],
      providers: [
        DbHealthService,
        PollingMonitor,
        { provide: PrismaService, useValue: unreachable },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();

    const res = await request(app.getHttpServer() as Server).get('/health');

    expect(res.status).toBe(503);
    expect(res.body).toEqual({
      status: 'error',
      db: 'down',
      polling: 'not_started',
      last_poll_at: null,
    });
  });
});
