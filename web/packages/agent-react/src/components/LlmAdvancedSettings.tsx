import { Settings2 } from "lucide-react"
import { useState } from "react"

/** 纯 LLM 模式的高级设置：让用户自己改模型服务地址。 */
export interface LlmAdvancedSettings {
  /** 允许改模型服务地址，默认允许。 */
  baseURL?: boolean
  /** 允许改模型名，默认允许。 */
  model?: boolean
  /**
   * 允许在界面上填密钥，默认**不允许**。
   * 打开意味着密钥存在浏览器里，只适合受控内网、演示，或密钥本身就属于当前用户的场景。
   */
  apiKey?: boolean
  /** 覆盖值存哪：`local` 记住用户的选择（默认），`memory` 只在本次会话有效。 */
  storage?: "local" | "memory"
  /** localStorage 的键，默认按组件拿到的 baseURL 生成。 */
  storageKey?: string
}

export interface LlmOverride {
  baseURL?: string
  model?: string
  apiKey?: string
}

const FIELDS: Array<{ id: keyof LlmOverride; label: string; placeholder: string; secret?: boolean }> = [
  { id: "baseURL", label: "模型服务地址", placeholder: "http://内网地址/v1" },
  { id: "model", label: "模型", placeholder: "模型名称" },
  { id: "apiKey", label: "密钥", placeholder: "留空表示不改", secret: true },
]

export function normalizeAdvanced(
  value: boolean | LlmAdvancedSettings | undefined,
): Required<Pick<LlmAdvancedSettings, "baseURL" | "model" | "apiKey" | "storage">> | null {
  if (!value) return null
  const config = value === true ? {} : value
  return {
    baseURL: config.baseURL ?? true,
    model: config.model ?? true,
    apiKey: config.apiKey ?? false,
    storage: config.storage ?? "local",
  }
}

function storageKeyFor(settings: boolean | LlmAdvancedSettings | undefined, baseURL: string): string {
  const explicit = typeof settings === "object" ? settings.storageKey : undefined
  return `blade-llm-override:${explicit ?? baseURL}`
}

export function readOverride(
  settings: boolean | LlmAdvancedSettings | undefined,
  baseURL: string,
): LlmOverride {
  const normalized = normalizeAdvanced(settings)
  if (!normalized || normalized.storage !== "local" || typeof localStorage === "undefined") return {}
  try {
    const raw = localStorage.getItem(storageKeyFor(settings, baseURL))
    if (!raw) return {}
    const stored = JSON.parse(raw) as LlmOverride
    // 只认当前还允许改的字段：宿主把密钥字段关掉之后，之前存下的密钥不能继续
    // 被悄悄发出去（同一个 storageKey 被别处写过也一样）。
    return Object.fromEntries(
      Object.entries(stored).filter(([key]) => normalized[key as keyof LlmOverride]),
    ) as LlmOverride
  } catch {
    // 隐私模式等场景读不到就当没设过
    return {}
  }
}

function writeOverride(
  settings: boolean | LlmAdvancedSettings | undefined,
  baseURL: string,
  override: LlmOverride,
): void {
  const normalized = normalizeAdvanced(settings)
  if (!normalized || normalized.storage !== "local" || typeof localStorage === "undefined") return
  try {
    const key = storageKeyFor(settings, baseURL)
    if (Object.keys(override).length === 0) localStorage.removeItem(key)
    else localStorage.setItem(key, JSON.stringify(override))
  } catch {
    // 写不进去就退化成只在本次会话有效
  }
}

interface Props {
  settings: boolean | LlmAdvancedSettings
  /** 组件拿到的默认值，用来做占位提示与"恢复默认" */
  defaults: { baseURL: string; model: string }
  override: LlmOverride
  onChange: (next: LlmOverride) => void
}

/**
 * 输入框上方的一行「高级设置」：默认收起，展开后可以改模型服务地址与模型。
 * 只有调用方显式打开才渲染——不传 advanced 时这里一个节点都不会出现。
 */
export function LlmAdvancedSettingsBar({ settings, defaults, override, onChange }: Props) {
  const normalized = normalizeAdvanced(settings)
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState<LlmOverride>(override)
  if (!normalized) return null

  const fields = FIELDS.filter((field) => normalized[field.id])
  const dirty = Object.keys(override).length > 0

  return (
    <div className="blade-chat-advanced border-t border-[hsl(var(--border))] px-4 py-2 text-xs">
      <button
        type="button"
        onClick={() => {
          setDraft(override)
          setOpen((value) => !value)
        }}
        className="flex items-center gap-1.5 text-[hsl(var(--muted-foreground))] transition-colors hover:text-[hsl(var(--foreground))]"
      >
        <Settings2 size={13} />
        高级设置
        {dirty && <span className="text-[hsl(var(--primary))]">（已自定义）</span>}
      </button>
      {open && (
        <div className="mt-2 flex flex-col gap-2">
          {fields.map((field) => (
            <label key={field.id} className="flex flex-col gap-1">
              <span className="text-[hsl(var(--muted-foreground))]">{field.label}</span>
              <input
                type={field.secret ? "password" : "text"}
                value={draft[field.id] ?? ""}
                placeholder={
                  field.id === "apiKey"
                    ? field.placeholder
                    : (defaults[field.id as "baseURL" | "model"] || field.placeholder)
                }
                onChange={(event) => setDraft({ ...draft, [field.id]: event.target.value })}
                className="rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-2 py-1 text-xs text-[hsl(var(--foreground))] outline-none"
              />
            </label>
          ))}
          {normalized.apiKey && (
            <p className="text-[hsl(var(--muted-foreground))]">
              密钥会存在这台浏览器里。只在你信得过这台机器时填。
            </p>
          )}
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => {
                // 空字符串等于没改，不要把空值当成覆盖发出去
                const next = Object.fromEntries(
                  Object.entries(draft).filter(([, value]) => String(value ?? "").trim() !== ""),
                ) as LlmOverride
                onChange(next)
                setOpen(false)
              }}
              className="rounded-md bg-[hsl(var(--primary))] px-2.5 py-1 font-medium text-[hsl(var(--primary-foreground))]"
            >
              保存
            </button>
            <button
              type="button"
              onClick={() => {
                setDraft({})
                onChange({})
                setOpen(false)
              }}
              className="rounded-md border border-[hsl(var(--border))] px-2.5 py-1 text-[hsl(var(--foreground))]"
            >
              恢复默认
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

export { writeOverride }
