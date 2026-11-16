import { apiFetch } from "./client"

export interface SiteNoticeSettings {
  enabled: boolean
  title: string
  body: string
  /** 每次管理员保存内容都会换一个；用户"不再显示"记录的是它。 */
  notice_id: string
}

export function getSiteNoticeSettings(): Promise<SiteNoticeSettings> {
  return apiFetch<SiteNoticeSettings>("/api/admin/site-notice")
}

export function updateSiteNoticeSettings(
  input: Pick<SiteNoticeSettings, "enabled" | "title" | "body">,
): Promise<SiteNoticeSettings> {
  return apiFetch<SiteNoticeSettings>("/api/admin/site-notice", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  })
}
