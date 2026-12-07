import { Injectable } from '@nestjs/common';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';

import { PrismaService } from '../db/prisma.service';

const CHECK_TIMEOUT_MS = 2_000;

@Injectable()
export class DbHealthService {
  constructor(
    private readonly prisma: PrismaService,
    @InjectPinoLogger(DbHealthService.name) private readonly logger: PinoLogger,
  ) {}

  async isUp(): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(Object.assign(new Error('db health check timeout'), { code: 'TIMEOUT' }));
      }, CHECK_TIMEOUT_MS);
    });
    try {
      await Promise.race([this.prisma.$queryRaw`SELECT 1`, timeout]);
      return true;
    } catch (error) {
      this.logger.warn({ code: errorCode(error) }, 'db health check failed');
      return false;
    } finally {
      clearTimeout(timer);
    }
  }
}

function errorCode(error: unknown): string {
  if (error instanceof Error && 'code' in error && typeof error.code === 'string') {
    return error.code;
  }
  return error instanceof Error ? error.name : 'unknown';
}
