import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    testTimeout: 30_000,
    hookTimeout: 30_000,
    fileParallelism: false,
    env: {
      NODE_ENV: 'test',
      ENABLE_EVAL_HOOKS: 'true',
      WEBHOOK_SECRET: 'whsec_aiopen_r2_test',
      OFFER_TIMEOUT_SECONDS: '2',
      RIDER_OFFLINE_SECONDS: '60',
    },
  },
});
