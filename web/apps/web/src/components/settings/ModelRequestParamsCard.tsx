import type { DialectOption, RuntimeModelDetails } from "@/agent"
import { reasoningLevelLabel } from "@/agent/lib/reasoning-levels"

export interface RequestParamsFormState {
  dialect: string
  reasoningLevel: string
  maxTokens: string
  maxTokensField: string
  temperature: string
  topP: string
  sendToolChoice: boolean
  toolChoice: "omit" | "auto" | "required" | "none"
  extraBody: string
}

export const EMPTY_REQUEST_PARAMS: RequestParamsFormState = {
  dialect: "",
  reasoningLevel: "",
  maxTokens: "",
  maxTokensField: "",
  temperature: "",
  topP: "",
  // 默认不显式发送 tool_choice：部分服务思考模式下会拒绝该参数，
  // 由探测建议或管理员显式开启。
  sendToolChoice: false,
  toolChoice: "omit",
  extraBody: "",
}

const MATCHED_BY_LABELS: Record<string, string> = {
  explicit: "管理员指定",
  backend: "服务指纹",
  base_url: "服务地址",
  model: "模型名称",
  fallback: "未识别，使用保守默认",
}

export function requestParamsFromModel(model: RuntimeModelDetails): RequestParamsFormState {
  return {
    dialect: model.dialect,
    // 空串是“跟随服务默认”，与显式的 off（关闭思考）不同，往返必须保真。
    reasoningLevel: model.reasoning_level || "",
    maxTokens: model.max_tokens == null ? "" : String(model.max_tokens),
    maxTokensField: model.max_tokens_field,
    temperature: model.temperature == null ? "" : String(model.temperature),
    topP: model.top_p == null ? "" : String(model.top_p),
    sendToolChoice: model.send_tool_choice === true,
    toolChoice: model.tool_choice || "omit",
    extraBody: model.extra_body ? JSON.stringify(model.extra_body, null, 2) : "",
  }
}

/**
 * 参数改完保存即生效，不需要重启服务。中间的代理可能改写请求，
 * 因此这里既能选方言，也能用"请求体覆盖"直接补字段。
 */
