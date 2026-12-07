import { GrammyError } from 'grammy';

/**
 * Короткий код помилки для логів. Повідомлення помилки не логуємо: у ньому можуть бути
 * дані з Telegram.
 */
export function errorCode(error: unknown): string {
  if (error instanceof GrammyError) {
    return `tg_${error.error_code}`;
  }
  if (error instanceof Error && 'code' in error && typeof error.code === 'string') {
    return error.code;
  }
  return error instanceof Error ? error.name : 'unknown';
}
