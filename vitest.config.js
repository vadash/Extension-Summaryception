import { defineConfig } from 'vitest/config';

export default defineConfig({
    test: {
        // Parallel execution: don't force --runInBand; use threads (default).
        pool: 'threads',
        isolate: true,

        // Test naming conventions + inclusion.
        setupFiles: ['tests/setup.js'],
        include: ['tests/**/*.test.js'],
        exclude: ['node_modules/**', 'dist/**', 'report/**'],

        // Performance timing: emitted in the stdout summary.
        reporters: ['default'],
        logHeapUsage: true,

        // Coverage with enforced thresholds.
        coverage: {
            provider: 'v8',
            reporter: ['text', 'json', 'html'],
            include: ['src/core/**/*.js', 'src/foundation/**/*.js'],
            thresholds: {
                lines: 70,
                functions: 70,
                branches: 50,
                statements: 70,
            },
        },
    },
});
