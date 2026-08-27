import type { BladeClient } from "@blade-hq/agent-client"

export interface AppDevTemplateCategory {
  id: string
  label: string
}

export interface AppDevTemplateBadge {
  text: string | null
  color: string | null
}

export interface AppDevTemplateMeta {
  stack: string[]
  fit: string[]
  tags: string[]
  difficulty: string | null
  estimated_minutes: number | null
  author: string | null
  updated_at: string | null
}

export interface AppDevTemplateCoverImage {
  path: string | null
  alt: string | null
}

export interface AppDevTemplateDemoVideo {
  path: string | null
  mime_type: string | null
  size_bytes: number | null
  duration_seconds: number | null
  poster: string | null
  title: string | null
  description: string | null
}

export interface AppDevTemplateScreenshot {
  path: string | null
  title: string | null
}

export interface AppDevTemplateMedia {
  cover: AppDevTemplateCoverImage | null
  demo_video: AppDevTemplateDemoVideo | null
  screenshots: AppDevTemplateScreenshot[]
}

export interface AppDevTemplateUsageStep {
  step: number
  title: string
  description: string | null
}

export interface AppDevTemplateAgent {
  key: string | null
  name: string
  role: string | null
  description: string | null
  default: boolean
}

export interface AppDevTemplateOutput {
  type: string | null
  name: string
  description: string | null
}

export interface AppDevTemplateSummary {
  /** BH 侧的模板 id，形如 `<owner>/<slug>`。所有按 id 取的接口都收它。 */
  id: string
  owner: string
  slug: string
  title: string
  summary: string
  category: AppDevTemplateCategory
  badge: AppDevTemplateBadge | null
  meta: AppDevTemplateMeta
  cover: string | null
  order: number
}

export interface AppDevTemplateDetail extends AppDevTemplateSummary {
  description: string
  media: AppDevTemplateMedia
  included: string[]
  usage_steps: AppDevTemplateUsageStep[]
  creation: Record<string, unknown> | null
  capabilities: string[]
  agents: AppDevTemplateAgent[]
  outputs: AppDevTemplateOutput[]
}

export interface AppDevTemplateListResponse {
  items: AppDevTemplateSummary[]
  total: number
  offset: number
  limit: number
}

/** 逐段 encode，斜杠保留——模板 id 是 `owner/slug` 两段，不能整体 encode。 */
function encodePath(value: string): string {
  return value
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("/")
}

export class AppDevTemplatesResource {
  constructor(private client: BladeClient) {}

  list(params?: { offset?: number; limit?: number }): Promise<AppDevTemplateListResponse> {
    const query = new URLSearchParams()
    if (typeof params?.offset === "number") query.set("offset", String(params.offset))
    if (typeof params?.limit === "number") query.set("limit", String(params.limit))
    const suffix = query.toString() ? `?${query.toString()}` : ""
    return this.client.json("GET", `/api/app-dev/templates${suffix}`)
  }

  get(id: string): Promise<AppDevTemplateDetail> {
    return this.client.json("GET", `/api/app-dev/templates/${encodePath(id)}`)
  }

  getMediaUrl(id: string, path: string): string {
    return this.client.buildAuthedUrl(
      `/api/app-dev/templates/${encodePath(id)}/media/${encodePath(path)}`,
    )
  }
}
