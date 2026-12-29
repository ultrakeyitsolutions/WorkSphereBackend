import { defineConfig } from 'vitest/config';

// ORG 12: the full suite with .env never read and every outside connection refused.
// See tests/setup/isolation.setup.ts. Use this config for any run that includes the older
// test files (npm run test:isolated).
export default defineConfig({
    test: {
        testTimeout: 15000,
        hookTimeout: 15000,
        globalSetup: ['tests/setup/database-binary.global.ts'],
        setupFiles: ['tests/setup/isolation.setup.ts'],
        exclude: ['**/node_modules/**', '**/dist/**', 'load-tests/**'],
    },
});
