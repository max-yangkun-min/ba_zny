import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface Config {
  port: number;
  host: string;
  /** BA 网关地址。token 交换、getMe、会话与工具提供者都走它。 */
  baUrl: string;
  /** blade-oauth 地址，用于团队接口；默认从 BA 地址推导。 */
  oauthUrl: string;
  /** 浏览器访问本应用的地址，用于 OAuth 的 client_origin 校验。 */
  publicUrl: string;
  /** 岗位蓝图等组织级数据的租户键；当前单组织部署先用默认值。 */
  organizationId?: string;
  organizationName?: string;
  /** 用户自己的个人助手地址；用于把工作台接入写进 PA。 */
  paUrl: string;
  dataDir: string;
}

/**
 * 数据目录必须跟启动时的 cwd 无关：从仓库根目录跑 dist/server，
 * 和从 app 目录跑 tsx，都要落在同一个 data/。否则重启后会“换一个库”，
 * 新建的工作台看起来就消失了。
 */
export function projectRoot() {
  let directory = dirname(fileURLToPath(import.meta.url));
  while (true) {
    if (existsSync(join(directory, 'package.json'))) return directory;
    const parent = dirname(directory);
    if (parent === directory) return process.cwd();
    directory = parent;
  }
}

export function loadConfig(): Config {
  const root = projectRoot();
  return {
    port: Number(process.env.OA_PORT ?? 3102),
    host: process.env.OA_HOST ?? '127.0.0.1',
    baUrl: process.env.OA_BA_URL ?? 'http://agent.ba.test',
    oauthUrl: process.env.OA_OAUTH_URL ?? (process.env.OA_BA_URL ?? 'http://agent.ba.test').replace('://agent.', '://oauth.'),
    publicUrl: process.env.OA_PUBLIC_URL ?? 'http://127.0.0.1:5174',
    organizationId: process.env.OA_ORG_ID ?? 'default',
    organizationName: process.env.OA_ORG_NAME ?? '领铄智能',
    paUrl: (process.env.OA_PA_URL ?? '').replace(/\/$/, ''),
    dataDir: process.env.OA_DATA_DIR ? resolve(root, process.env.OA_DATA_DIR) : join(root, 'data'),
  };
}
