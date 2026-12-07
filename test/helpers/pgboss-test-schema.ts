/**
 * Префікс схем pg-boss тестів (одна схема на файл); global-setup видаляє їх перед прогоном.
 * Окремий модуль без імпорту vitest – його читає global-setup у головному процесі.
 */
export const TEST_PGBOSS_SCHEMA_PREFIX = 'pgboss_test_';
