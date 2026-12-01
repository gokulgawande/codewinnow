import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    coverage: {
      provider: 'v8',
      exclude: [
        'src/index.ts',
        'dist/**',
        'node_modules/**',
        '*.config.ts',
        'src/types.ts',
      ],
    },
  },
});