import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    testTimeout: 60000,
    // The workerd suites build the worker with 'wrangler deploy --dry-run'
    // inside beforeAll. That is a real bundling step whose duration depends on
    // the machine and cache state (observed anywhere from ~5s to over 60s), so
    // the default 10s hook budget times out on healthy code.
    hookTimeout: 180000,
  },
});
