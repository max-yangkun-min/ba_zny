import type { BladeClient } from "@blade-hq/agent-client"

export interface EnvBucket {
  bucket: string
  env: Record<string, string>
}

export interface PlatformEnvBucket {
  env: Record<string, string>
}

export class EnvBucketsResource {
  constructor(private client: BladeClient) {}

  // 当前用户的所有桶（global + 各 skill）
  listEnvBuckets(): Promise<EnvBucket[]> {
    return this.client.json("GET", "/api/user/env-buckets")
  }

  getEnvBucket(bucket: string): Promise<EnvBucket> {
    return this.client.json("GET", `/api/user/env-buckets/${encodeURIComponent(bucket)}`)
  }

  setEnvBucket(bucket: string, env: Record<string, string>): Promise<EnvBucket> {
    return this.client.json("PUT", `/api/user/env-buckets/${encodeURIComponent(bucket)}`, { env })
  }

  async deleteEnvBucket(bucket: string): Promise<void> {
    await this.client.json("DELETE", `/api/user/env-buckets/${encodeURIComponent(bucket)}`)
  }

  // 平台桶（仅 admin 可写，所有用户共享）
  getPlatformEnv(): Promise<PlatformEnvBucket> {
    return this.client.json("GET", "/api/admin/env/global")
  }

  // 平台桶只读视图：所有登录用户可读，用于「我的」面板显示平台默认值。
  getPlatformEnvReadonly(): Promise<PlatformEnvBucket> {
    return this.client.json("GET", "/api/env/platform")
  }

  setPlatformEnv(env: Record<string, string>): Promise<PlatformEnvBucket> {
    return this.client.json("PUT", "/api/admin/env/global", { env })
  }

  async deletePlatformEnv(): Promise<void> {
    await this.client.json("DELETE", "/api/admin/env/global")
  }
}
