import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    globalSetup: 'test/global-setup.ts',
    fileParallelism: false, // test files share one database
    testTimeout: 15_000, // bids on one auction wait for each other
  },
});
