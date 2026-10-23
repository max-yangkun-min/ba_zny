import { build } from 'esbuild';
import { cpSync, mkdirSync } from 'node:fs';
mkdirSync('dist', { recursive: true });
await build({ entryPoints: ['src/main.ts'], outfile: 'dist/main.cjs', bundle: true, platform: 'node', format: 'cjs', external: ['electron'], target: 'node20' });
await build({ entryPoints: ['src/preload.ts'], outfile: 'dist/preload.cjs', bundle: true, platform: 'node', format: 'cjs', external: ['electron'], target: 'node20' });
cpSync('renderer', 'dist/renderer', { recursive: true });
cpSync('../public/avatars/idle.png', 'dist/icon.png');
cpSync('assets/icon.ico', 'dist/icon.ico');
