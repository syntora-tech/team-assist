import { IANAZone } from 'luxon';

/** Зона користувача, який ще не задав свою через /tz. */
export const DEFAULT_TIMEZONE = 'Europe/Kyiv';

// Лише назви з бази IANA (Europe/Lisbon, UTC). Зсуви на кшталт +03:00 Intl теж приймає – відкидаємо.
const IANA_NAME = /^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+)*$/;

/** Валідна IANA-зона. */
export function isValidTimezone(zone: string): boolean {
  return zone.length <= 64 && IANA_NAME.test(zone) && IANAZone.isValidZone(zone);
}
