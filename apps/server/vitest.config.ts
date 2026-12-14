import { defineConfig } from 'vitest/config';
import { loadTestEnv } from './src/test/loadTestEnv';

export default defineConfig({
  test: {
    environment: 'node',
    env: loadTestEnv(),
    globalSetup: ['./src/test/globalSetup.ts'],
    setupFiles: ['./src/test/setup.ts'],
    fileParallelism: false, // one shared test database
    testTimeout: 20_000,
    hookTimeout: 30_000,
    coverage: { provider: 'v8', include: ['src/**'], exclude: ['src/test/**', 'src/index.ts'] },
  },
});
