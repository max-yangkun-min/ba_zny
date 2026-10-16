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

  getPlatformEnv(): Promise<PlatformEnvBucket> {
    return this.client.json("GET", "/api/admin/env/global")
  }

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
