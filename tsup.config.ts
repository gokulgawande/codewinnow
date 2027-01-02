import { defineConfig } from 'tsup';

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    cli: 'src/cli.mts',
  },
  format: ['esm'],
  dts: {
    entry: 'src/index.ts',
  },
  splitting: false,
  clean: true,
});
