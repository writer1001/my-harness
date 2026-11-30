import { defineConfig } from 'vitest/config';


/**
 * Vitest configuration for the my-harness package.
 *
 * Contract: tests live in `test/` and are physically separated from `src/`.
 * A single Node environment is used because the harness targets Node.js ESM only.
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    exclude: ['node_modules', 'dist'],
    passWithNoTests: true,
  },
});
