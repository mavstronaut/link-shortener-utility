import { defineConfig } from 'vitest/config';

// Integration tests run against DynamoDB Local (see README / CI service
// container). Kept separate from the default unit config so `npm test` stays
// hermetic and needs no Docker.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/integration/**/*.itest.ts'],
    testTimeout: 30_000,
    hookTimeout: 60_000,
    // Table create/delete per test — serialize to avoid cross-test races.
    fileParallelism: false,
  },
});
