import { apiFetch } from "@/agent/api/client"

export type RechargeConfig = { available: false } | {
  available: true
  account_name: string
  bank_name: string
  bank_account: string
  instructions: string
}

export interface WebhookDraft {
  feishu_webhook_url: string
  feishu_webhook_secret: string
  clear_feishu_webhook_secret: boolean
}

export interface RechargeDraft extends WebhookDraft {
  enabled: boolean
  account_name: string
  bank_name: string
  bank_account: string
  instructions: string
}

export type RechargeSettings = Omit<RechargeDraft, "feishu_webhook_secret" | "clear_feishu_webhook_secret"> & {
  available: boolean
  feishu_webhook_secret_configured: boolean
}

interface TransferNotice {
  amount: string
  payer_name: string
  reference_code: string
  note: string
}

export const getRechargeConfig = () => apiFetch<RechargeConfig>("/api/recharge/config")
export const getRechargeSettings = () => apiFetch<RechargeSettings>("/api/admin/recharge")
export const saveRechargeSettings = (draft: RechargeDraft) =>
  apiFetch<RechargeSettings>("/api/admin/recharge", { method: "PUT", body: JSON.stringify(draft) })
export const testRechargeWebhook = (draft: WebhookDraft) =>
  apiFetch<{ message: string }>("/api/admin/recharge/test", { method: "POST", body: JSON.stringify(draft) })
export const notifyRecharge = (notice: TransferNotice) =>
  apiFetch<{ message: string }>("/api/recharge/notify", { method: "POST", body: JSON.stringify(notice) })
