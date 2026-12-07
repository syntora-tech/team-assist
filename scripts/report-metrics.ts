/**
 * Метрики MVP з БД у stdout:
 *
 *   DATABASE_URL=… pnpm report:metrics --days 14
 *
 * Частка moved / dismissed / expired серед показаних пропозицій, повідомлення бота на день
 * без команди, частка нагадувань done, токени по метах з llm_calls. Лише лічильники, без тексту.
 */
import { PrismaPg } from '@prisma/adapter-pg';

import { PrismaClient } from '../src/generated/prisma/client';
import { collectMetrics, formatMetrics, parseDaysArg } from '../src/maintenance/metrics';

async function main(): Promise<void> {
  const days = parseDaysArg(process.argv.slice(2));
  const connectionString = process.env.DATABASE_URL;
  if (connectionString === undefined || connectionString === '') {
    throw new Error('DATABASE_URL: обов’язкова змінна');
  }
  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString }) });
  try {
    const metrics = await collectMetrics(prisma, { until: new Date(), days });
    console.log(formatMetrics(metrics));
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
