import { build } from 'esbuild';
await build({ entryPoints: ['src/main/index.ts'], outfile: 'dist/main/index.cjs', bundle: true, platform: 'node', target: 'node24', format: 'cjs', external: ['electron', 'pdf-parse', 'mammoth'], sourcemap: false });
await build({ entryPoints: ['src/main/preload.ts'], outfile: 'dist/main/preload.cjs', bundle: true, platform: 'node', target: 'node24', format: 'cjs', external: ['electron'] });
