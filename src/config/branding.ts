import type { Env } from './env';

/**
 * Назва бота й організації для текстів бота і промптів.
 * Задається з env на старті (`configureBranding`); тести без виклику отримують дефолти.
 */
export interface Branding {
  /** Як бот називає себе в текстах: «Я TeamAssist – …». */
  botName: string;
  /** Назва організації або null, якщо не задано. */
  orgName: string | null;
  /** Хто ця організація в родовому відмінку для промптів: «невеликої IT-компанії». */
  orgDescription: string;
}

export const DEFAULT_BRANDING: Readonly<Branding> = Object.freeze({
  botName: 'TeamAssist',
  orgName: null,
  orgDescription: 'невеликої компанії',
});

const current: Branding = { ...DEFAULT_BRANDING };

export function configureBranding(
  env: Pick<Env, 'BOT_NAME' | 'ORG_NAME' | 'ORG_DESCRIPTION'>,
): void {
  current.botName = env.BOT_NAME;
  current.orgName = env.ORG_NAME ?? null;
  current.orgDescription = env.ORG_DESCRIPTION;
}

/** Скидає до дефолтів (для тестів). */
export function resetBranding(): void {
  Object.assign(current, DEFAULT_BRANDING);
}

export function branding(): Readonly<Branding> {
  return current;
}

/** «невеликої IT-компанії Acme» або «невеликої компанії» – для промптів. */
export function orgPhrase(): string {
  return current.orgName ? `${current.orgDescription} ${current.orgName}` : current.orgDescription;
}
