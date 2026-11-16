import { apiFetch } from "@/agent/api/client"
import { setStartupPreferenceCache, startupPreferencesQueryKey, type StartupPreferences } from "@/agent/api/startup-preferences"
import { MODEL_CONFIG_QUERY_KEY } from "@/agent/hooks/use-model-preferences"
import { Button } from "@blade-hq/ui/components/button"
import { Input } from "@blade-hq/ui/components/input"
import { InputGroup, InputGroupAddon, InputGroupInput, InputGroupText } from "@blade-hq/ui/components/input-group"
import { Label } from "@blade-hq/ui/components/label"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { type FormEvent, useId, useState } from "react"

const endpoint = "/api/users/me/personal-models"
const completionPath = "/chat/completions"
const modelFieldClass = "border-foreground/50 bg-background"

interface PersonalModel {
  id: string
  base_url: string
  model: string
  context_window: number
}

export function PersonalModelsPanel({ userId }: { userId: string }) {
  const formId = useId()
  const queryClient = useQueryClient()
  const queryKey = ["personal-models", userId] as const
  const models = useQuery({
    queryKey,
    queryFn: ({ signal }) => apiFetch<PersonalModel[]>(endpoint, { signal }),
  })
  const [editing, setEditing] = useState<{ id: string; field: "key" | "context-window" } | null>(null)
  const [removing, setRemoving] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")

  function selectAction(edit: typeof editing, removeId: string | null = null) {
    setEditing(edit)
    setRemoving(removeId)
    setError("")
    setNotice("")
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = event.currentTarget
    const data = new FormData(form)
    const key = String(data.get("api_key") ?? "").trim()
    const contextWindow = Number(data.get("context_window"))
    if (editing?.field !== "context-window" && !key) return
    const path = editing ? `${endpoint}/${encodeURIComponent(editing.id)}/${editing.field}` : endpoint
    const body = editing?.field === "key"
      ? { api_key: key }
      : editing
        ? { context_window: contextWindow }
        : { api_key: key, base_url: data.get("base_url"), model: data.get("model"), context_window: contextWindow }
    const saved = await save(
      () => apiFetch(path, {
        method: editing ? "PUT" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
      editing ? "已更新个人模型" : "已添加个人模型",
    )
    if (saved) form.reset()
  }

  async function save(action: () => Promise<unknown>, message: string) {
    setBusy(true)
    setError("")
    setNotice("")
    try {
      await action()
      selectAction(null)
      setNotice(message)
      await Promise.all([
        queryClient.invalidateQueries({ queryKey }),
        queryClient.invalidateQueries({ queryKey: MODEL_CONFIG_QUERY_KEY }),
      ])
      return true
    } catch {
      setError("操作失败。请检查配置后重试。")
      return false
    } finally {
      setBusy(false)
    }
  }

  async function removeModel(id: string) {
    await save(async () => {
      await apiFetch(`${endpoint}/${encodeURIComponent(id)}`, { method: "DELETE" })
      await queryClient.cancelQueries({ queryKey: startupPreferencesQueryKey })
      const preferences = queryClient.getQueryData<StartupPreferences>(startupPreferencesQueryKey)
      if (preferences?.preferred_model === id) {
        setStartupPreferenceCache(queryClient, "preferred_model", null)
      }
      await queryClient.invalidateQueries({ queryKey: startupPreferencesQueryKey })
    }, "已删除个人模型")
  }

  const editingModel = models.data?.find((model) => model.id === editing?.id)
  return (
    <div className="space-y-5 overflow-y-auto p-4">
      <div>
        <h2 className="text-sm font-medium">我的模型</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          添加支持 OpenAI Chat Completions 的公网 HTTPS 服务。选择个人模型后，对话内容会发送给该服务。
        </p>
      </div>
      {models.isLoading && <p className="text-sm text-muted-foreground">正在加载模型…</p>}
      {models.isError && (
        <Button type="button" variant="outline" onClick={() => void models.refetch()}>
          加载失败，重试
        </Button>
      )}
      {models.data?.map((model) => (
        <div key={model.id} className="space-y-2 rounded-lg border p-3">
          <div className="break-all text-sm font-medium">{model.model}</div>
          <div className="break-all text-xs text-muted-foreground">{model.base_url}</div>
          {removing === model.id ? (
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm">删除后，使用此模型的对话需要重新选择模型。</span>
              <Button
                type="button"
                variant="destructive"
                size="sm"
                disabled={busy}
                onClick={() => void removeModel(model.id)}
              >
                确认删除
              </Button>
              <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => selectAction(null)}>
                取消
              </Button>
            </div>
          ) : (
            <div className="flex gap-2">
              <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => selectAction({ id: model.id, field: "key" })}>
                更换密钥
              </Button>
              <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => selectAction({ id: model.id, field: "context-window" })}>
                修改上下文上限
              </Button>
              <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => selectAction(null, model.id)}>
                删除
              </Button>
            </div>
          )}
        </div>
      ))}
      {!removing && (
        <form key={editing ? `${editing.id}-${editing.field}` : "new"} className="space-y-3" onSubmit={(event) => void submit(event)}>
          <h3 className="text-sm font-medium">{editingModel ? `${editingModel.model} · ${editing?.field === "key" ? "更换密钥" : "修改上下文上限"}` : "添加模型"}</h3>
          {!editing && (
            <>
              <div className="space-y-1.5">
                <Label htmlFor={`${formId}-base_url`}>服务基础地址</Label>
                <InputGroup className={modelFieldClass}>
                  <InputGroupInput
                    id={`${formId}-base_url`}
                    name="base_url"
                    type="url"
                    required
                    placeholder="https://api.example.com/v1"
                    maxLength={2048}
                    disabled={busy}
                    aria-describedby={`${formId}-base-url-help`}
                  />
                  <InputGroupAddon align="inline-end" className="shrink-0 border-l border-foreground/30 bg-muted">
                    <InputGroupText className="text-foreground">{completionPath}</InputGroupText>
                  </InputGroupAddon>
                </InputGroup>
                <p id={`${formId}-base-url-help`} className="text-xs text-muted-foreground">
                  如果服务商的基础地址包含 /v1，请一并填写。BA 发送请求时只追加 {completionPath}。
                </p>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor={`${formId}-model`}>模型名</Label>
                <Input className={modelFieldClass} id={`${formId}-model`} name="model" required maxLength={256} disabled={busy} />
              </div>
            </>
          )}
          {editing?.field !== "key" && (
            <div className="space-y-1.5">
              <Label htmlFor={`${formId}-context_window`}>上下文上限（tokens）</Label>
              <Input className={modelFieldClass} id={`${formId}-context_window`} name="context_window" type="number" required min={1024} max={10000000} defaultValue={editingModel?.context_window ?? 8192} disabled={busy} />
              <span className="block text-xs text-muted-foreground">请填写服务商公布的上下文上限。任务说明、工具、对话和回复都计入此上限。</span>
            </div>
          )}
          {editing?.field !== "context-window" && (
            <div className="space-y-1.5">
              <Label htmlFor={`${formId}-api_key`}>API 密钥</Label>
              <Input className={modelFieldClass} id={`${formId}-api_key`} name="api_key" type="password" autoComplete="new-password" required maxLength={4096} disabled={busy} />
            </div>
          )}
          <div className="flex gap-2">
            <Button type="submit" disabled={busy}>{busy ? "正在保存…" : "保存"}</Button>
            {editing && (
              <Button type="button" variant="ghost" disabled={busy} onClick={() => selectAction(null)}>取消</Button>
            )}
          </div>
        </form>
      )}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {notice && <output className="text-sm text-muted-foreground">{notice}</output>}
    </div>
  )
}
