import { build } from 'esbuild';
import { readFileSync } from 'node:fs';

/**
 * 生产服务打包。
 *
 * `@blade-hq/agent-client` 的 exports 指向 TS 源码（开发态由 tsx/vite 处理），
 * Node 不能直接跑。这里只把这个包打进产物，其余依赖保持 external，运行时从
 * node_modules 解析；正式发布时再按 PA 的方式用 pnpm deploy 隔离依赖。
 */
const manifest = JSON.parse(readFileSync('package.json', 'utf8'));
const external = Object.keys(manifest.dependencies).filter(name => name !== '@blade-hq/agent-client');

await build({
  entryPoints: ['server/index.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  outfile: 'dist/server/index.js',
  external,
  banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" },
  logLevel: 'info',
});
