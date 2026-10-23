import { defineConfig } from 'vitest/config';

// The standalone desktop package must not load the parent PA web plugins.
export default defineConfig({
  test: { environment: 'node', include: ['src/**/*.test.ts'] },
});
