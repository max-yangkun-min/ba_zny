import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import { Eye, EyeOff, HelpCircle, Loader2, Plus, Trash2 } from "lucide-react"
import { useMemo, useState } from "react"

export interface EnvPreset {
  key: string
  placeholder?: string
  helpText?: string
  helpUrl?: string
}

interface EnvBucketEditorProps {
  env: Record<string, string>
  isLoading: boolean
  isSaving: boolean
  onSave: (env: Record<string, string>) => void
  emptyHint?: string
  // 当前桶里某 key 也存在于一个更高优先级的桶（同名覆盖）；这里给出对方的值用于提示。
  // 例：在「平台」editor 里，传 user.global 同名 key → 显示「被你的「我的」覆盖（→ X）」
  overriddenBy?: Record<string, string>
  // 当前桶里某 key 也存在于一个更低优先级的桶（自己在覆盖）；这里给出对方的值用于提示。
  // 例：在「我的」editor 里，传平台同名 key → 显示「覆盖了平台默认值 X」
  overrides?: Record<string, string>
  // 是否只读（隐藏保存/重置/添加/删行按钮）
  readonly?: boolean
  presets?: EnvPreset[]
}

interface Row {
  uid: number
  key: string
  value: string
  revealed: boolean
}

const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
const SECRET_NAME_RE = /(key|secret|token|password|pwd|credential|apikey)/i

let _uidSeq = 0
const nextUid = () => {
  _uidSeq += 1
  return _uidSeq
}

function rowsFromEnv(env: Record<string, string>): Row[] {
  return Object.entries(env).map(([key, value]) => ({
    uid: nextUid(),
    key,
    value,
    revealed: false,
  }))
}

function isMaskedByName(key: string): boolean {
  return SECRET_NAME_RE.test(key)
}

export function EnvBucketEditor(props: EnvBucketEditorProps) {
  // 用桶内容做 key，确保父组件切换数据时表单完整重置。
  const initialKey = useMemo(() => JSON.stringify(props.env), [props.env])
  return <EditorBody key={initialKey} {...props} />
}

