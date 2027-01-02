import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globalSetup: ['./vitest.global-setup.ts'],
    exclude: [...configDefaults.exclude, 'benchmarks/**'],
    coverage: {
      provider: 'v8',
      exclude: [
        'src/index.ts',
        'src/cli.mts',
        'dist/**',
        'node_modules/**',
        '*.config.ts',
        'src/types.ts',
      ],
    },
  },
});