export function ModelRequestParamsCard({
  form,
  onChange,
  dialects,
  detected,
  disabled = false,
}: {
  form: RequestParamsFormState
  onChange: (updater: (value: RequestParamsFormState) => RequestParamsFormState) => void
  dialects: DialectOption[]
  detected: RuntimeModelDetails | undefined
  disabled?: boolean
}) {
  const activeDialect = form.dialect || detected?.effective_dialect || "default"
  const supportedLevels =
    dialects.find((item) => item.id === activeDialect)?.supported_reasoning_levels ?? []
  const extraBodyInvalid = form.extraBody.trim() !== "" && !isValidJsonObject(form.extraBody)

  return (
    <div className="space-y-4">
      <label className="block space-y-1.5 text-xs font-medium">
        参数格式
        <select
          value={form.dialect}
          disabled={disabled}
          onChange={(event) => onChange((value) => ({ ...value, dialect: event.target.value }))}
          className="h-9 w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 text-xs"
        >
          <option value="">跟随服务默认</option>
          {dialects.map((option) => (
            <option key={option.id} value={option.id}>
              {option.label}
            </option>
          ))}
        </select>
        <span className="block font-normal text-[11px] leading-4 text-[hsl(var(--muted-foreground))]">
          {detected
            ? `当前生效：${dialectLabel(dialects, detected.effective_dialect)}（${
                MATCHED_BY_LABELS[detected.dialect_matched_by] ?? detected.dialect_matched_by
              }${detected.dialect_evidence ? `：${detected.dialect_evidence}` : ""}）`
            : "服务地址无法识别经过代理的模型，建议运行自动测试后再选择。"}
        </span>
      </label>

      <label className="block space-y-1.5 text-xs font-medium">
        思考深度
        <select
          value={form.reasoningLevel}
          disabled={disabled}
          onChange={(event) =>
            onChange((value) => ({ ...value, reasoningLevel: event.target.value }))
          }
          className="h-9 w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 text-xs"
        >
          <option value="">不指定（只用开关）</option>
          <option value="off">关闭思考</option>
          {supportedLevels
            .filter((level) => level !== "off")
            .map((level) => (
              <option key={level} value={level}>
                {reasoningLevelLabel(level)}
              </option>
            ))}
        </select>
        <span className="block font-normal text-[11px] leading-4 text-[hsl(var(--muted-foreground))]">
          {supportedLevels.length
            ? `该格式支持 ${supportedLevels.length} 档，未列出的档位不会生效。`
            : "该格式只有开启和关闭，没有深度分档。"}
        </span>
      </label>

      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block space-y-1.5 text-xs font-medium">
          单次回复上限
          <input
            value={form.maxTokens}
            inputMode="numeric"
            disabled={disabled}
            placeholder="留空表示不限制"
            onChange={(event) => onChange((value) => ({ ...value, maxTokens: event.target.value }))}
            className="h-9 w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 text-xs"
          />
        </label>
        <label className="block space-y-1.5 text-xs font-medium">
          上限字段名
          <select
            value={form.maxTokensField}
            disabled={disabled}
            onChange={(event) =>
              onChange((value) => ({ ...value, maxTokensField: event.target.value }))
            }
            className="h-9 w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 text-xs"
          >
            <option value="">
              跟随参数格式
              {detected ? `（${detected.effective_max_tokens_field}）` : ""}
            </option>
            <option value="max_tokens">max_tokens</option>
            <option value="max_completion_tokens">max_completion_tokens</option>
          </select>
        </label>
        <label className="block space-y-1.5 text-xs font-medium">
          随机度
          <input
            value={form.temperature}
            inputMode="decimal"
            disabled={disabled}
            placeholder="留空表示不发送"
            onChange={(event) =>
              onChange((value) => ({ ...value, temperature: event.target.value }))
            }
            className="h-9 w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 text-xs"
          />
        </label>
        <label className="block space-y-1.5 text-xs font-medium">
          候选范围
          <input
            value={form.topP}
            inputMode="decimal"
            disabled={disabled}
            placeholder="留空表示不发送"
            onChange={(event) => onChange((value) => ({ ...value, topP: event.target.value }))}
            className="h-9 w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 text-xs"
          />
        </label>
      </div>

      <label className="flex items-center justify-between rounded-lg border border-[hsl(var(--border))] p-3 text-xs">
        <span>
          <span className="block font-medium">显式声明可用工具</span>
          <span className="text-[11px] text-[hsl(var(--muted-foreground))]">
            多数服务无需开启；部分服务在思考模式下会拒绝该参数
          </span>
        </span>
        <input
          type="checkbox"
          disabled={disabled}
          checked={form.sendToolChoice}
          onChange={(event) =>
            onChange((value) => ({
              ...value,
              sendToolChoice: event.target.checked,
              // 运行时只要 tool_choice 不是 omit 就会发送；关掉开关必须同时
              // 清掉隐藏的 auto，否则拒绝显式 tool_choice 的服务依旧被打挂。
              toolChoice: event.target.checked
                ? value.toolChoice === "omit"
                  ? "auto"
                  : value.toolChoice
                : "omit",
            }))
          }
        />
      </label>

      <label className="block space-y-1.5 text-xs font-medium">
        请求体覆盖
        <textarea
          value={form.extraBody}
          disabled={disabled}
          rows={4}
          placeholder={'{\n  "custom_field": true\n}'}
          onChange={(event) => onChange((value) => ({ ...value, extraBody: event.target.value }))}
          className={`w-full rounded-md border bg-[hsl(var(--background))] p-3 font-mono text-xs ${
            extraBodyInvalid
              ? "border-[hsl(var(--destructive))]"
              : "border-[hsl(var(--border))]"
          }`}
        />
        <span className="block font-normal text-[11px] leading-4 text-[hsl(var(--muted-foreground))]">
          {extraBodyInvalid
            ? "不是合法的 JSON 对象，保存会被拒绝。"
            : "这里填的字段会原样并入请求，用于中间代理需要额外参数的情况。"}
        </span>
      </label>
    </div>
  )
}

export function isValidJsonObject(text: string): boolean {
  try {
    const parsed = JSON.parse(text)
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
  } catch {
    return false
  }
}

function dialectLabel(dialects: DialectOption[], id: string): string {
  return dialects.find((item) => item.id === id)?.label ?? id
}
