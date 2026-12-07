import { afterEach, describe, expect, it } from 'vitest';

import { classifySystemPrompt } from '../../src/classifier/classify';
import { configureBranding, orgPhrase, resetBranding } from '../../src/config/branding';
import { loadEnv } from '../../src/config/env';
import { uk } from '../../src/i18n/uk';
import { validRawEnv } from '../helpers/env';

describe('брендинг', () => {
  afterEach(() => {
    resetBranding();
  });

  it('без env – нейтральні дефолти, без назви організації', () => {
    const env = loadEnv(validRawEnv());
    configureBranding(env);

    expect(env.BOT_NAME).toBe('TeamAssist');
    expect(uk.intro).toContain('я TeamAssist');
    expect(uk.privateOnly).toBe('Я працюю тільки у своїй робочій групі.');
    expect(orgPhrase()).toBe('невеликої компанії');
  });

  it('BOT_NAME, ORG_NAME і ORG_DESCRIPTION потрапляють у тексти бота й промпт', () => {
    configureBranding(
      loadEnv(
        validRawEnv({ BOT_NAME: 'AcmeBot', ORG_NAME: 'Acme', ORG_DESCRIPTION: 'IT-компанії' }),
      ),
    );

    expect(uk.greeting).toContain('Я AcmeBot');
    expect(uk.help(false)).toMatch(/^AcmeBot – що я вмію/);
    expect(uk.alerts.pollingStopped).toMatch(/^AcmeBot /);
    expect(uk.privateOnly).toBe('Я працюю тільки в групі Acme.');
    expect(uk.whatsNewHeader).toBe('🆕 Що нового в AcmeBot');
    expect(classifySystemPrompt([], [])).toContain('Telegram-групі IT-компанії Acme.');
  });
});
