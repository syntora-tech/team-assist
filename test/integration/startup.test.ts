import { describe, expect, it } from 'vitest';

import { createApp } from '../../src/app.factory';
import { EnvValidationError } from '../../src/config/env';
import { createTestApp } from '../helpers/app';
import { validRawEnv } from '../helpers/env';

describe('старт застосунку', () => {
  it('не стартує без TELEGRAM_BOT_TOKEN', async () => {
    await expect(createApp(validRawEnv({ TELEGRAM_BOT_TOKEN: undefined }))).rejects.toThrow(
      EnvValidationError,
    );
  });

  it('стартує з валідним env', async () => {
    const { app } = await createTestApp();
    await expect(app.init()).resolves.toBe(app);
    await app.close();
  });
});
