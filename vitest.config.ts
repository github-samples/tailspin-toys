import { defineConfig } from 'vitest/config';

export default defineConfig({
    test: {
        include: ['db/**/*.test.ts', 'src/**/*.test.ts', '.github/extensions/database-explorer/*.test.ts'],
        environment: 'node',
    },
});
