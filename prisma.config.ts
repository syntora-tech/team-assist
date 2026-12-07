import { existsSync } from 'node:fs';

import { defineConfig } from 'prisma/config';

// Prisma 7 не читає .env сам. Локально беремо його, як і main.ts; у CI та проді змінні вже в середовищі.
if (existsSync('.env')) {
  process.loadEnvFile('.env');
}

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  // prisma generate не ходить у БД, тож у docker build URL може бути відсутнім.
  datasource: { url: process.env.DATABASE_URL ?? '' },
});
