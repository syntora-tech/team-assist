import { execFileSync } from 'node:child_process';

import { DATABASE_URL } from './helpers/env';
import { TEST_PGBOSS_SCHEMA_PREFIX } from './helpers/pgboss-test-schema';

// Інтеграційні тести працюють зі справжньою схемою: застосовуємо міграції один раз перед прогоном.
// Схеми pg-boss тестів (одна на файл) видаляємо, щоб jobs минулих прогонів не виконалися в цьому.
export default function setup(): void {
  const env = { ...process.env, DATABASE_URL };
  execFileSync('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], { env, stdio: 'pipe' });
  execFileSync('pnpm', ['exec', 'prisma', 'db', 'execute', '--stdin'], {
    env,
    stdio: 'pipe',
    input: dropTestSchemasSql(),
  });
}

function dropTestSchemasSql(): string {
  return `DO $$
DECLARE s text;
BEGIN
  FOR s IN SELECT nspname FROM pg_namespace WHERE starts_with(nspname, '${TEST_PGBOSS_SCHEMA_PREFIX}') LOOP
    EXECUTE format('DROP SCHEMA %I CASCADE', s);
  END LOOP;
END $$;`;
}
