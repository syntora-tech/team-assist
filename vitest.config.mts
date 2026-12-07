import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

// SWC потрібен, щоб тести отримували emitDecoratorMetadata для DI NestJS.
export default defineConfig({
  plugins: [swc.vite({ module: { type: 'es6' } })],
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    globalSetup: ['test/global-setup.ts'],
    // Тести ніколи не читають справжній .env розробника.
    env: { NODE_ENV: 'test' },
  },
});