function EditorBody({
  env,
  isLoading,
  isSaving,
  onSave,
  emptyHint,
  overriddenBy,
  overrides,
  readonly,
  presets,
}: EnvBucketEditorProps) {
  const buildRows = (source: Record<string, string>): Row[] => {
    const pKeys = new Set((presets ?? []).map((p) => p.key))
    const result: Row[] = []
    for (const preset of presets ?? []) {
      result.push({ uid: nextUid(), key: preset.key, value: source[preset.key] ?? "", revealed: false })
    }
    for (const [key, value] of Object.entries(source)) {
      if (!pKeys.has(key)) result.push({ uid: nextUid(), key, value, revealed: false })
    }
    return result
  }

  const [rows, setRows] = useState<Row[]>(() => buildRows(env))
  const presetKeys = useMemo(() => new Set((presets ?? []).map((p) => p.key)), [presets])
  const presetMap = useMemo(() => new Map((presets ?? []).map((p) => [p.key, p])), [presets])

  const updateRow = (uid: number, patch: Partial<Row>) => {
    setRows((prev) => prev.map((row) => (row.uid === uid ? { ...row, ...patch } : row)))
  }

  const removeRow = (uid: number) => {
    setRows((prev) => prev.filter((row) => row.uid !== uid))
  }

  const addRow = () => {
    setRows((prev) => [...prev, { uid: nextUid(), key: "", value: "", revealed: true }])
  }

  const reset = () => {
    setRows(buildRows(env))
  }

  const validation = useMemo(() => {
    const errors = new Map<number, string>()
    const seenKeys = new Map<string, number>()
    for (const row of rows) {
      const key = row.key.trim()
      if (!key && !row.value) continue
      if (!key) {
        errors.set(row.uid, "变量名不能为空")
        continue
      }
      if (!NAME_RE.test(key)) {
        errors.set(row.uid, "变量名只能包含字母、数字、下划线，且不能以数字开头")
        continue
      }
      const prevUid = seenKeys.get(key)
      if (prevUid !== undefined) {
        errors.set(row.uid, "变量名重复")
        errors.set(prevUid, "变量名重复")
      } else {
        seenKeys.set(key, row.uid)
      }
    }
    return errors
  }, [rows])

  const hasError = validation.size > 0
  const buildPayload = () => {
    const result: Record<string, string> = {}
    for (const row of rows) {
      const key = row.key.trim()
      if (!key) continue
      if (presetKeys.has(key) && !row.value) continue
      result[key] = row.value
    }
    return result
  }

  const dirty = useMemo(() => {
    const built = buildPayload()
    if (Object.keys(built).length !== Object.keys(env).length) return true
    for (const [k, v] of Object.entries(built)) {
      if (env[k] !== v) return true
    }
    return false
  }, [rows, env])

  const submit = () => {
    if (hasError || isSaving) return
    onSave(buildPayload())
  }

  if (isLoading) {
    return (
      <div className="flex items-center justify-center gap-2 py-12 text-xs text-[hsl(var(--muted-foreground))]">
        <Loader2 className="h-3 w-3 animate-spin" />
        加载中…
      </div>
    )
  }

  return (
    <div className="space-y-3">
      <div className="space-y-2">
        {rows.length === 0 ? (
          <div className="rounded-md border border-dashed border-[hsl(var(--border))] px-4 py-8 text-center text-xs text-[hsl(var(--muted-foreground))]">
            {emptyHint ?? "还没有变量，点下方「添加」开始"}
          </div>
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="text-[10px] uppercase tracking-wide text-[hsl(var(--muted-foreground))]">
                <th className="w-1/3 pb-2 text-left font-medium">变量名</th>
                <th className="pb-2 text-left font-medium">值</th>
                <th className="w-10 pb-2" />
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const error = validation.get(row.uid)
                const shouldMask = isMaskedByName(row.key) && !row.revealed
                const keyTrim = row.key.trim()
                const overriddenByValue = keyTrim ? overriddenBy?.[keyTrim] : undefined
                const overridesValue = keyTrim ? overrides?.[keyTrim] : undefined
                const overrideHint =
                  overriddenByValue !== undefined
                    ? `已被同名 key 覆盖（→ ${overriddenByValue}）`
                    : overridesValue !== undefined
                      ? `覆盖了下层桶的默认值（原值：${overridesValue}）`
                      : undefined
                const isPreset = presetKeys.has(keyTrim)
                const preset = presetMap.get(keyTrim)
                const keyClass = [
                  "w-full rounded-md border bg-[hsl(var(--background))] px-2 py-1.5 font-mono text-xs outline-none focus:border-[hsl(var(--ring))]",
                  error ? "border-red-400" : "border-[hsl(var(--border))]",
                  isPreset ? "bg-[hsl(var(--muted))] text-[hsl(var(--muted-foreground))]" :
                  overrideHint
                    ? "text-amber-500 underline decoration-amber-500/60 decoration-dotted underline-offset-2"
                    : "text-[hsl(var(--foreground))]",
                ].join(" ")
                return (
                  <tr key={row.uid} className="align-top">
                    <td className="pr-2 pb-2">
                      <div className="flex items-center gap-1">
                        <input
                          type="text"
                          value={row.key}
                          spellCheck={false}
                          autoComplete="off"
                          placeholder="EXAMPLE_KEY"
                          readOnly={readonly || isPreset}
                          onChange={(e) => updateRow(row.uid, { key: e.target.value })}
                          title={overrideHint}
                          className={keyClass}
                        />
                        {preset && (
                          <TooltipProvider>
                            <Tooltip>
                              <TooltipTrigger asChild>
                                <HelpCircle size={13} className="shrink-0 text-[hsl(var(--muted-foreground))] cursor-help" />
                              </TooltipTrigger>
                              <TooltipContent side="top" className="max-w-xs text-xs">
                                <p>{preset.helpText}</p>
                                {preset.helpUrl && (
                                  <a
                                    href={preset.helpUrl}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="mt-1 block text-blue-400 underline"
                                  >
                                    前往生成
                                  </a>
                                )}
                              </TooltipContent>
                            </Tooltip>
                          </TooltipProvider>
                        )}
                      </div>
                    </td>
                    <td className="pr-2 pb-2">
                      <div className="relative">
                        <input
                          type={shouldMask ? "password" : "text"}
                          value={row.value}
                          spellCheck={false}
                          autoComplete="off"
                          placeholder={preset?.placeholder ?? "值"}
                          readOnly={readonly}
                          onChange={(e) => updateRow(row.uid, { value: e.target.value })}
                          title={overrideHint}
                          className="w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-2 py-1.5 pr-8 font-mono text-xs text-[hsl(var(--foreground))] outline-none focus:border-[hsl(var(--ring))]"
                        />
                        {isMaskedByName(row.key) && (
                          <button
                            type="button"
                            onClick={() => updateRow(row.uid, { revealed: !row.revealed })}
                            className="absolute right-1 top-1/2 -translate-y-1/2 rounded-md p-1 text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
                            aria-label={row.revealed ? "隐藏值" : "显示值"}
                            title={row.revealed ? "隐藏值" : "显示值"}
                          >
                            {row.revealed ? <EyeOff size={12} /> : <Eye size={12} />}
                          </button>
                        )}
                      </div>
                      {error && <div className="mt-1 text-[10px] text-red-400">{error}</div>}
                    </td>
                    <td className="pb-2">
                      {!readonly && !isPreset && (
                        <button
                          type="button"
                          onClick={() => removeRow(row.uid)}
                          className="rounded-md p-1.5 text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-red-400"
                          aria-label="删除这一行"
                          title="删除"
                        >
                          <Trash2 size={12} />
                        </button>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        )}

        {!readonly && (
          <button
            type="button"
            onClick={addRow}
            className="inline-flex items-center gap-1.5 rounded-md border border-dashed border-[hsl(var(--border))] px-3 py-1.5 text-xs text-[hsl(var(--muted-foreground))] hover:border-[hsl(var(--ring))] hover:text-[hsl(var(--foreground))]"
          >
            <Plus size={12} />
            添加变量
          </button>
        )}
      </div>

      {!readonly && (
        <div className="flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={reset}
            disabled={isSaving || !dirty}
            className="rounded-md px-3 py-1.5 text-xs text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))] disabled:cursor-not-allowed disabled:opacity-50"
          >
            重置
          </button>
          <button
            type="button"
            onClick={submit}
            disabled={isSaving || hasError || !dirty}
            className="inline-flex items-center gap-1.5 rounded-md bg-[hsl(var(--primary))] px-3 py-1.5 text-xs font-medium text-[hsl(var(--primary-foreground))] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {isSaving && <Loader2 className="h-3 w-3 animate-spin" />}
            保存
          </button>
        </div>
      )}
    </div>
  )
}
