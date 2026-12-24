import { defineConfig } from 'tsup';

export default defineConfig([
  {
    entry: { cli: 'src/cli.ts' },
    format: ['esm'],
    target: 'node24',
    platform: 'node',
    clean: true,
    sourcemap: true,
    dts: false,
    splitting: false,
    banner: {
      js: '#!/usr/bin/env node',
    },
  },
  {
    entry: { index: 'src/index.ts' },
    format: ['esm'],
    target: 'node24',
    platform: 'node',
    clean: false,
    sourcemap: true,
    dts: true,
    splitting: false,
  },
]);
