import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';

const schema = z.object({
  port: z.number().int().min(1).max(65535).default(3100),
  publicUrl: z.url().default('http://localhost:5173'),
  mcpUrl: z.url().optional(),
  dataDir: z.string().default('./data'),
});
export const BA_URL = 'https://agent.preview.bladeai.com.cn';
export const DISABLED_TOOLS = ['fork:Agent', 'workflow:run', 'builtin:AskUserQuestion'];
export function loadConfig() {
  const filename = process.argv.find(a => a.startsWith('--config='))?.slice(9) ?? 'config.local.json';
  const config = schema.parse(existsSync(filename) ? JSON.parse(readFileSync(filename, 'utf8')) : {});
  return { ...config, publicUrl: new URL(config.publicUrl).origin, mcpUrl: (config.mcpUrl ?? config.publicUrl).replace(/\/$/, ''), dataDir: resolve(config.dataDir) };
}
export type Config = ReturnType<typeof loadConfig>;
