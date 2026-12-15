import { defineConfig } from 'vitest/config';

/**
 * The conformance tier (`npm run test:conformance`): the server over the OMG
 * SysML v2 release models and the semantic rules, with the standard library
 * in the model. Slower than the unit suite (a few minutes).
 */
export default defineConfig({
    test: {
        include: ['test/conformance/**/*.test.ts'],
        globals: true,
        environment: 'node',
        testTimeout: 600000,
        hookTimeout: 120000,
    },
});
