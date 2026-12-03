import { useRuntimeFeaturesStore } from "@/agent"
import { Button } from "@blade-hq/ui/components/button"
import { Input } from "@blade-hq/ui/components/input"
import { Switch } from "@blade-hq/ui/composites/switch"
import { Textarea } from "@blade-hq/ui/components/textarea"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useId, useState } from "react"
import {
  getRechargeSettings,
  saveRechargeSettings,
  testRechargeWebhook,
  type RechargeDraft,
  type RechargeSettings,
} from "./recharge-api"

const SETTINGS_KEY = ["admin", "recharge"] as const

export function RechargeConfigPanel() {
  const config = useQuery({ queryKey: SETTINGS_KEY, queryFn: getRechargeSettings, retry: false })
  if (config.isPending) return <output className="block text-sm">正在读取充值配置…</output>
  if (config.isError) return (
    <div className="space-y-2">
      <p role="alert">充值配置读取失败</p>
      <Button variant="outline" onClick={() => void config.refetch()}>重试</Button>
    </div>
  )
  return <RechargeConfigForm settings={config.data} />
}

function toDraft(settings: RechargeSettings): RechargeDraft {
  const { enabled, account_name, bank_name, bank_account, instructions, feishu_webhook_url } = settings
  return {
    enabled, account_name, bank_name, bank_account, instructions, feishu_webhook_url,
    feishu_webhook_secret: "", clear_feishu_webhook_secret: false,
  }
}

function RechargeConfigForm({ settings }: { settings: RechargeSettings }) {
  const idPrefix = useId()
  const [draft, setDraft] = useState(() => toDraft(settings))
  const [feedback, setFeedback] = useState<{ message: string; error: boolean } | null>(null)
  const queryClient = useQueryClient()
  const onError = (error: Error) => setFeedback({ message: error.message, error: true })
  const save = useMutation({
    mutationFn: saveRechargeSettings,
    onSuccess: (saved) => {
      setDraft(toDraft(saved))
      queryClient.setQueryData(SETTINGS_KEY, saved)
      useRuntimeFeaturesStore.getState().setFeatures({ rechargeAvailable: saved.available })
      setFeedback({ message: "充值配置已保存", error: false })
    },
    onError,
  })
  const test = useMutation({
    mutationFn: testRechargeWebhook,
    onSuccess: ({ message }) => setFeedback({ message, error: false }),
    onError,
  })
  const busy = save.isPending || test.isPending
  function update<K extends keyof RechargeDraft>(key: K, value: RechargeDraft[K]) {
    setDraft((current) => ({ ...current, [key]: value }))
    setFeedback(null)
  }

  const enabledId = `${idPrefix}-enabled`
  const instructionsId = `${idPrefix}-instructions`
  const webhookUrlId = `${idPrefix}-webhook-url`
  const webhookSecretId = `${idPrefix}-webhook-secret`
  const clearSecretId = `${idPrefix}-clear-secret`

  return (
    <form onSubmit={(event) => {
      event.preventDefault()
      if (busy) return
      setFeedback(null)
      save.mutate(draft)
    }}>
      <fieldset disabled={busy} className="space-y-4 rounded-lg border bg-card p-4 sm:p-6">
        <div className="flex items-center justify-between gap-3 text-sm font-medium">
          <label htmlFor={enabledId}>开放对公转账充值</label>
          <Switch id={enabledId} checked={draft.enabled} onCheckedChange={(enabled) => update("enabled", enabled)} />
        </div>
        {([
          ["account_name", "收款户名"],
          ["bank_name", "开户行"],
          ["bank_account", "银行账号"],
        ] as const).map(([key, label]) => {
          const fieldId = `${idPrefix}-${key}`
          return (
            <div key={key} className="space-y-1 text-sm">
              <label htmlFor={fieldId} className="block">{label}</label>
              <Input id={fieldId} required={draft.enabled} value={draft[key]} onChange={(event) => update(key, event.target.value)} />
            </div>
          )
        })}
        <div className="space-y-1 text-sm">
          <label htmlFor={instructionsId} className="block">补充说明（选填）</label>
          <Textarea id={instructionsId} value={draft.instructions} onChange={(event) => update("instructions", event.target.value)} />
        </div>
        <div className="space-y-1 text-sm">
          <label htmlFor={webhookUrlId} className="block">飞书群机器人地址</label>
          <Input id={webhookUrlId} type="url" required={draft.enabled} value={draft.feishu_webhook_url}
            onChange={(event) => update("feishu_webhook_url", event.target.value)} />
        </div>
        <div className="space-y-1 text-sm">
          <label htmlFor={webhookSecretId} className="block">飞书机器人加签密钥（选填）</label>
          <Input id={webhookSecretId} type="password" autoComplete="new-password" value={draft.feishu_webhook_secret}
            disabled={draft.clear_feishu_webhook_secret}
            placeholder={settings.feishu_webhook_secret_configured ? "已设置，留空保留" : undefined}
            onChange={(event) => update("feishu_webhook_secret", event.target.value)} />
        </div>
        {settings.feishu_webhook_secret_configured && (
          <div className="flex items-center gap-2 text-sm">
            <input id={clearSecretId} type="checkbox" checked={draft.clear_feishu_webhook_secret}
              onChange={(event) => update("clear_feishu_webhook_secret", event.target.checked)} />
            <label htmlFor={clearSecretId}>保存时清除已设置的密钥</label>
          </div>
        )}
        {feedback && (
          feedback.error
            ? <p role="alert" className="text-sm text-destructive">{feedback.message}</p>
            : <output className="block text-sm">{feedback.message}</output>
        )}
        <div className="flex flex-wrap gap-2">
          <Button type="submit">{save.isPending ? "正在保存…" : "保存"}</Button>
          <Button type="button" variant="outline" disabled={!draft.feishu_webhook_url.trim()} onClick={() => {
            setFeedback(null)
            test.mutate({
              feishu_webhook_url: draft.feishu_webhook_url,
              feishu_webhook_secret: draft.feishu_webhook_secret,
              clear_feishu_webhook_secret: draft.clear_feishu_webhook_secret,
            })
          }}>{test.isPending ? "正在发送…" : "发送测试通知"}</Button>
        </div>
      </fieldset>
    </form>
  )
}
